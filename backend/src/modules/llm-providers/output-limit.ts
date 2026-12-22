import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { LlmProvider } from '../../entities/llm-provider.entity';
import { Model } from '../../entities/model.entity';
import type { ChatRequest } from './dto/llm-providers.dto';

/**
 * How much a model call may write.
 *
 * A call that names no limit gets the most its model can write, from the
 * model's card (`maxOutputTokens`, kept current by the price feed). An
 * explicit limit wins: the caller's (an agent role's `maxTokens`, a node's
 * setting), then the provider's own setting. An explicit limit above what
 * the card allows is lowered to the card's, which the vendor would refuse.
 *
 * There is no low default behind this. Anthropic needs a number on every
 * call, and its adapter used to send 1024 when it had none, which an
 * autonomous run spent on thinking and then stopped with no answer, marked
 * completed (6 of 10 runs, model comparison 2026-11-13). Chat-completions
 * vendors take no limit as "the model's own", so for them a missing card
 * changes nothing.
 */
export function outputLimitFor(
  request: Pick<ChatRequest, 'maxTokens'>,
  provider: Pick<LlmProvider, 'configuration'>,
  cardMaxOutputTokens: number | null | undefined,
): number | undefined {
  const card = typeof cardMaxOutputTokens === 'number' && cardMaxOutputTokens > 0 ? Math.floor(cardMaxOutputTokens) : undefined;
  const asked = positive(request.maxTokens) ?? positive(provider.configuration?.maxTokens);
  if (asked !== undefined) return card !== undefined ? Math.min(asked, card) : asked;
  return card;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** The stop reasons that mean a reply ran into its output limit, across the wire formats. */
export const OUTPUT_LIMIT_STOP_REASONS: ReadonlySet<string> = new Set([
  'max_tokens', // Anthropic
  'model_context_window_exceeded', // Anthropic, when the context window ends the reply first
  'length', // OpenAI chat completions and the compatible servers
  'MAX_TOKENS', // Gemini
  'max_output_tokens', // OpenAI Responses shape (Perplexity's Agent API)
]);

/** Whether a reply stopped because it reached its output limit. */
export function stoppedAtOutputLimit(finishReason: string | null | undefined): boolean {
  return !!finishReason && OUTPUT_LIMIT_STOP_REASONS.has(finishReason);
}

/** Reads the card and sets the limit on a request; one place for the streaming and non-streaming paths. */
@Injectable()
export class OutputLimitResolver {
  private readonly logger = new Logger(OutputLimitResolver.name);

  constructor(@InjectRepository(Model) private readonly models: Repository<Model>) {}

  async resolve(organizationId: string | undefined, provider: LlmProvider, request: ChatRequest): Promise<ChatRequest> {
    const card = await this.cardLimit(organizationId ?? provider.organizationId, provider, request.model);
    const learned = learnedOutputCap(provider.id, request.model);
    const cap = learned !== undefined && (card == null || learned < card) ? learned : card;
    const maxTokens = outputLimitFor(request, provider, cap);
    return maxTokens === request.maxTokens || maxTokens === undefined ? request : { ...request, maxTokens };
  }

  /**
   * What the vendor said the model writes at most (outputCapFromError):
   * kept for this process, and on the model's cards, so the next call asks
   * for no more. Never throws: a failed save leaves the in-process value.
   */
  async learn(provider: Pick<LlmProvider, 'id'>, model: string | undefined, cap: number): Promise<void> {
    if (!model || !(cap > 0)) return;
    rememberOutputCap(provider.id, model, cap);
    try {
      await this.models.update({ providerId: provider.id, vendorModelId: model }, { maxOutputTokens: Math.floor(cap) });
    } catch (err: any) {
      this.logger.warn(`could not save the output limit the vendor gave for ${model}: ${err?.message ?? err}`);
    }
  }

  private async cardLimit(organizationId: string | undefined, provider: LlmProvider, model: string | undefined): Promise<number | null> {
    if (!organizationId || !model) return null;
    try {
      const card = await this.models.findOne({
        where: { organizationId, providerId: provider.id, vendorModelId: model },
        select: { id: true, maxOutputTokens: true, contextLength: true },
      });
      return cardOutputCap(card?.maxOutputTokens, card?.contextLength) ?? null;
    } catch (err: any) {
      this.logger.warn(`model card lookup failed, no output limit from it: ${err?.message ?? err}`);
      return null;
    }
  }
}

/**
 * The most a model writes, from its card: its max output, distinct from its
 * context window. A max output as large as the context window or larger is
 * the context window copied into the field (the price feed lists Mistral's
 * mistral-large-4 at 1,048,576 for both, and Mistral refuses anything above
 * 262,144), so it says nothing about the output and is not used.
 */
export function cardOutputCap(maxOutputTokens: number | null | undefined, contextLength: number | null | undefined): number | undefined {
  const max = positive(maxOutputTokens);
  if (max === undefined) return undefined;
  const context = positive(contextLength);
  return context !== undefined && max >= context ? undefined : max;
}

/** Output limits vendors have stated in a refusal, by provider and model, for this process. */
const learnedCaps = new Map<string, number>();

const capKey = (providerId: string, model: string) => `${providerId}\u0000${model}`;

export function rememberOutputCap(providerId: string, model: string, cap: number): void {
  if (providerId && model && cap > 0) learnedCaps.set(capKey(providerId, model), Math.floor(cap));
}

export function learnedOutputCap(providerId: string | undefined, model: string | undefined): number | undefined {
  return providerId && model ? learnedCaps.get(capKey(providerId, model)) : undefined;
}

/** For tests: forget what vendors stated. */
export function forgetOutputCaps(): void {
  learnedCaps.clear();
}

/**
 * The output limit a vendor states when it refuses a call for asking too
 * much: Mistral (code 3058) and OpenAI "max_tokens is too large: 1048576.
 * This model supports at most 262144 completion tokens", Anthropic
 * "max_tokens: 100000 > 64000, which is the maximum allowed number of
 * output tokens". Null when the error states none.
 */
export function outputCapFromError(error: unknown): number | null {
  const e = error as any;
  const parts: unknown[] = [e?.response?.data, e?.response?.body, e?.message];
  const text = parts
    .map((p) => (typeof p === 'string' ? p : p ? JSON.stringify(p) : ''))
    .join(' ')
    .slice(0, 4000);
  const patterns = [
    /max_(?:completion_|output_)?tokens[^.]{0,80}?too large[\s\S]{0,200}?at most ([\d,]+)\s*(?:completion |output )?tokens/i,
    /max_(?:completion_|output_)?tokens\s*:?\s*[\d,]+\s*>\s*([\d,]+),?\s*which is the maximum allowed number of output tokens/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}
