import { HttpException } from '@nestjs/common';
import { LlmProviderType } from '../../entities/llm-provider-type';
import { providerProfile } from './provider-profile';
/**
 * Vendor "model does not exist" responses, normalised.
 *
 * Every vendor retires model ids on its own schedule and each says so
 * differently. Callers that keep firing a retired id (a scheduled agent,
 * a saved provider default) need one signal they can act on, not a
 * grep of the message.
 */
export const MODEL_NOT_FOUND = 'MODEL_NOT_FOUND' as const;

export class ModelNotFoundError extends Error {
  readonly code = MODEL_NOT_FOUND;
  readonly status = 404;

  constructor(
    readonly model: string,
    readonly providerId: string | undefined,
    readonly providerType: string | undefined,
    vendorMessage?: string,
  ) {
    super(
      `Model "${model}" is not available from this provider` +
        (vendorMessage ? ` (${vendorMessage})` : '') +
        '. It may have been retired; pick a current model.',
    );
    this.name = 'ModelNotFoundError';
  }
}

/**
 * Recognise a model-not-found response from any vendor we dispatch to.
 *
 *  - Anthropic:  404 {"error":{"type":"not_found_error","message":"model: claude-x"}}
 *  - OpenAI:     404 {"error":{"code":"model_not_found", ...}}
 *  - Ollama:     404 {"error":"model 'x' not found"}
 *
 * A model the key's plan does not include ("This model is not available
 * in your subscription tier", "does not have access to model x") counts
 * too, also on a 403: the vendor accepted the key and refused only that
 * model, so it is the model that is unavailable, not the key.
 */
export function isModelNotFoundResponse(status: number | undefined, body: unknown): boolean {
  if (!status) return false;
  const text = bodyText(body);
  if (!text) return false;
  if ((status === 400 || status === 403 || status === 404) && MODEL_NOT_IN_PLAN.test(text)) return true;
  if (status !== 404 && status !== 400) return false;
  if (/"code"\s*:\s*"model_not_found"/i.test(text)) return true;
  if (/not_found_error/i.test(text) && /model/i.test(text)) return true;
  if (/\bmodels?\b/i.test(text) && /(not (be )?found|does not exist|is not found|invalid model|unknown model|not available|no longer (supported|available)|deprecated)/i.test(text)) {
    return true;
  }
  return false;
}

/** A vendor's words for "your plan does not include this model". */
const MODEL_NOT_IN_PLAN = /\bmodel\b[^"]{0,80}not available (in|on|for) your (subscription|plan|tier)|do(es)? not have access to (the )?model/i;

/** Best-effort extraction of the vendor's own wording, for the error message. */
export function vendorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return typeof body === 'string' ? body.slice(0, 200) : undefined;
  const b = body as Record<string, any>;
  const m = b.error?.message ?? b.message ?? b.detail ?? (typeof b.error === 'string' ? b.error : undefined);
  return typeof m === 'string' ? m.slice(0, 200) : undefined;
}

export function isModelNotFoundError(err: unknown): err is ModelNotFoundError {
  let cur: any = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (cur instanceof ModelNotFoundError || cur?.code === MODEL_NOT_FOUND) return true;
    cur = cur.cause;
  }
  return false;
}


/** The ModelNotFoundError inside an error chain, if any. */
export function findModelNotFound(err: unknown): ModelNotFoundError | undefined {
  let cur: any = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (cur instanceof ModelNotFoundError) return cur;
    cur = cur.cause;
  }
  return undefined;
}

const KEY_REJECTED_TEXT =
  /\b40[13]\b|unauthori[sz]ed|forbidden|authentication[_ ]error|invalid[_ ]?(api[_ ]?)?key|incorrect api key|api key not valid|invalid[_ ]authentication|permission[_ ]denied/i;

/**
 * Whether a failed provider call means the vendor refused the key, as
 * opposed to an outage or a wrong model. Reads the status wherever the
 * error chain carries one, then the text, because the listing step wraps
 * the vendor's answer ("... could not list its models (Request failed
 * with status code 401)") and the status is only in the words by then.
 */
export function isKeyRejection(err: unknown): boolean {
  // Each link of the chain that is an HttpException was raised by almyty
  // (a policy, a permission, "no model to choose"): its status is ours,
  // not the vendor's, so only the links beneath it can say "refused".
  let cur: any = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (!(cur instanceof HttpException)) {
      const status = cur?.response?.status ?? cur?.status;
      if (status === 401 || status === 403) return true;
      const text = cur instanceof Error ? cur.message : typeof cur === 'string' ? cur : '';
      if (KEY_REJECTED_TEXT.test(text)) return true;
    }
    cur = cur.cause;
  }
  return false;
}
function bodyText(body: unknown): string {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}
/** Code of a call the vendor refused because the account has no credits left. */
export const PROVIDER_NO_CREDITS = 'PROVIDER_NO_CREDITS' as const;

/** The reason, in plain words, a provider's models are unusable when its account is out of credits. */
export const NO_CREDITS_REASON = "The provider's account has no credits.";

