/**
 * A run that failed on one of its limits after doing real work (run
 * bb646519 posted its review, then reached its token budget) is not a bare
 * "Failed": it stopped on a limit, and what it did before that stands.
 * The backend records the limit on `metadata.limitTrip` and the actions
 * that went through on `metadata.actionsTaken`.
 */
import { readableToolName } from './tool-names'

/** Each limit, in the words after "Stopped:". */
export const LIMIT_WORDS: Record<string, string> = {
  TOKEN_LIMIT_EXCEEDED: 'token limit',
  MAX_STEPS_EXCEEDED: 'step limit',
  BUDGET_EXCEEDED: 'cost cap',
  TIMEOUT: 'time limit',
  TOOL_CALL_LIMIT_EXCEEDED: 'tool-call limit',
  RECURSION_DEPTH_EXCEEDED: 'nesting limit',
  CONTEXT_BUDGET_EXCEEDED: 'context budget',
}

export interface ActionTaken {
  tool: string
  toolId?: string
  at?: string
  /** The tool's name for people (backend readableToolName). */
  title?: string
}

export interface StoppedRun {
  /** "Stopped: token limit". */
  label: string
  /** The limit's explanation, for the person who can raise it. */
  message: string | null
  /** What went through before it stopped. */
  actions: Array<ActionTaken & { name: string }>
}

/** How a failed run stopped on a limit, or null for any other run. */
export function stoppedOn(run: { status: string; metadata?: Record<string, any> | null } | null | undefined): StoppedRun | null {
  if (!run || run.status !== 'failed') return null
  const trip = run.metadata?.limitTrip
  const words = trip && typeof trip.code === 'string' ? LIMIT_WORDS[trip.code] : undefined
  if (!words) return null
  const listed: unknown[] = Array.isArray(run.metadata?.actionsTaken) ? run.metadata!.actionsTaken : []
  const actions = listed
    .filter((a): a is ActionTaken => !!a && typeof (a as ActionTaken).tool === 'string')
    .map((a) => ({ ...a, name: typeof a.title === 'string' && a.title.trim() ? a.title.trim() : readableToolName({ name: a.tool }) }))
  return { label: `Stopped: ${words}`, message: typeof trip.message === 'string' ? trip.message : null, actions }
}
