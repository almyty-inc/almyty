import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRedis } from '@nestjs-modules/ioredis';
import { InjectRepository } from '@nestjs/typeorm';
import * as Redis from 'ioredis';
import { Repository } from 'typeorm';

import { Model, ModelCapabilities, ModelPricing } from '../../../entities/model.entity';
import { LlmProviderType, isSelfHostedOllama } from '../../../entities/llm-provider.entity';
import { AuditAction, AuditResource } from '../../../entities/audit-log.entity';
import { AuditLogService } from '../../audit-log/audit-log.service';
import { callLlmProviderHttp } from '../../llm-providers/providers/safe-request';
import { ollamaCloudPrice, providerProfile, vendorListPrice } from '../../llm-providers/provider-profile';
import { cardOutputCap } from '../../llm-providers/output-limit';

/**
 * Automatic model prices for the catalog.
 *
 * Two public sources feed an in-memory map keyed by (providerType,
 * vendorModelId): the LiteLLM cost map (primary) and the OpenRouter
 * models API (cross-check). The hand table in llm-models.helper.ts is an
 * offline seed only; whenever this service has a quote it wins.
 *
 * The map is mirrored into Redis (7-day TTL) so a fresh replica prices
 * calls before its first scheduled refresh.
 */

export const LITELLM_COST_MAP_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export const PRICE_FEED_CACHE_KEY = 'model_price_feed:v1';
export const PRICE_FEED_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Sources agree when both sides are within this fraction of LiteLLM's. */
export const PRICE_DISAGREEMENT_THRESHOLD = 0.25;

const FEED_TIMEOUT_MS = 20_000;
/** Older than this, the feed is refreshed before new cards are priced (ensureFresh), and at boot. */
export const PRICE_FEED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MICRO = 1_000_000;

export type PriceFeedSource = 'feed:litellm' | 'feed:openrouter';

/** The inputs besides text a feed says a model takes. */
export interface FeedInputs {
  image: boolean;
  pdf: boolean;
}

export interface FeedPrice {
  inPerMTok: number;
  outPerMTok: number;
  currency: 'USD';
  source: PriceFeedSource;
  /** Prompt-cache prices, where the feed has them (ModelPricing). */
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
  contextLength?: number;
  /** The most tokens one reply may hold. */
  maxOutputTokens?: number;
  inputs?: FeedInputs;
}

export interface PriceQuote {
  inPerMTok: number;
  outPerMTok: number;
  /**
   * ISO 4217. Both feeds publish USD; a vendor price list is in whatever
   * currency the vendor bills in, and is never converted.
   */
  currency: string;
  /**
   * 'native' is only ever returned for an Ollama server someone runs, which
   * is free per token. 'vendor_list' is the vendor's own published price
   * list on its provider profile, for a vendor neither feed carries.
   */
  source: PriceFeedSource | 'native' | 'vendor_list';
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
  contextLength?: number;
  maxOutputTokens?: number;
  inputs?: FeedInputs;
  fetchedAt: Date;
  /** Set when OpenRouter prices the same model more than the threshold away. */
  disagreement?: {
    litellm: { inPerMTok: number; outPerMTok: number };
    openrouter: { inPerMTok: number; outPerMTok: number };
  };
}

/**
 * A card's capabilities with what the feed knows about its inputs added:
 * `vision` and `pdfInput` are set to true where the feed says the model
 * takes images or PDFs and the card has no value of its own. Never false,
 * and never over a value already on the card, so an operator's word stands
 * and a feed that forgets a model takes nothing away. Null when nothing
 * would change.
 */
export function withFeedInputs(
  capabilities: ModelCapabilities | null | undefined,
  inputs: FeedInputs | undefined,
): ModelCapabilities | null {
  if (!inputs) return null;
  const current = capabilities ?? {};
  const next: ModelCapabilities = { ...current };
  if (inputs.image && current.vision === undefined) next.vision = true;
  if (inputs.pdf && current.pdfInput === undefined) next.pdfInput = true;
  return next.vision === current.vision && next.pdfInput === current.pdfInput ? null : next;
}

/** LiteLLM `mode` values of a model that answers a conversation in text. */
const CHAT_MODES = new Set(['chat', 'completion', 'responses']);

/**
 * Whether a LiteLLM `mode` is a model that answers a conversation: true for
 * chat, completion and responses; false for every other kind the feed names
 * (audio_transcription, audio_speech, image_generation, image_edit,
 * video_generation, embedding, rerank, realtime, moderation, ocr, ...);
 * undefined when the entry names none, or something that is not one word.
 */
export function modeAnswersChat(mode: unknown): boolean | undefined {
  if (typeof mode !== 'string' || !/^[a-z_]+$/.test(mode)) return undefined;
  return CHAT_MODES.has(mode);
}

