import type { StepMachine } from '../../entities/agent-run.entity';

/**
 * Which hosted machine ran a tool call, on the run's step: the run view
 * says "Ran on <environment>" and, when the machine had to start first,
 * how long that took. The tool executor puts the machine on the result
 * (`metadata.machine`); a call that waited for its machine carries the time
 * it first heard "starting" (`wakingSince`) to the call that ran.
 */
export function stepMachine(result: { metadata?: Record<string, any> } | null | undefined, wakingSince?: number): { machine: StepMachine } | Record<string, never> {
  const m = result?.metadata?.machine as StepMachine | undefined;
  if (!m || typeof m.environmentId !== 'string') return {};
  const coldStartMs = typeof wakingSince === 'number' && wakingSince > 0 ? Math.max(0, Date.now() - wakingSince) : undefined;
  return { machine: { ...m, ...(coldStartMs !== undefined ? { coldStartMs } : {}) } };
}
