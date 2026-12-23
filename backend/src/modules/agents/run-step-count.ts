import type { AgentRun } from '../../entities/agent-run.entity';

/**
 * How many steps a run took: the entries on its step list, as its run page
 * lists and counts them (each model call, each tool call, the explore and
 * brief steps). A child run's (an explorer's) own steps are its own, on its
 * own page, and are not counted here.
 *
 * Not `currentStep`: that is the loop's turn counter, which `maxSteps`
 * limits, and one turn is a model call plus every tool it called. Filmed,
 * the chat CLI read `currentStep` and said "10 steps" for a run whose page
 * said "Steps 21". The run API serves this as `stepCount`, so every
 * surface shows the same number.
 */
export function runStepCount(run: Pick<AgentRun, 'steps' | 'currentStep'>): number {
  return Array.isArray(run.steps) ? run.steps.length : (run.currentStep ?? 0);
}

/** The run with its `stepCount`, for the API. */
export function withStepCount<R extends Pick<AgentRun, 'steps' | 'currentStep'>>(run: R): R & { stepCount: number } {
  return Object.assign(run, { stepCount: runStepCount(run) });
}