/**
 * A card's capabilities with `chat` set from the feed, when the card does
 * not say yet. An operator's explicit value stays, and a feed that does not
 * know the model leaves the card alone. Null when nothing would change.
 */
export function withFeedChat(
  capabilities: ModelCapabilities | null | undefined,
  chat: boolean | undefined,
): ModelCapabilities | null {
  if (chat === undefined) return null;
  const current = capabilities ?? {};
  if (current.chat !== undefined) return null;
  return { ...current, chat };
}

export interface PriceFeedRefreshResult {
  litellm: number;
  openrouter: number;
  fetchedAt: Date;
}

export interface ApplyToCatalogResult {
  priced: number;
  unpriced: number;
  flagged: number;
}

interface ProviderFeedMapping {
  /** Values of LiteLLM's `litellm_provider` that belong to this provider type. */
  litellm: string[];
  /** OpenRouter id prefix, '' to take ids verbatim, null when OpenRouter has none. */
  openrouterPrefix: string | null;
}

/**
 * How each provider type shows up in the two feeds.
 *
 * Only the vendors whose feed namespaces differ from what their provider
 * profile already records need an entry here. Everything else is derived
 * from the profile, so adding a vendor does not mean editing this file:
 * that duplication is what let a vendor ship priced from one place and
 * unpriced from another.
 */
const FEED_OVERRIDES: Partial<Record<LlmProviderType, ProviderFeedMapping | null>> = {
  [LlmProviderType.OPENAI]: { litellm: ['openai'], openrouterPrefix: 'openai/' },
  [LlmProviderType.ANTHROPIC]: { litellm: ['anthropic'], openrouterPrefix: 'anthropic/' },
  [LlmProviderType.GOOGLE]: {
    litellm: ['gemini', 'vertex_ai-language-models'],
    openrouterPrefix: 'google/',
  },
  [LlmProviderType.MISTRAL]: { litellm: ['mistral'], openrouterPrefix: 'mistralai/' },
  [LlmProviderType.XAI]: { litellm: ['xai'], openrouterPrefix: 'x-ai/' },
  [LlmProviderType.DEEPSEEK]: { litellm: ['deepseek'], openrouterPrefix: 'deepseek/' },
  [LlmProviderType.GROQ]: { litellm: ['groq'], openrouterPrefix: null },
  [LlmProviderType.TOGETHER]: { litellm: ['together_ai'], openrouterPrefix: null },
  [LlmProviderType.OPENROUTER]: { litellm: ['openrouter'], openrouterPrefix: '' },
  [LlmProviderType.AZURE_OPENAI]: { litellm: ['azure'], openrouterPrefix: null },
  [LlmProviderType.AWS_BEDROCK]: {
    litellm: ['bedrock', 'bedrock_converse'],
    openrouterPrefix: null,
  },
  [LlmProviderType.COHERE]: { litellm: ['cohere', 'cohere_chat'], openrouterPrefix: 'cohere/' },
  [LlmProviderType.HUGGINGFACE]: { litellm: ['huggingface'], openrouterPrefix: null },
  // OpenAI-compatible inference hosts. LiteLLM keys are "<provider>/<vendor
  // model id>" (Fireworks: "fireworks_ai/accounts/fireworks/models/..."),
  // so stripping the first segment yields exactly the id the host's
  // /models returns. Only Perplexity and Z.ai have an OpenRouter namespace.
  [LlmProviderType.FIREWORKS]: { litellm: ['fireworks_ai'], openrouterPrefix: null },
  [LlmProviderType.CEREBRAS]: { litellm: ['cerebras'], openrouterPrefix: null },
  [LlmProviderType.DEEPINFRA]: { litellm: ['deepinfra'], openrouterPrefix: null },
  [LlmProviderType.NOVITA]: { litellm: ['novita'], openrouterPrefix: null },
  [LlmProviderType.PERPLEXITY]: { litellm: ['perplexity'], openrouterPrefix: 'perplexity/' },
  [LlmProviderType.ZAI]: { litellm: ['zai'], openrouterPrefix: 'z-ai/' },
  [LlmProviderType.BASETEN]: { litellm: ['baseten'], openrouterPrefix: null },
  [LlmProviderType.NEBIUS]: { litellm: ['nebius'], openrouterPrefix: null },
  [LlmProviderType.SAMBANOVA]: { litellm: ['sambanova'], openrouterPrefix: null },
  // First-party model families. LiteLLM keys checked against the live cost
  // map 2026-09-09: `moonshot` (24 chat entries), and `dashscope` /
  // `qwencloud` / `qwen_ai_platform` (45 each, byte-identical mirrors of one
  // catalog). `moonshot_ai` and `qwen` do not exist as feed keys.
  [LlmProviderType.MOONSHOT]: { litellm: ['moonshot'], openrouterPrefix: 'moonshotai/' },
  // Verified against the live cost map 2026-09-10: `minimax` carries six
  // chat entries under a `minimax/` prefix. Upstage and Writer are absent
  // from it entirely, so their models stay unpriced rather than borrowing
  // a number from somebody else's hosting of the same weights.
  [LlmProviderType.MINIMAX]: { litellm: ['minimax'], openrouterPrefix: 'minimax/' },
  [LlmProviderType.UPSTAGE]: null,
  [LlmProviderType.WRITER]: null,
  // Verified 2026-09-10. `tencent` in the cost map is TokenHub's catalog
  // (third-party models), with no hunyuan-* key at all. `volcengine` exists
  // but its chat entries carry tiered pricing only, with the flat
  // per-token fields null, and use mainland model names a BytePlus
  // customer never sends. Baidu has no first-party namespace.
  [LlmProviderType.QIANFAN]: null,
  [LlmProviderType.HUNYUAN]: { litellm: ['tencent'], openrouterPrefix: null },
  [LlmProviderType.VOLCENGINE]: null,
  // Absent from the cost map; the spark* keys there are unrelated products.
  [LlmProviderType.SPARK]: null,
  [LlmProviderType.QWEN]: { litellm: ['dashscope', 'qwencloud', 'qwen_ai_platform'], openrouterPrefix: 'qwen/' },
  // Cloud and serverless call targets. Vertex prices under its own
  // namespaces (the partner ones cover Model Garden). Foundry serves the
  // customer's deployments, which are priced by the underlying model, and
  // DigitalOcean / RunPod / Modal have no LiteLLM namespace at all - those
  // stay unpriced rather than borrowing another vendor's list price.
  [LlmProviderType.VERTEX_AI]: {
    litellm: ['vertex_ai-language-models', 'vertex_ai-moonshot_models', 'vertex_ai-qwen_models'],
    openrouterPrefix: null,
  },
  [LlmProviderType.AZURE_AI_FOUNDRY]: { litellm: ['azure_ai'], openrouterPrefix: null },
  [LlmProviderType.DIGITALOCEAN]: null,
  [LlmProviderType.RUNPOD]: null,
  [LlmProviderType.MODAL]: null,
  [LlmProviderType.OLLAMA]: null,
  [LlmProviderType.CUSTOM]: null,
};

