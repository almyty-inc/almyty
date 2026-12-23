import { AgentRun } from '../../entities/agent-run.entity';

/** One thing a run did that changed something: a tool call that is not read-only and ran. */
export interface RunAction {
  /** The tool as the run called it. */
  tool: string;
  toolId?: string;
  /** When the call was recorded. */
  at?: string;
}

/**
 * The calls of a run that changed something and ran: `tool_call` steps with
 * no error that were not held, rejected or left undecided, whose tool
 * `isAction` says changes something. In the order they ran, each tool once
 * (its first call), at most `max`.
 */
export function actionSteps(
  run: Pick<AgentRun, 'steps'>,
  isAction: (toolId: string | undefined, toolName: string) => boolean,
  max = 10,
): RunAction[] {
  const out: RunAction[] = [];
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    const s = step as any;
    if (s?.type !== 'tool_call' || s.error) continue;
    const status = s.output?.status;
    if (status === 'waiting_approval' || status === 'rejected' || status === 'expired') continue;
    const name = typeof s.input?.tool === 'string' ? s.input.tool : null;
    if (!name || !isAction(s.input?.toolId, name) || out.some((a) => a.tool === name)) continue;
    out.push({ tool: name, ...(s.input?.toolId ? { toolId: s.input.toolId } : {}), ...(s.timestamp ? { at: s.timestamp } : {}) });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The run's tool ids, for reading which of them only read (`sideEffect`).
 */
export function toolIdsOf(run: Pick<AgentRun, 'steps'>): string[] {
  return [...new Set((Array.isArray(run.steps) ? run.steps : []).map((s: any) => s?.input?.toolId).filter((id: unknown): id is string => typeof id === 'string'))];
}
