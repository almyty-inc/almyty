import type { Costs } from '../../common/money';

/**
 * A model call stopped part-way because the run it belongs to was cancelled
 * (its AbortSignal fired). `spent` is what the call cost as far as it got:
 * nothing if the vendor had not started answering, else the prompt it read
 * and what it streamed, estimated at four characters a token (the vendor
 * sends its own count only at the end of a stream, which an aborted call
 * never reaches). The run records that and nothing more.
 */
export class AbortedModelCallError extends Error {
  readonly name = 'AbortedModelCallError';
  constructor(readonly spent: { cost: number; costs: Costs; tokens: number; inputTokens: number; outputTokens: number }) {
    super('The model call was stopped: its run was cancelled');
  }
}

/** Whether `error` is the abort of a call whose `signal` fired. */
export function isAbort(error: any, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  const name = error?.name ?? error?.cause?.name;
  return name === 'AbortError' || name === 'CanceledError' || error?.code === 'ERR_CANCELED';
}

/** Rough tokens in what a model was sent or wrote: four characters a token. */
export function roughTokens(value: unknown): number {
  if (value == null) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil((text?.length ?? 0) / 4);
}