/**
 * The full mapping, one entry per provider type.
 *
 * Built by merging the overrides above onto what each provider profile
 * already records, so a new vendor is a profile row and nothing else. A
 * type with neither an override nor a profile is not in any feed, which
 * is the correct answer for Ollama and a custom endpoint.
 */
export const PROVIDER_FEED_MAPPING: Record<LlmProviderType, ProviderFeedMapping | null> = Object.fromEntries(
  Object.values(LlmProviderType).map((type) => {
    if (type in FEED_OVERRIDES) return [type, FEED_OVERRIDES[type] ?? null];
    return [type, providerProfile(type)?.pricing ?? null];
  }),
) as Record<LlmProviderType, ProviderFeedMapping | null>;

interface NormalisedFeed {
  map: Map<string, FeedPrice>;
  count: number;
  /** Whether each model answers a conversation, priced or not (LiteLLM only). */
  chat?: Map<string, boolean>;
}

interface CachedFeed {
  fetchedAt: string;
  counts?: { litellm: number; openrouter: number };
  litellm: Array<[string, FeedPrice]>;
  openrouter: Array<[string, FeedPrice]>;
  litellmChat?: Array<[string, boolean]>;
}

/**
 * Snapshot alias rule: trailing dash-separated segments of two or more
 * digits are a date or build stamp, not a version, so
 * "claude-sonnet-4-20250514" and "gpt-4o-2024-08-06" alias to
 * "claude-sonnet-4" and "gpt-4o". A single-digit segment ("-4", "-1") is a
 * version and stops the strip, so "claude-opus-4-1" keeps its "-1".
 * Returns null when the id carries no snapshot suffix.
 */
export function snapshotAlias(id: string): string | null {
  const parts = id.split('-');
  let end = parts.length;
  while (end > 1 && /^\d{2,}$/.test(parts[end - 1])) end -= 1;
  if (end === parts.length) return null;
  return parts.slice(0, end).join('-');
}

function feedKey(providerType: string, vendorModelId: string): string {
  return `${providerType}::${vendorModelId.toLowerCase()}`;
}

function perTokenToPerMTok(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  // Round to a millionth of a dollar per million tokens so equal feed values compare equal.
  return Math.round(n * MICRO * MICRO) / MICRO;
}

