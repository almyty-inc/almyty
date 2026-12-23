import { AgentRun, AgentRunStatus } from '../../../entities/agent-run.entity';
import { actionSteps } from '../run-actions';

/**
 * A standing thread (always on) is one conversation across every wake. A
 * wake that was cancelled or failed left its messages in it: the request
 * that woke it, the calls it planned, the results it read. The next wake
 * read all of that as work still to do. Run bb646519 was woken by one pull
 * request and went through six others that cancelled wakes had left behind,
 * then ran out of tokens after it had already posted its review.
 *
 * So each wake starts on its own trigger: the messages of a run of the
 * thread that did not finish are left out of what later wakes read, and a
 * short note says what happened to it (and what it had already done, so it
 * is not done twice). Nothing is deleted: the run keeps its steps, and the
 * conversation keeps its messages for the people who read it.
 */

/** Run statuses after which a wake's unfinished work is not carried into the next one. */
export const UNFINISHED_RUN_STATUSES: readonly AgentRunStatus[] = [
  AgentRunStatus.CANCELLED,
  AgentRunStatus.FAILED,
  AgentRunStatus.TIMEOUT,
];

/** At most this many notes about unfinished wakes go to the model. */
export const MAX_UNFINISHED_NOTES = 3;
/** At most this many actions are named per note. */
const MAX_ACTIONS_PER_NOTE = 5;

/**
 * Leave out the messages of the given runs. A message with no run (a run's
 * opening request, saved before its run existed) belongs to the run of the
 * next message that has one.
 */
export function leaveOutRuns<T extends { runId?: string | null }>(history: T[], leaveOut: ReadonlySet<string>): T[] {
  if (!leaveOut.size) return history;
  const owner: Array<string | null> = new Array(history.length).fill(null);
  let next: string | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const own = history[i]?.runId ?? null;
    if (own) next = own;
    owner[i] = own ?? next;
  }
  return history.filter((_, i) => !(owner[i] && leaveOut.has(owner[i]!)));
}

/** What a wake that did not finish had done: the names of its tools that changed something and ran. */
export function actionsOf(run: Pick<AgentRun, 'steps'>, isAction: (toolId: string | undefined, toolName: string) => boolean): string[] {
  return actionSteps(run, isAction, MAX_ACTIONS_PER_NOTE).map((a) => a.tool);
}

const ENDED: Record<string, string> = {
  [AgentRunStatus.CANCELLED]: 'was cancelled',
  [AgentRunStatus.FAILED]: 'failed',
  [AgentRunStatus.TIMEOUT]: 'timed out',
};

/** One short line per unfinished wake, most recent last, for the system prompt. */
export function unfinishedWakesNote(
  runs: Array<Pick<AgentRun, 'id' | 'status' | 'createdAt' | 'metadata'> & { actions: string[] }>,
): string | null {
  if (!runs.length) return null;
  const lines = runs.slice(-MAX_UNFINISHED_NOTES).map((r) => {
    const when = r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'Earlier';
    const why = typeof r.metadata?.wokenBy === 'string' && r.metadata.wokenBy.trim() ? ` (${r.metadata.wokenBy.trim().slice(0, 120)})` : '';
    const done = r.actions.length ? ` Already done, do not do again: ${r.actions.join(', ')}.` : ' It did nothing that changed anything.';
    return `- ${when}${why}: ${ENDED[r.status] ?? 'stopped'} before it finished.${done}`;
  });
  return [
    '[EARLIER WAKES THAT DID NOT FINISH]',
    'These wakes stopped before they finished. What they were asked and what they planned is not carried over and is not yours to pick up: work on what woke you this time.',
    ...lines,
  ].join('\n');
}
