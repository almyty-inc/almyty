import { HttpException, HttpStatus } from '@nestjs/common';

import { LlmProviderType } from '../../entities/llm-provider-type';

/**
 * The starter model: a provider connection almyty pays for, so a new
 * organization can run its first agent before it has a key of its own
 * (docs/models.md, "Starter model").
 *
 * Everything about it is server configuration, read at call time:
 *
 *   STARTER_MODEL_API_KEY      the key. Unset: the feature is off.
 *   STARTER_MODEL_PROVIDER     any provider type almyty supports (default anthropic)
 *   STARTER_MODEL              the model id at that provider (default claude-haiku-5-5)
 *   STARTER_MODEL_CONFIG       optional JSON, the connection's other fields
 *                              (an apiUrl, a region), as the connect form takes them
 *   STARTER_ALLOWANCE_USD      what one organization may spend, ever (default 1.00)
 *   STARTER_RATE_LIMIT_PER_MINUTE  calls per organization per minute (default 20)
 *
 * The key never touches the database: the connection row has no
 * credential, and `LlmProvider.getDecryptedApiKey()` reads it from here.
 */

export const STARTER_DEFAULT_PROVIDER = LlmProviderType.ANTHROPIC;
/**
 * Claude Haiku 5.5: $0.10 in / $0.50 out per million tokens. Mistral Small
 * costs the same in and $0.30 out; agent calls are mostly input (tool
 * schemas, history), so the two cost about the same per run, and Haiku 5.5
 * is the better tool caller. The default only; any model can be configured.
 */
export const STARTER_DEFAULT_MODEL = 'claude-haiku-5-5';
export const STARTER_DEFAULT_ALLOWANCE_USD = 1;
export const STARTER_DEFAULT_RATE_PER_MINUTE = 20;
/** The connection's name on the Models page. */
export const STARTER_PROVIDER_NAME = 'almyty starter';

export interface StarterModelConfig {
  provider: LlmProviderType;
  model: string;
  allowanceUsd: number;
  ratePerMinute: number;
  /** Connection fields besides the key (STARTER_MODEL_CONFIG). */
  configuration: Record<string, unknown>;
}

type Env = Record<string, string | undefined>;

function positiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** The starter key, or undefined when none is configured. Never logged, never returned by an API. */
export function starterModelApiKey(env: Env = process.env): string | undefined {
  const key = env.STARTER_MODEL_API_KEY?.trim();
  return key ? key : undefined;
}

/** The configuration, or null when the feature is off (no key, or a provider type almyty does not know). */
export function starterModelConfig(env: Env = process.env): StarterModelConfig | null {
  if (!starterModelApiKey(env)) return null;
  const provider = (env.STARTER_MODEL_PROVIDER?.trim() || STARTER_DEFAULT_PROVIDER) as LlmProviderType;
  if (!(Object.values(LlmProviderType) as string[]).includes(provider)) return null;
  let configuration: Record<string, unknown> = {};
  if (env.STARTER_MODEL_CONFIG?.trim()) {
    try {
      const parsed = JSON.parse(env.STARTER_MODEL_CONFIG);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) configuration = parsed;
    } catch {
      return null;
    }
  }
  // The key is never part of the stored configuration.
  delete configuration.apiKey;
  delete configuration.usageApiKey;
  return {
    provider,
    model: env.STARTER_MODEL?.trim() || STARTER_DEFAULT_MODEL,
    allowanceUsd: positiveNumber(env.STARTER_ALLOWANCE_USD, STARTER_DEFAULT_ALLOWANCE_USD),
    ratePerMinute: Math.floor(positiveNumber(env.STARTER_RATE_LIMIT_PER_MINUTE, STARTER_DEFAULT_RATE_PER_MINUTE)),
    configuration,
  };
}

/** Where a person connects their own provider. */
export function modelsPageUrl(): string {
  let base = process.env.FRONTEND_URL || 'https://app.almyty.com';
  while (base.endsWith('/')) base = base.slice(0, -1);
  return `${base}/models`;
}

export const STARTER_ALLOWANCE_USED = 'STARTER_ALLOWANCE_USED';
export const STARTER_NOT_ALLOWED = 'STARTER_NOT_ALLOWED';
export const STARTER_RATE_LIMITED = 'STARTER_RATE_LIMITED';

function dollars(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** The words a call gets once the organization's free allowance is spent. */
export function allowanceUsedMessage(allowanceUsd: number): string {
  return (
    `Your free starter allowance of ${dollars(allowanceUsd)} is used up. ` +
    `Connect your own model provider on the Models page to keep going: ${modelsPageUrl()}`
  );
}

/** A call on the starter model the organization may not make (402, 403 or 429), with the words to show. */
export class StarterModelError extends HttpException {
  constructor(readonly code: string, message: string, status: HttpStatus) {
    super({ code, message, modelsUrl: modelsPageUrl() }, status);
    this.name = 'StarterModelError';
  }

  static allowanceUsed(allowanceUsd: number): StarterModelError {
    return new StarterModelError(STARTER_ALLOWANCE_USED, allowanceUsedMessage(allowanceUsd), HttpStatus.PAYMENT_REQUIRED);
  }

  static unverified(): StarterModelError {
    return new StarterModelError(
      STARTER_NOT_ALLOWED,
      `The free starter model needs a verified email address. Verify your email, or connect your own model provider on the Models page: ${modelsPageUrl()}`,
      HttpStatus.FORBIDDEN,
    );
  }

  static off(): StarterModelError {
    return new StarterModelError(
      STARTER_NOT_ALLOWED,
      `The free starter model is not offered here. Connect your own model provider on the Models page: ${modelsPageUrl()}`,
      HttpStatus.FORBIDDEN,
    );
  }

  static rateLimited(perMinute: number): StarterModelError {
    return new StarterModelError(
      STARTER_RATE_LIMITED,
      `The free starter model takes at most ${perMinute} calls a minute. Wait a minute, or connect your own model provider on the Models page: ${modelsPageUrl()}`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