/** A feed's prompt-cache prices (per token) onto a price, where it has them. */
function withCachePrices(price: FeedPrice, readPerToken: unknown, writePerToken: unknown): void {
  const read = readPerToken == null ? null : perTokenToPerMTok(readPerToken);
  const write = writePerToken == null ? null : perTokenToPerMTok(writePerToken);
  if (read !== null) price.cacheReadPerMTok = read;
  if (write !== null) price.cacheWritePerMTok = write;
}

function relativeGap(reference: number, other: number): number {
  if (reference === 0 && other === 0) return 0;
  if (reference === 0) return Infinity;
  return Math.abs(other - reference) / reference;
}

@Injectable()
export class PriceFeedService implements OnModuleInit {
  private readonly logger = new Logger(PriceFeedService.name);

  private litellm = new Map<string, FeedPrice>();
  private openrouter = new Map<string, FeedPrice>();
  /** Whether each LiteLLM model answers a conversation (its `mode`), keyed like the prices. */
  private litellmChat = new Map<string, boolean>();
  private fetchedAt: Date | null = null;
  /** The refresh ensureFresh started, shared by concurrent callers. */
  private refreshing: Promise<void> | null = null;
  /** Distinct models per source, as opposed to index entries (bare, stripped and alias keys). */
  private sourceCounts = { litellm: 0, openrouter: 0 };

  constructor(
    @InjectRepository(Model)
    private readonly modelRepository: Repository<Model>,
    @Optional()
    @InjectRedis()
    private readonly redis?: Redis.Redis,
    @Optional()
    @Inject(AuditLogService)
    private readonly auditLog?: AuditLogService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadFromCache();
  }

  /** True once either source has been loaded, from the network or from Redis. */
  hasData(): boolean {
    return this.litellm.size > 0 || this.openrouter.size > 0;
  }

  isDisabled(): boolean {
    return process.env.MODEL_PRICE_FEED_DISABLED?.trim().toLowerCase() === 'true';
  }

  /**
   * Fetch both sources. Each is independent: a failed source keeps its
   * previous entries so one outage never wipes the other's prices. Throws
   * only when neither source produced anything and nothing was loaded before.
   */
  async refresh(): Promise<PriceFeedRefreshResult> {
    if (this.isDisabled()) {
      this.logger.log('Model price feed disabled (MODEL_PRICE_FEED_DISABLED=true), skipping network');
      return this.counts();
    }

    const [litellmResult, openrouterResult] = await Promise.allSettled([
      this.fetchLiteLlm(),
      this.fetchOpenRouter(),
    ]);

    const errors: string[] = [];
    if (litellmResult.status === 'fulfilled') {
      this.litellm = litellmResult.value.map;
      this.litellmChat = litellmResult.value.chat ?? new Map();
      this.sourceCounts.litellm = litellmResult.value.count;
    } else {
      errors.push(`litellm: ${litellmResult.reason?.message ?? litellmResult.reason}`);
    }
    if (openrouterResult.status === 'fulfilled') {
      this.openrouter = openrouterResult.value.map;
      this.sourceCounts.openrouter = openrouterResult.value.count;
    } else {
      errors.push(`openrouter: ${openrouterResult.reason?.message ?? openrouterResult.reason}`);
    }

    if (errors.length === 2 && !this.hasData()) {
      throw new Error(`Model price feed refresh failed: ${errors.join('; ')}`);
    }
    for (const err of errors) this.logger.warn(`Model price feed source failed, keeping previous entries (${err})`);

    this.fetchedAt = new Date();
    await this.saveToCache();

    const result = this.counts();
    this.logger.log(
      `Model price feed refreshed: ${result.litellm} litellm, ${result.openrouter} openrouter entries`,
    );
    return result;
  }

  /**
   * Refresh when there is nothing loaded or what is loaded is older than
   * `maxAgeMs`, and otherwise leave it. Used when a sync created cards the
   * feed could not price, so a model listed after the last refresh gets a
   * price now instead of at the next daily run. Concurrent callers share
   * one refresh. Never throws when something was loaded before.
   */
  async ensureFresh(maxAgeMs = PRICE_FEED_MAX_AGE_MS): Promise<void> {
    if (this.isDisabled()) return;
    const fresh = this.hasData() && this.fetchedAt && Date.now() - this.fetchedAt.getTime() < maxAgeMs;
    if (fresh) return;
    this.refreshing ??= this.refresh()
      .then(() => undefined)
      .finally(() => {
        this.refreshing = null;
      });
    try {
      await this.refreshing;
    } catch (error) {
      if (!this.hasData()) throw error;
    }
  }

  /** How old the loaded feed is, in ms; null when nothing has been loaded. */
  ageMs(): number | null {
    return this.hasData() && this.fetchedAt ? Date.now() - this.fetchedAt.getTime() : null;
  }