/** The lead a run and the provider show for an account out of credits: which provider it is. */
export function outOfCreditsAt(providerName?: string | null): string {
  const name = (providerName ?? '').trim();
  return name ? `Out of credits at ${name}.` : 'Out of credits.';
}

/**
 * `text` led by the plain reason, once: the vendor's words after it, and
 * nothing added when the text already says it (the typed error's message
 * does, and is what a key check reads back).
 */
export function withNoCreditsReason(text?: string): string {
  const words = (text ?? '').trim();
  if (!words) return NO_CREDITS_REASON;
  return words.includes(NO_CREDITS_REASON.replace(/\.$/, '')) ? words : `${NO_CREDITS_REASON} ${words}`;
}

/**
 * The vendor accepted the key and refused the call because the account
 * has no credits or its paid quota is used up: Google's 402 "prepayment
 * credits are depleted", OpenAI's `insufficient_quota`, Anthropic's
 * "credit balance is too low". Not a per-minute rate limit: a 429 counts
 * only when its words say the money ran out, since a rate limit clears on
 * its own and must not take every model away. With the provider's name,
 * the message leads with "Out of credits at <provider>.", which is what a
 * failed run shows.
 */
export class ProviderOutOfCreditsError extends Error {
  readonly code = PROVIDER_NO_CREDITS;
  readonly status = 402;

  constructor(
    readonly providerId: string | undefined,
    readonly providerType: string | undefined,
    readonly vendorMessage?: string,
    readonly providerName?: string,
  ) {
    super(
      (providerName ? `${outOfCreditsAt(providerName)} ` : '') +
        NO_CREDITS_REASON.replace(/\.$/, '') +
        (vendorMessage ? ` (${vendorMessage})` : '') +
        '.',
    );
    this.name = 'ProviderOutOfCreditsError';
  }
}

const NO_CREDITS_TEXT =
  /insufficient[_ ]quota|credit balance is too low|credits? (are |have been |is )?(depleted|exhausted|used up)|prepayment credits|out of credits|no (remaining )?credits|insufficient (credits?|balance|funds)|payment required|billing hard limit/i;

/**
 * Whether a vendor's answer (status and body) says the account has no
 * credits. `providerType` adds that vendor's own words for it, when its
 * profile has them (`quotaExhausted`): Hetzner's 429 "token limit
 * exceeded" is out of quota there and means nothing anywhere else.
 */
export function isOutOfCreditsResponse(status: number | undefined, body: unknown, providerType?: string): boolean {
  if (status === 402) return true;
  const text = bodyText(body);
  if (!text) return false;
  if (NO_CREDITS_TEXT.test(text)) return true;
  const own = providerType ? providerProfile(providerType as LlmProviderType)?.quotaExhausted : undefined;
  return !!own && status === own.status && own.pattern.test(text) && !(own.unless?.test(text) ?? false);
}

/**
 * When a call should be tried again after a 429 or 503, from the vendor's
 * Retry-After header: seconds, or an HTTP date. Undefined when the header
 * is absent or unreadable.
 */
export function retryAfterMs(headers: unknown, now: number = Date.now()): number | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const h = headers as Record<string, unknown>;
  const raw = typeof (h as any).get === 'function' ? (h as any).get('retry-after') : (h['retry-after'] ?? h['Retry-After']);
  if (raw == null) return undefined;
  const text = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(parseFloat(text) * 1000);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * Whether a failed provider call means the account has no credits. Reads
 * the error chain like isKeyRejection: a typed error, a 402 status, or
 * the vendor's words, which the listing and health-check steps keep only
 * in the message.
 */
export function isOutOfCredits(err: unknown, providerType?: string): boolean {
  let cur: any = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (cur instanceof ProviderOutOfCreditsError || cur?.code === PROVIDER_NO_CREDITS) return true;
    if (!(cur instanceof HttpException)) {
      const status = cur?.response?.status ?? cur?.status;
      if (isOutOfCreditsResponse(status, cur?.response?.data ?? cur?.response?.body, providerType)) return true;
      const text = cur instanceof Error ? cur.message : typeof cur === 'string' ? cur : '';
      if (text && NO_CREDITS_TEXT.test(text)) return true;
    }
    cur = cur.cause;
  }
  return false;
}

/**
 * The model a provider call must use. Set by the dispatch layer (which
 * resolves a vendor-listed default when nothing is configured), so by the
 * time a provider implementation runs there is always one. If there is
 * not, that is a wiring bug and we say so instead of guessing an id.
 */
export function requireModel(
  request: { model?: string },
  provider: { id?: string; type?: string; configuration?: { model?: string } },
): string {
  const model = request.model || provider.configuration?.model;
  if (model) return model;
  throw new NoModelConfiguredError(provider);
}

export class NoModelConfiguredError extends Error {
  readonly code = 'NO_MODEL_CONFIGURED';
  readonly status = 400;

  constructor(provider: { id?: string; type?: string }) {
    super(
      `No model configured for provider ${provider.id ?? provider.type ?? 'unknown'}. ` +
        'Set a model on the provider or on the agent node that uses it.',
    );
    this.name = 'NoModelConfiguredError';
  }
}
