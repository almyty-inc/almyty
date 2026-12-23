import type { AgentRun } from '../../entities/agent-run.entity';
import { notDone, type RunWritten } from './run-event-writer';

/**
 * A run's child runs: the explorers, agent panelists and teammates a
 * strategy starts (AutonomousStrategyRunner.runChild), the specialists and
 * agents it calls, collaboration members. Two rules hold for all of them:
 *
 *  - a child never outlives its parent. When a run ends -- completed,
 *    failed, cancelled, timed out -- every child still going is cancelled,
 *    and each of those cancels its own (AgentRuntimeService watches run
 *    writes for this). An explorer left running after its parent failed
 *    spent money, ran to its step limit and opened a pull request nobody
 *    asked for.
 *  - what a child does shows on its parent's stream: its tool calls and
 *    steps are forwarded to the parent's event stream tagged with who made
 *    them (forwardedEvent), so ACP, the chat CLI and Try it show progress
 *    while the explorers work instead of nothing for a minute.
 */

/** The error a child run cancelled because its parent ended carries. */
export const PARENT_ENDED_ERROR = 'Stopped: the run that started it ended first.';

const DONE = ['completed', 'failed', 'cancelled', 'timeout'];

/** Whether this write ended the run (it was going before and is done after). */
export function runEndedBy(written: Pick<RunWritten, 'before' | 'after' | 'progress'>): boolean {
  if (written.progress) return false;
  const was = String(written.before?.status ?? '');
  const now = String(written.after?.status ?? '');
  return !DONE.includes(was) && DONE.includes(now);
}

/**
 * Cancel every child of `parentRunId` still going, through `cancel` (which
 * returns whether it did; one that ended in the meantime is left as it
 * ended). Returns the ids cancelled. Grandchildren follow: cancelling a
 * child is itself a run ending.
 */
export async function cancelLiveChildren(
  runs: { find(options: any): Promise<Array<Pick<AgentRun, 'id'>>> },
  parentRunId: string,
  cancel: (childRunId: string) => Promise<boolean>,
): Promise<string[]> {
  const live = await runs.find({ where: { parentRunId, status: notDone() } as any, select: { id: true } as any });
  const cancelled: string[] = [];
  for (const child of live) {
    if (await cancel(child.id)) cancelled.push(child.id);
  }
  return cancelled;
}

/** Who a forwarded event came from: the child run and the role it ran for. */
export interface ChildTag {
  runId: string;
  key: string;
  name: string;
  purpose: string;
  /** What a client shows, e.g. "Explorer 1 · deepseek-chat". */
  label: string;
}

/** The tag for a role's child run. */
export function childTag(role: { key: string; name: string; purpose: string; model?: string }, runId: string): ChildTag {
  const model = typeof role.model === 'string' && role.model && !role.name.includes(role.model) ? role.model : '';
  return { runId, key: role.key, name: role.name, purpose: role.purpose, label: model ? `${role.name} · ${model}` : role.name };
}

/** Child event types forwarded under their own name: a client shows them like the parent's own tool calls. */
const SAME_NAME = new Set(['tool.started', 'tool.result']);
/**
 * Child events not forwarded at all: streamed tokens (`*.chunk`). A
 * child's tokens are not the parent's answer, and a surface that streams
 * the parent's answer must never show them (answer-stream.filter.ts).
 */
const isTokenEvent = (type: string): boolean => type.endsWith('.chunk');

/**
 * A child's event as its parent's stream carries it, or null when it is
 * not forwarded. Tool calls keep their name (`tool.started`, `tool.result`)
 * with the child's run id in front of the call id, so two explorers' calls
 * never share one; everything else is renamed `child.<type>` (a child's
 * `run.completed` must not end its parent's stream). Every forwarded event
 * carries `child`, the tag of the run that made it: the innermost one, for
 * an event that came up from a grandchild.
 */
export function forwardedEvent(type: string, data: any, tag: ChildTag): { type: string; data: any } | null {
  if (isTokenEvent(type)) return null;
  const body = data && typeof data === 'object' && !Array.isArray(data) ? data : { value: data };
  if (body.child) return { type: SAME_NAME.has(type) || type === 'client_tool.requested' || type.startsWith('child.') ? type : `child.${type}`, data: body };
  // A child's editor tool call (client-tools.ts) goes to the parent's
  // client like the parent's own: under its own name, with the run the
  // result is posted to (`runId`) and that run's own call id
  // (`runToolCallId`) beside the prefixed id its tool events carry.
  if (type === 'client_tool.requested') {
    const id = body.toolCallId;
    return {
      type,
      data: { ...body, ...(id !== undefined ? { toolCallId: `${tag.runId}:${id}`, runToolCallId: id } : {}), runId: tag.runId, child: tag },
    };
  }
  if (SAME_NAME.has(type)) {
    return {
      type,
      data: { ...body, ...(body.toolCallId !== undefined ? { toolCallId: `${tag.runId}:${body.toolCallId}` } : {}), child: tag },
    };
  }
  return { type: type.startsWith('child.') ? type : `child.${type}`, data: { ...body, child: tag } };
}