  /**
   * LiteLLM first; when OpenRouter also prices the model and either side
   * differs by more than the threshold, the quote carries a disagreement
   * but still returns LiteLLM's numbers.
   */
  lookup(providerType: string, vendorModelId: string, opts: { selfHosted?: boolean } = {}): PriceQuote | null {
    if (!providerType || !vendorModelId) return null;
    const fetchedAt = this.fetchedAt ?? new Date(0);

    if (providerType === LlmProviderType.OLLAMA) {
      // Free on a server someone runs. Ollama Cloud is in neither feed and
      // bills per token at its own published rates (ollama.com/pricing):
      // a model its list names is priced from it, any other is unknown,
      // never zero. Callers that do not know the host keep the old zero.
      if (opts.selfHosted === false) {
        const listed = ollamaCloudPrice(vendorModelId);
        if (!listed) return null;
        return { inPerMTok: listed.inPerMTok, outPerMTok: listed.outPerMTok, currency: listed.currency, source: 'vendor_list', fetchedAt: new Date(listed.checked) };
      }
      return { inPerMTok: 0, outPerMTok: 0, currency: 'USD', source: 'native', fetchedAt };
    }

    const primary = this.find(this.litellm, providerType, vendorModelId);
    const secondary = this.find(this.openrouter, providerType, vendorModelId);
    const hit = primary ?? secondary;
    if (!hit) {
      // Neither feed knows it: the vendor's own list, in its own currency.
      const listed = vendorListPrice(providerType, vendorModelId);
      if (!listed) return null;
      return { inPerMTok: listed.inPerMTok, outPerMTok: listed.outPerMTok, currency: listed.currency, source: 'vendor_list', fetchedAt: new Date(listed.checked) };
    }

    const quote: PriceQuote = { ...hit, fetchedAt };
    if (primary && secondary) {
      const inGap = relativeGap(primary.inPerMTok, secondary.inPerMTok);
      const outGap = relativeGap(primary.outPerMTok, secondary.outPerMTok);
      if (inGap > PRICE_DISAGREEMENT_THRESHOLD || outGap > PRICE_DISAGREEMENT_THRESHOLD) {
        quote.disagreement = {
          litellm: { inPerMTok: primary.inPerMTok, outPerMTok: primary.outPerMTok },
          openrouter: { inPerMTok: secondary.inPerMTok, outPerMTok: secondary.outPerMTok },
        };
      }
    }
    return quote;
  }

  /**
   * Write feed prices onto every card that has a provider type and no
   * operator override. Cards the feed cannot price become 'unpriced' so a
   * missing price is visible, never a silent zero.
   */
  async applyToCatalog(organizationId?: string): Promise<ApplyToCatalogResult> {
    // With the provider row: an Ollama card is free only on a server
    // someone runs, and only the row says where it points.
    const rows = await this.modelRepository.find({
      where: organizationId ? { organizationId } : {},
      relations: { provider: true },
    });

    const totals: ApplyToCatalogResult = { priced: 0, unpriced: 0, flagged: 0 };
    const perOrg = new Map<string, ApplyToCatalogResult>();
    const fetchedAt = this.fetchedAt ?? new Date();

    for (const row of rows) {
      // An override is the operator's word; the feed never touches it.
      if (row.pricingOverride || !row.providerType) continue;

      const orgCounts = perOrg.get(row.organizationId) ?? { priced: 0, unpriced: 0, flagged: 0 };
      perOrg.set(row.organizationId, orgCounts);

      const quote = this.lookup(row.providerType, row.vendorModelId, { selfHosted: row.provider ? isSelfHostedOllama(row.provider) : undefined });
      const next: Partial<Model> = {};

      if (quote) {
        next.pricing = {
          inPerMTok: quote.inPerMTok,
          outPerMTok: quote.outPerMTok,
          currency: quote.currency,
          // Prompt-cache prices, when the feed has them: a pod's cached input
          // is priced at these (model-pass-through.service.ts).
          ...(quote.cacheReadPerMTok !== undefined ? { cacheReadPerMTok: quote.cacheReadPerMTok } : {}),
          ...(quote.cacheWritePerMTok !== undefined ? { cacheWritePerMTok: quote.cacheWritePerMTok } : {}),
        };
        next.pricingSource = quote.source;
        next.pricingFetchedAt = quote.fetchedAt;
        if (row.contextLength == null && quote.contextLength) {
          next.contextLength = quote.contextLength;
        }
        // The most a reply may hold, distinct from the context window: the
        // output limit of every call on the model (output-limit.ts). The
        // feed listed mistral-large-4 at 1,048,576 for both, and the card
        // took it, so every checker call on it was refused (Mistral allows
        // 262,144). A stored value as large as the card's context window
        // is that copy, and is cleared when the feed gives no real one.
        const context = row.contextLength ?? quote.contextLength;
        const feedCap = cardOutputCap(quote.maxOutputTokens, context);
        if (feedCap !== undefined) {
          if (row.maxOutputTokens !== feedCap) next.maxOutputTokens = feedCap;
        } else if (row.maxOutputTokens != null && cardOutputCap(row.maxOutputTokens, context) === undefined) {
          next.maxOutputTokens = null;
        }
        // The inputs the feed says the model takes (image, PDF), onto keys
        // the card does not set yet: an operator's explicit value stays.
        const capabilities = withFeedInputs(row.capabilities, quote.inputs);
        if (capabilities) next.capabilities = capabilities;
        orgCounts.priced += 1;
        totals.priced += 1;
        if (quote.disagreement) {
          orgCounts.flagged += 1;
          totals.flagged += 1;
        }
      } else {
        next.pricing = null;
        next.pricingSource = 'unpriced';
        next.pricingFetchedAt = fetchedAt;
        orgCounts.unpriced += 1;
        totals.unpriced += 1;
      }

      // Whether the model answers a conversation at all, priced or not: a
      // model picker leaves out speech, transcription and image models.
      // Onto a card that does not say yet, like the inputs above.
      const kind = withFeedChat(next.capabilities ?? row.capabilities, this.answersChat(row.providerType, row.vendorModelId));
      if (kind) next.capabilities = kind;

      const metadata = { ...(row.metadata ?? {}) };
      if (quote?.disagreement) {
        metadata.pricingDisagreement = quote.disagreement;
      } else {
        delete metadata.pricingDisagreement;
      }
      next.metadata = Object.keys(metadata).length > 0 ? metadata : null;

      if (this.cardChanged(row, next)) {
        Object.assign(row, next);
        // The provider was loaded to read its host; the save writes the card only.
        (row as { provider?: unknown }).provider = undefined;
        await this.modelRepository.save(row);
      }
    }

    for (const [orgId, counts] of perOrg) {
      // Fire-and-forget: the audit trail must never fail the refresh.
      void this.auditLog
        ?.log({
          organizationId: orgId,
          action: AuditAction.MODEL_PRICE_UPDATED,
          resourceType: AuditResource.MODEL,
          resourceId: 'feed',
          resourceName: 'model price feed',
          details: { ...counts, fetchedAt: fetchedAt.toISOString() },
        })
        .catch(() => undefined);
    }

    return totals;
  }

