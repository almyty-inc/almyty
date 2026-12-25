import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { Message, MessageRole } from '../../entities/message.entity';
import { isPublicTurn } from '../gateways/visitor-transcript';
import { approvalEnding } from '../gateways/channels/visitor-reply-stream';
import type {
  Task,
  TaskStatus,
  TaskState,
  Part,
  Role,
  A2AMessage,
} from './types/a2a-spec.types';
import { dataPart, textPart } from './types/a2a-spec.types';

/**
 * How a task is shown to the caller beyond what the run row says.
 *
 * `providerName`: who approves on the provider's side (the organization
 * serving the agent), named in the status message of a run waiting for
 * approval. `submitted`: the task was created by this very request and the
 * caller did not wait for it, so it is reported as SUBMITTED while its run
 * has not yet settled.
 */
export interface TaskViewOptions {
  providerName?: string | null;
  submitted?: boolean;
}

/**
 * Map an AgentRun to the corresponding A2A TaskState.
 *
 * A2A v1.0 carries the ProtoJSON encoding of the `TaskState` enum on every
 * binding, JSON-RPC included, hence the TASK_STATE_* values. (v0.2.x / v0.3.x
 * used lowercase kebab-case strings; see types/a2a-spec.types.ts.)
 *
 * WAITING_APPROVAL is WORKING, with a status message saying so (see
 * approvalStatusText). A person on the provider's side has to approve; the
 * caller has nothing to send. INPUT_REQUIRED ("the agent requires
 * additional user input") and AUTH_REQUIRED ("authentication is required")
 * are the interrupted states in a2a.proto, in which the CALLER must act:
 * a conforming client stops there, and a blocking SendMessage returns,
 * waiting on itself for a move it can never make. How the wait ends is
 * mapped in agentRunToTask: approved, the task goes on WORKING; turned
 * down so the run stops, REJECTED ("the agent has decided to not perform
 * the task ... once it has determined it can't or won't proceed").
 */
export function mapRunStatusToTaskState(status: AgentRunStatus): TaskState {
  switch (status) {
    case AgentRunStatus.PENDING:
      return 'TASK_STATE_SUBMITTED';
    case AgentRunStatus.RUNNING:
      return 'TASK_STATE_WORKING';
    case AgentRunStatus.WAITING_INPUT:
      return 'TASK_STATE_INPUT_REQUIRED';
    case AgentRunStatus.WAITING_APPROVAL:
      return 'TASK_STATE_WORKING';
    case AgentRunStatus.COMPLETED:
      return 'TASK_STATE_COMPLETED';
    case AgentRunStatus.FAILED:
      return 'TASK_STATE_FAILED';
    case AgentRunStatus.CANCELLED:
      return 'TASK_STATE_CANCELED';
    case AgentRunStatus.TIMEOUT:
      return 'TASK_STATE_FAILED';
    case AgentRunStatus.SLEEPING:
      return 'TASK_STATE_WORKING';
    default:
      return 'TASK_STATE_WORKING';
  }
}

/** Who approves, in the caller's words: "the Northwind team", or the agent's owner. */
function approverOf(providerName?: string | null): string {
  const who = providerName?.trim();
  return who ? `the ${who} team` : 'the agent’s owner';
}

/** The status message of a task whose run waits for a person on the provider's side. */
export function approvalStatusText(providerName?: string | null): string {
  return `Waiting for approval from ${approverOf(providerName)}`;
}

/** The status message of a task whose run an approval decision stopped. */
export function approvalEndText(ending: string, providerName?: string | null): string {
  const who = approverOf(providerName);
  return ending === 'approval.expired'
    ? `Stopped: nobody from ${who} approved this in time.`
    : `Declined by ${who}.`;
}

/** The status message of a failed task: the error itself stays with the provider. */
export const FAILED_STATUS_TEXT = 'The agent could not finish this request.';

/** A timestamp as ISO 8601, whether the row handed back a Date or a string. */
function isoOf(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return typeof value === 'string' && value ? value : undefined;
}

/** The text of a message, whatever shape it was stored in. */
function textOf(msg: Message): string {
  const text = typeof msg.getTextContent === 'function' ? msg.getTextContent() : msg.content;
  return typeof text === 'string' ? text : '';
}

/**
 * Convert internal Message entities into A2A Task history.
 *
 * `Task.history` is the conversation as the caller had it: what the caller
 * sent and what the agent answered. Never tool calls, tool results, system
 * text, runtime scaffolding or an empty turn: a tool result is the
 * provider's own data (trade terms, internal notes), and handing it to an
 * external caller is a leak, not a transcript. The same rule as a visitor's
 * transcript (gateways/visitor-transcript.ts).
 */
function messagesToHistory(
  messages: Message[],
  taskId: string,
  contextId?: string,
): A2AMessage[] {
  const history: A2AMessage[] = [];
  messages.forEach((msg, index) => {
    if (!isPublicTurn(msg)) return;
    const text = textOf(msg);
    if (!text.trim()) return;
    const role: Role = msg.role === MessageRole.USER ? 'ROLE_USER' : 'ROLE_AGENT';
    history.push({
      messageId: msg.id || `${taskId}-msg-${index}`,
      role,
      parts: [textPart(text)],
      taskId,
      ...(contextId ? { contextId } : {}),
    });
  });
  return history;
}

