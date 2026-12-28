import type { AgentRun } from '../../../entities/agent-run.entity';
import { AgentRunStatus } from '../../../entities/agent-run.entity';
import { inputWords } from '../../agents/agent-memory.keeper';
import { answerText } from '../../agents/compat-agent-invoker.service';

/**
 * A finished run of the agent as a web chat shows it before the visitor
 * writes anything (web-chat-extras.ts, `recordedRunId`): what it was asked,
 * when, what it answered or the error it stopped on, and the tool calls it
 * made on the way. The page labels it a recorded test run; it is never
 * presented as an answer to the visitor.
 */
export interface RecordedRunView {
  status: 'completed' | 'failed';
  /** What the run was asked. */
  input: string;
  /** The answer, when it completed. */
  answer: string | null;
  /** Why it stopped, when it failed. */
  error: string | null;
  /** When it was started and when it ended (ISO). */
  ranAt: string;
  finishedAt: string | null;
  /** Its tool calls, in order: the tool's name, the arguments and what came back. */
  toolCalls: Array<{ tool: string; arguments: unknown; result: unknown; error: string | null }>;
}

/** The most of one tool argument or result a recorded run shows. */
export const RECORDED_VALUE_MAX_CHARS = 2000;
/** The most tool calls a recorded run lists. */
export const RECORDED_TOOL_CALLS_MAX = 10;

/** Built-ins the visitor has no use for seeing (pauses, memory housekeeping). */
const QUIET_TOOLS = new Set(['wait', 'store_memory', 'recall_memory', 'forget_memory']);

function bounded(value: unknown): unknown {
  if (value === undefined) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return null;
  if (text.length <= RECORDED_VALUE_MAX_CHARS) return value;
  return `${text.slice(0, RECORDED_VALUE_MAX_CHARS)}…`;
}

/**
 * The view of `run`, or null when it is not one to show: still running,
 * cancelled, or waiting on someone. A failed run is shown with its error,
 * never left out, so the page cannot imply a success that did not happen.
 */
export function recordedRunView(run: AgentRun | null | undefined): RecordedRunView | null {
  if (!run) return null;
  const failed = run.status === AgentRunStatus.FAILED;
  if (run.status !== AgentRunStatus.COMPLETED && !failed) return null;
  const toolCalls = (Array.isArray(run.steps) ? run.steps : [])
    .filter((s) => s?.type === 'tool_call' && typeof s.input?.tool === 'string' && !QUIET_TOOLS.has(s.input.tool))
    .slice(0, RECORDED_TOOL_CALLS_MAX)
    .map((s) => ({
      tool: String(s.input.tool),
      arguments: bounded(s.input.parameters ?? null),
      result: bounded(s.output ?? null),
      error: typeof s.error === 'string' && s.error ? s.error : null,
    }));
  const last = Array.isArray(run.steps) && run.steps.length ? run.steps[run.steps.length - 1]?.timestamp : null;
  return {
    status: failed ? 'failed' : 'completed',
    input: inputWords(run.input),
    answer: failed ? null : answerText(run.output) || null,
    error: failed ? run.error || 'The run stopped without saying why.' : null,
    ranAt: new Date(run.createdAt).toISOString(),
    finishedAt: typeof last === 'string' ? last : null,
    toolCalls,
  };
}