  private counts(): PriceFeedRefreshResult {
    return {
      litellm: this.sourceCounts.litellm,
      openrouter: this.sourceCounts.openrouter,
      fetchedAt: this.fetchedAt ?? new Date(0),
    };
  }

  /** Save only when a field actually moved, so versioned rows do not churn. */
  private cardChanged(row: Model, next: Partial<Model>): boolean {
    const samePricing = (a: ModelPricing | null, b: ModelPricing | null) =>
      (a == null && b == null) ||
      (!!a && !!b && a.inPerMTok === b.inPerMTok && a.outPerMTok === b.outPerMTok && a.currency === b.currency &&
        a.cacheReadPerMTok === b.cacheReadPerMTok && a.cacheWritePerMTok === b.cacheWritePerMTok);
    if (row.pricingSource !== next.pricingSource) return true;
    if (!samePricing(row.pricing, next.pricing ?? null)) return true;
    if (next.contextLength !== undefined && row.contextLength !== next.contextLength) return true;
    if (next.maxOutputTokens !== undefined && row.maxOutputTokens !== next.maxOutputTokens) return true;
    if (next.capabilities !== undefined && JSON.stringify(row.capabilities ?? {}) !== JSON.stringify(next.capabilities)) return true;
    if (JSON.stringify(row.metadata ?? null) !== JSON.stringify(next.metadata ?? null)) return true;
    const previous = row.pricingFetchedAt ? new Date(row.pricingFetchedAt).getTime() : null;
    if (next.pricingSource === 'unpriced') {
      // Record the first time the feed looked; later misses leave the row alone.
      return previous === null;
    }
    // A fresh fetch stamps a new fetchedAt on every priced row.
    return previous !== (next.pricingFetchedAt as Date).getTime();
  }

  /**
   * Exact id, then the id's snapshot alias. Maps are built so that the
   * alias of every feed key is indexed too, which covers the reverse
   * direction (card says "claude-sonnet-4", feed only has the dated id).
   */
  private find(map: Map<string, FeedPrice>, providerType: string, vendorModelId: string): FeedPrice | null {
    const exact = map.get(feedKey(providerType, vendorModelId));
    if (exact) return exact;
    const alias = snapshotAlias(vendorModelId);
    if (alias) {
      const aliased = map.get(feedKey(providerType, alias));
      if (aliased) return aliased;
    }
    return null;
  }