/** A JSON object in `source`, or null. Arrays and scalars are not a DataPart. */
function parseObject(source: string): Record<string, any> | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The structured data in an agent's answer: the answer itself when it is a
 * JSON object, else the first fenced code block (```json or bare) that holds
 * one. Read with indexOf rather than a regex, so a long answer costs a scan.
 */
export function structuredDataOf(answer: string): Record<string, any> | null {
  const whole = parseObject(answer);
  if (whole) return whole;
  const fence = '```';
  let at = answer.indexOf(fence);
  while (at !== -1) {
    const lineEnd = answer.indexOf('\n', at + fence.length);
    if (lineEnd === -1) return null;
    const close = answer.indexOf(fence, lineEnd + 1);
    if (close === -1) return null;
    const found = parseObject(answer.slice(lineEnd + 1, close));
    if (found) return found;
    at = answer.indexOf(fence, close + fence.length);
  }
  return null;
}

/** The parts of an answer: its text, and its structured data when it carries any. */
export function answerParts(output: unknown): Part[] {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    return [textPart(JSON.stringify(output)), dataPart(output as Record<string, any>)];
  }
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  const data = structuredDataOf(text);
  return data ? [textPart(text), dataPart(data)] : [textPart(text)];
}

/**
 * Map an AgentRun (with associated messages) to an A2A Task.
 *
 * Only what the caller may see: the task, its context, its status and the
 * answer. The run's cost, tokens, model, agent id and other internals are
 * the provider's business and stay out of the task, metadata included.
 */
export function agentRunToTask(run: AgentRun, messages: Message[], options: TaskViewOptions = {}): Task {
  let state = mapRunStatusToTaskState(run.status);
  if (options.submitted && state === 'TASK_STATE_WORKING' && run.status === AgentRunStatus.RUNNING) {
    state = 'TASK_STATE_SUBMITTED';
  }

  // A run a person on the provider's side stopped by turning an approval
  // down is the agent declining the task (REJECTED, terminal); one stopped
  // because nobody decided in time is CANCELED. The same reading of the
  // run as the web chat's (visitor-reply-stream.ts approvalEnding).
  const approvalEnd = run.status === AgentRunStatus.CANCELLED ? approvalEnding(run) : undefined;
  if (approvalEnd === 'approval.rejected') state = 'TASK_STATE_REJECTED';

  // Prefer the external A2A contextId (set via SendMessage message.contextId)
  // over the internal conversationId so round-trip filtering works. Fall back
  // to the run id: TaskStatusUpdateEvent.contextId is required, so a Task
  // without one cannot produce a valid stream event.
  const contextId = run.metadata?.a2aContextId || run.conversationId || run.id;

  // The latest status message: the wait for approval, how it ended, or the
  // agent's own words to the caller (its answer, or the question it waits
  // on). Never the run's error text or the approver's note: those are the
  // provider's internals (tool failures, spend caps, a manager's reasons),
  // which a web chat visitor is not shown either.
  const statusParts: Part[] = [];
  if (run.status === AgentRunStatus.WAITING_APPROVAL) {
    statusParts.push(textPart(approvalStatusText(options.providerName)));
  } else if (approvalEnd) {
    statusParts.push(textPart(approvalEndText(approvalEnd, options.providerName)));
  } else if (state === 'TASK_STATE_FAILED') {
    statusParts.push(textPart(FAILED_STATUS_TEXT));
  } else if (run.output && (state === 'TASK_STATE_COMPLETED' || state === 'TASK_STATE_INPUT_REQUIRED')) {
    const text =
      typeof run.output === 'string' ? run.output : JSON.stringify(run.output);
    if (text.trim()) statusParts.push(textPart(text));
  }

  const statusMessage: A2AMessage | undefined =
    statusParts.length > 0
      ? {
          messageId: `${run.id}-status`,
          role: 'ROLE_AGENT',
          parts: statusParts,
          taskId: run.id,
          contextId,
        }
      : undefined;

  const taskStatus: TaskStatus = {
    state,
    message: statusMessage,
    timestamp: run.updatedAt?.toISOString() || new Date().toISOString(),
  };

  const task: Task = {
    id: run.id,
    contextId,
    status: taskStatus,
    history: messagesToHistory(messages, run.id, contextId),
    metadata: {
      ...(isoOf(run.createdAt) ? { createdAt: isoOf(run.createdAt) } : {}),
      ...(isoOf(run.updatedAt) ? { updatedAt: isoOf(run.updatedAt) } : {}),
    },
  };

  // If the run completed with output, surface it as an artifact
  if (state === 'TASK_STATE_COMPLETED' && run.output) {
    task.artifacts = [
      {
        artifactId: `${run.id}-result`,
        name: 'result',
        parts: answerParts(run.output),
      },
    ];
  }

  return task;
}
