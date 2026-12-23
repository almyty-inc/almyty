import type { AgentRun } from '../../entities/agent-run.entity';

/**
 * Time a run spends asleep while its hosted machine wakes up, counted in
 * its duration.
 *
 * A call that finds the machine starting does not fail: the run sleeps and
 * makes the call again once the machine should be up (retryWakingCalls),
 * within the wake budget. `executionTime` adds up only the steps' own
 * durations, so those sleeps were missing: the filmed run's page said
 * Duration 58s for 88 s from Enter to answer, 30 s of it the machine
 * waking. The sleep's start is kept on the run (`metadata.machineSleepSince`)
 * and, when the run is picked up again, the time since is added to its
 * `executionTime` and to `metadata.machineWaitMs`, which the run page
 * names under Duration.
 */

/** The run goes to sleep for its machine now. */
export function startMachineWait(run: Pick<AgentRun, 'metadata'>, now = Date.now()): void {
  run.metadata = { ...(run.metadata || {}), machineSleepSince: now };
}

/** The run is picked up after sleeping for its machine: the wait counts in its duration. Returns the time added. */
export function settleMachineWait(run: Pick<AgentRun, 'metadata' | 'executionTime'>, now = Date.now()): number {
  const since = Number(run.metadata?.machineSleepSince);
  if (!Number.isFinite(since) || since <= 0) return 0;
  const waited = Math.max(0, now - since);
  const { machineSleepSince: _done, ...rest } = run.metadata || {};
  run.metadata = { ...rest, machineWaitMs: (Number(rest.machineWaitMs) || 0) + waited };
  run.executionTime = (run.executionTime || 0) + waited;
  return waited;
}