  /**
   * Whether the feed says this model answers a conversation (true), is a
   * model of another kind: speech, transcription, image, video, embedding
   * (false), or does not know it (undefined). Exact id, then its alias.
   */
  answersChat(providerType: string, vendorModelId: string): boolean | undefined {
    if (!providerType || !vendorModelId) return undefined;
    const exact = this.litellmChat.get(feedKey(providerType, vendorModelId));
    if (exact !== undefined) return exact;
    const alias = snapshotAlias(vendorModelId);
    return alias ? this.litellmChat.get(feedKey(providerType, alias)) : undefined;
  }

  private litellmProviderIndex(): Map<string, LlmProviderType> {
    const index = new Map<string, LlmProviderType>();
    for (const [type, mapping] of Object.entries(PROVIDER_FEED_MAPPING)) {
      for (const name of mapping?.litellm ?? []) index.set(name, type as LlmProviderType);
    }
    return index;
  }

  private async fetchLiteLlm(): Promise<NormalisedFeed> {
    const url = process.env.MODEL_PRICE_FEED_LITELLM_URL?.trim() || LITELLM_COST_MAP_URL;
    const response = await callLlmProviderHttp<Record<string, any>>({
      method: 'GET',
      url,
      timeout: FEED_TIMEOUT_MS,
    });
    return this.normaliseLiteLlm(response.data ?? {});
  }

  /**
   * LiteLLM keys are "model", "provider/model" or even
   * "openrouter/vendor/model". Both the bare key and the key minus its
   * first path segment are indexed so a card's vendorModelId matches
   * whichever form the vendor uses. Bare keys are inserted first and win
   * over a stripped key that collides with them.
   */
  normaliseLiteLlm(data: Record<string, any>): NormalisedFeed {
    const providerIndex = this.litellmProviderIndex();
    const map = new Map<string, FeedPrice>();
    const entries: Array<{ type: LlmProviderType; id: string; price: FeedPrice }> = [];
    // Whether each model answers a conversation, priced or not: a speech or
    // image model is often priced per second or per image, and is still not
    // a model to run an agent on.
    const chat = new Map<string, boolean>();
    const kinds: Array<{ type: LlmProviderType; id: string; chat: boolean }> = [];

    for (const [key, raw] of Object.entries(data)) {
      if (!raw || typeof raw !== 'object' || key === 'sample_spec') continue;
      const type = providerIndex.get(String(raw.litellm_provider ?? ''));
      if (!type) continue;
      const answers = modeAnswersChat(raw.mode);
      if (answers !== undefined) kinds.push({ type, id: key, chat: answers });
      const inPerMTok = perTokenToPerMTok(raw.input_cost_per_token);
      const outPerMTok = perTokenToPerMTok(raw.output_cost_per_token);
      if (inPerMTok === null || outPerMTok === null) continue;
      const price: FeedPrice = { inPerMTok, outPerMTok, currency: 'USD', source: 'feed:litellm' };
      withCachePrices(price, raw.cache_read_input_token_cost, raw.cache_creation_input_token_cost);
      const contextLength = Number(raw.max_input_tokens);
      if (Number.isFinite(contextLength) && contextLength > 0) price.contextLength = contextLength;
      const maxOutput = Number(raw.max_output_tokens);
      // A max output as large as the context window is the window copied into the field (output-limit.ts), not a max output.
      const cap = cardOutputCap(maxOutput, price.contextLength);
      if (cap !== undefined) price.maxOutputTokens = cap;
      // Which inputs besides text the model takes: LiteLLM's own flags.
      if (raw.supports_vision === true || raw.supports_pdf_input === true) {
        price.inputs = { image: raw.supports_vision === true, pdf: raw.supports_pdf_input === true };
      }
      entries.push({ type, id: key, price });
    }

    const count = entries.length;
    for (const { type, id, price } of entries) map.set(feedKey(type, id), price);
    for (const { type, id, price } of entries) {
      const slash = id.indexOf('/');
      if (slash > 0) this.setIfAbsent(map, feedKey(type, id.slice(slash + 1)), price);
    }
    this.indexAliases(map);
    // Indexed the same way as the prices, so a card finds its kind by the same id.
    for (const { type, id, chat: answers } of kinds) chat.set(feedKey(type, id), answers);
    for (const { type, id, chat: answers } of kinds) {
      const slash = id.indexOf('/');
      if (slash > 0) this.setIfAbsent(chat, feedKey(type, id.slice(slash + 1)), answers);
    }
    this.indexAliases(chat);
    return { map, count, chat };
  }

  private async fetchOpenRouter(): Promise<NormalisedFeed> {
    const url = process.env.MODEL_PRICE_FEED_OPENROUTER_URL?.trim() || OPENROUTER_MODELS_URL;
    const response = await callLlmProviderHttp<{ data?: any[] }>({
      method: 'GET',
      url,
      timeout: FEED_TIMEOUT_MS,
    });
    return this.normaliseOpenRouter(response.data?.data ?? []);
  }

