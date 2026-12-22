import type { LlmProvider } from '../../entities/llm-provider.entity';

/** A provider call's timeout when its connection names none. */
export const PROVIDER_DEFAULT_TIMEOUT_MS = 30_000;

/** The longest one model call may run: the ceiling the runner holds every call to. */
export const LLM_CALL_CEILING_MS = 120_000;

/**
 * How long a provider call may stay silent before it is given up.
 *
 * A streamed call (every main step) hears from the provider with each
 * chunk, so the connection's timeout bounds the silence between chunks.
 * A call that is not streamed (a checker, a summary) hears nothing until
 * the whole reply is written, so the same number bounds the whole reply:
 * checkers reading a week of hourly forecasts were cut off at 30s while
 * the run's own steps on the same provider went through. Such a call may
 * ask for more with `timeoutMs`, never past the runner's ceiling.
 */
export function providerCallTimeout(
  provider: Pick<LlmProvider, 'configuration'> | null | undefined,
  request?: { timeoutMs?: number } | null,
): number {
  const own = provider?.configuration?.timeout || PROVIDER_DEFAULT_TIMEOUT_MS;
  const asked = request?.timeoutMs && request.timeoutMs > 0 ? Math.min(request.timeoutMs, LLM_CALL_CEILING_MS) : 0;
  return Math.max(own, asked);
}
