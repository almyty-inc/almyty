/**
 * Shared streaming event types for both the workflow pipeline engine
 * (AgentExecutionEngine) and the autonomous runtime (AgentRuntimeService).
 *
 * Pipeline events (execution.*, node.*) are emitted by the workflow engine.
 * Runtime events (llm.*, tool.*, step.*, run.*) are emitted by the
 * autonomous runtime. Both share the same StreamEvent union so consumers
 * (SSE endpoints, ACP server, A2A, web UI) can subscribe to a single
 * event shape regardless of agent mode.
 */

import type { ChildTag } from './child-runs';

// ── Pipeline events (workflow engine) ──────────────────────────────────

export interface PipelineExecutionStarted {
  type: 'execution.started';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

export interface PipelineNodeStarted {
  type: 'node.started';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

export interface PipelineNodeOutput {
  type: 'node.output';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

export interface PipelineNodeCompleted {
  type: 'node.completed';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

export interface PipelineNodeSkipped {
  type: 'node.skipped';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

export interface PipelineExecutionCompleted {
  type: 'execution.completed';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

export interface PipelineExecutionFailed {
  type: 'execution.failed';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

/** The run stopped to wait for a person in Approvals (a Code step's changes); it carries on once they decide. */
export interface PipelineExecutionWaiting {
  type: 'execution.waiting';
  nodeId?: string;
  nodeType?: string;
  data?: any;
  timestamp: number;
}

/**
 * A piece of the run's answer, as the model writes it. Emitted only when
 * the caller asked for it (ExecuteAgentOptions.streamAnswer) and only by
 * the llm_call whose text the output node returns unchanged; see
 * answer-node.ts. The pieces concatenate to that node's output.
 */
export interface PipelineAnswerChunk {
  type: 'answer.chunk';
  nodeId?: string;
  nodeType?: string;
  data: { content: string };
  timestamp: number;
}

// ── Runtime events (autonomous agent) ──────────────────────────────────

export interface RuntimeLlmStarted {
  type: 'llm.started';
  /**
   * `answer` is set on composing runs only (final-answer.ts): false for a
   * call that offers tools, true for the no-tools call that writes the
   * visitor's answer.
   */
  data?: { step: number; answer?: boolean };
  timestamp: number;
}

export interface RuntimeLlmChunk {
  type: 'llm.chunk';
  data?: { step: number; content?: string };
  timestamp: number;
}

/**
 * The provider's certain verdict on a step: a plain answer (`text`) or a
 * reply that calls tools (`tool`). At most once per step, and only when
 * the stream made it certain; see StreamChunk.stepKind.
 */
export interface RuntimeLlmStepKind {
  type: 'llm.step_kind';
  data?: { step: number; kind: 'text' | 'tool' };
  timestamp: number;
}

export interface RuntimeLlmResponse {
  type: 'llm.response';
  data?: {
    step: number;
    content?: string;
    toolCalls?: Array<{ id: string; name: string }>;
    usage?: { inputTokens: number; outputTokens: number };
    cost?: number;
    /**
     * Composing runs only (final-answer.ts): whether this reply is the
     * visitor's answer. `fallback` says the answer call failed or came
     * back empty and this is the draft standing in.
     */
    answer?: boolean;
    fallback?: 'error' | 'empty' | 'output_limit';
  };
  timestamp: number;
}

export interface RuntimeToolStarted {
  type: 'tool.started';
  data?: {
    step: number;
    toolCallId: string;
    tool: string;
    /** The call's arguments, secrets and personal data masked (tool-event-details.ts). */
    arguments?: unknown;
    /** Set when a child run made the call (child-runs.ts); its toolCallId is prefixed with the child's run id. */
    child?: ChildTag;
  };
  timestamp: number;
}

export interface RuntimeToolResult {
  type: 'tool.result';
  data?: {
    step: number;
    toolCallId: string;
    tool: string;
    success: boolean;
    executionTime?: number;
    /** ok, error, or waiting (a machine starting, an approval). */
    status?: 'ok' | 'error' | 'waiting';
    /** The first 4 KB of the result as text, masked (tool-event-details.ts). */
    result?: string;
    truncated?: boolean;
    resultBytes?: number;
    error?: string;
    child?: ChildTag;
  };
  timestamp: number;
}

export interface RuntimeStepCompleted {
  type: 'step.completed';
  data?: any;
  timestamp: number;
}

export interface RuntimeRunCompleted {
  type: 'run.completed';
  data?: any;
  timestamp: number;
}

export interface RuntimeRunFailed {
  type: 'run.failed';
  data?: any;
  timestamp: number;
}

export interface RuntimeRunCancelled {
  type: 'run.cancelled';
  data?: any;
  timestamp: number;
}

// ── Union ──────────────────────────────────────────────────────────────

/** Pipeline event types (emitted by workflow engine). */
export type PipelineStreamEvent =
  | PipelineExecutionStarted
  | PipelineNodeStarted
  | PipelineNodeOutput
  | PipelineNodeCompleted
  | PipelineNodeSkipped
  | PipelineExecutionCompleted
  | PipelineExecutionFailed
  | PipelineExecutionWaiting
  | PipelineAnswerChunk;

/** Runtime event types (emitted by autonomous runtime). */
export type RuntimeStreamEvent =
  | RuntimeLlmStarted
  | RuntimeLlmChunk
  | RuntimeLlmStepKind
  | RuntimeLlmResponse
  | RuntimeToolStarted
  | RuntimeToolResult
  | RuntimeStepCompleted
  | RuntimeRunCompleted
  | RuntimeRunFailed
  | RuntimeRunCancelled;

/**
 * Unified StreamEvent — the full union of all event shapes.
 * Drop-in replacement for the original StreamEvent interface
 * exported from agent-execution.engine.ts.
 */
export type StreamEvent = PipelineStreamEvent | RuntimeStreamEvent;

/** All possible event type string literals. */
export type StreamEventType = StreamEvent['type'];