  /**
   * OpenRouter ids are "vendor/model". They are indexed verbatim for our
   * OpenRouter provider type and, minus the vendor prefix, for the vendor's
   * own provider type as a cross-check against LiteLLM.
   */
  normaliseOpenRouter(models: any[]): NormalisedFeed {
    const map = new Map<string, FeedPrice>();
    let count = 0;
    for (const model of models) {
      const id = typeof model?.id === 'string' ? model.id : null;
      if (!id) continue;
      const inPerMTok = perTokenToPerMTok(model.pricing?.prompt);
      const outPerMTok = perTokenToPerMTok(model.pricing?.completion);
      if (inPerMTok === null || outPerMTok === null) continue;
      const price: FeedPrice = { inPerMTok, outPerMTok, currency: 'USD', source: 'feed:openrouter' };
      withCachePrices(price, model.pricing?.input_cache_read, model.pricing?.input_cache_write);
      const contextLength = Number(model.context_length);
      if (Number.isFinite(contextLength) && contextLength > 0) price.contextLength = contextLength;
      const maxOutput = Number(model.top_provider?.max_completion_tokens);
      // A max output as large as the context window is the window copied into the field (output-limit.ts), not a max output.
      const cap = cardOutputCap(maxOutput, price.contextLength);
      if (cap !== undefined) price.maxOutputTokens = cap;
      // Which inputs besides text the model takes, where OpenRouter lists them.
      const modalities: unknown = model.architecture?.input_modalities;
      if (Array.isArray(modalities)) price.inputs = { image: modalities.includes('image'), pdf: modalities.includes('file') };
      count += 1;

      for (const [type, mapping] of Object.entries(PROVIDER_FEED_MAPPING)) {
        const prefix = mapping?.openrouterPrefix;
        if (prefix === null || prefix === undefined) continue;
        if (prefix === '') {
          map.set(feedKey(type, id), price);
        } else if (id.toLowerCase().startsWith(prefix)) {
          map.set(feedKey(type, id.slice(prefix.length)), price);
        }
      }
    }
    this.indexAliases(map);
    return { map, count };
  }

  /**
   * Register every key's snapshot alias so a card without a date matches
   * a dated feed entry. When several snapshots share an alias the greatest
   * key wins, which for date stamps is the newest.
   */
  private indexAliases<T>(map: Map<string, T>): void {
    const aliases = new Map<string, { key: string; price: T }>();
    for (const [key, price] of map) {
      const sep = key.indexOf('::');
      const alias = snapshotAlias(key.slice(sep + 2));
      if (!alias) continue;
      const aliasKey = `${key.slice(0, sep)}::${alias}`;
      if (map.has(aliasKey)) continue;
      const current = aliases.get(aliasKey);
      if (!current || key > current.key) aliases.set(aliasKey, { key, price });
    }
    for (const [aliasKey, { price }] of aliases) map.set(aliasKey, price);
  }

  private setIfAbsent<T>(map: Map<string, T>, key: string, price: T): void {
    if (!map.has(key)) map.set(key, price);
  }

  private async loadFromCache(): Promise<void> {
    if (!this.redis) return;
    try {
      const raw = await this.redis.get(PRICE_FEED_CACHE_KEY);
      if (!raw) return;
      const cached = JSON.parse(raw) as CachedFeed;
      this.litellm = new Map(cached.litellm ?? []);
      this.openrouter = new Map(cached.openrouter ?? []);
      this.litellmChat = new Map(cached.litellmChat ?? []);
      this.sourceCounts = cached.counts ?? { litellm: this.litellm.size, openrouter: this.openrouter.size };
      this.fetchedAt = cached.fetchedAt ? new Date(cached.fetchedAt) : null;
      this.logger.log(
        `Model price feed loaded from cache: ${this.litellm.size} litellm, ${this.openrouter.size} openrouter entries`,
      );
    } catch (error: any) {
      // A cold start without prices is recoverable; a crash at boot is not.
      this.logger.warn(`Model price feed cache unreadable: ${error.message}`);
    }
  }

  private async saveToCache(): Promise<void> {
    if (!this.redis) return;
    const payload: CachedFeed = {
      fetchedAt: (this.fetchedAt ?? new Date()).toISOString(),
      counts: { ...this.sourceCounts },
      litellm: Array.from(this.litellm.entries()),
      openrouter: Array.from(this.openrouter.entries()),
      litellmChat: Array.from(this.litellmChat.entries()),
    };
    try {
      await this.redis.setex(PRICE_FEED_CACHE_KEY, PRICE_FEED_CACHE_TTL_SECONDS, JSON.stringify(payload));
    } catch (error: any) {
      this.logger.warn(`Model price feed cache write failed: ${error.message}`);
    }
  }
}
