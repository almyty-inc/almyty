/**
 * Event mapper: converts almyty StreamEvent / run events into ACP
 * SessionUpdate notifications.
 *
 * ACP SessionUpdate variants used here: agent_message_chunk,
 * agent_thought_chunk, user_message_chunk (history replay), tool_call,
 * tool_call_update and plan. The payloads below are the spec's shapes
 * (schema/v1/schema.json of @agentclientprotocol/sdk) except for one
 * thing: the variant is named by `type` here and renamed to
 * `sessionUpdate` when it is sent (agent.ts sendSessionUpdate), and a
 * chunk's `text` is wrapped into its `content` block there too.
 */

import type { StreamEvent, PipelineNode } from './proxy.js';

// ── ACP SessionUpdate types ──────────────────────────────────────

export interface SessionUpdate {
  sessionId: string;
  update: SessionUpdatePayload;
}

export type SessionUpdatePayload =
  | AgentMessageChunk
  | AgentThoughtChunk
  | UserMessageChunk
  | ToolCall
  | ToolCallUpdate
  | Plan;

export interface AgentMessageChunk {
  type: 'agent_message_chunk';
  /** Incremental text content. */
  text: string;
}

export interface AgentThoughtChunk {
  type: 'agent_thought_chunk';
  text: string;
}

/** A user message, sent only when a loaded session replays its history. */
export interface UserMessageChunk {
  type: 'user_message_chunk';
  text: string;
}

/** ACP ToolCallStatus. */
export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/** ACP ToolKind. */
export type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';

/** ACP ToolCallContent: content, a diff, or a terminal the client owns. */
export type ToolCallContent =
  | { type: 'content'; content: { type: 'text'; text: string } }
  | { type: 'diff'; path: string; oldText?: string | null; newText: string }
  | { type: 'terminal'; terminalId: string };

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export interface ToolCall {
  type: 'tool_call';
  /** Unique ID for this tool invocation (for pairing with updates). */
  toolCallId: string;
  /** What the call does, in words (never a raw tool id when a better one is known). */
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  /** The call's arguments, as an object. */
  rawInput?: Record<string, unknown>;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
}

export interface ToolCallUpdate {
  type: 'tool_call_update';
  /** Matches the toolCallId from the original ToolCall. */
  toolCallId: string;
  status?: ToolCallStatus;
  title?: string;
  kind?: ToolKind;
  rawInput?: Record<string, unknown>;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
}

/** ACP PlanEntry. */
export interface PlanEntry {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}

export interface Plan {
  type: 'plan';
  entries: PlanEntry[];
}

// ── Tool calls: titles, kinds, content ───────────────────────────

/** The longest tool output put in one tool call's content. */
export const MAX_TOOL_CONTENT_CHARS = 20_000;

/** The editor tools a session registers with its runs (client-tools.ts). */
export const EDITOR_READ_FILE = 'editor_read_file';
export const EDITOR_WRITE_FILE = 'editor_write_file';
export const EDITOR_RUN_COMMAND = 'editor_run_command';

/** Whether a tool name is one of the editor tools. */
export function isEditorToolName(name: string): boolean {
  return name === EDITOR_READ_FILE || name === EDITOR_WRITE_FILE || name === EDITOR_RUN_COMMAND;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** "shell_exec" -> "Shell exec". */
function humanize(name: string): string {
  const words = name.replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
}

/**
 * A tool call's title, in words. The run names tools by their ids
 * (`env_northwind-shop_shell_exec`, `call_agent_Researcher`); an editor
 * shows the title as the call's whole description, so it gets what the
 * call does: the run's own display name when the event carries one, the
 * file or command for an editor tool, else the id made readable.
 */
export function toolTitle(name: string, params?: Record<string, unknown>, displayName?: unknown): string {
  if (typeof displayName === 'string' && displayName.trim()) return displayName.trim();
  const p = params ?? {};
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  switch (name) {
    case EDITOR_READ_FILE:
      return `Read ${str(p.path) ?? 'a file'}`;
    case EDITOR_WRITE_FILE:
      return `Edit ${str(p.path) ?? 'a file'}`;
    case EDITOR_RUN_COMMAND: {
      const cmd = str(p.command);
      return cmd ? `Run \`${clip(cmd, 80)}\`` : 'Run a command';
    }
    case 'ask_user':
      return 'Ask you';
    case 'request_approval':
      return 'Ask for approval';
    case 'wait':
      return 'Wait';
    case 'store_memory':
      return 'Remember';
    case 'recall_memory':
      return 'Recall from memory';
    case 'search_tools':
      return 'Search tools';
    case 'get_tool':
      return 'Look up a tool';
    case 'call_tool': {
      const inner = str(p.name) ?? str(p.tool);
      return inner ? toolTitle(inner) : 'Call a tool';
    }
    case 'run_code':
      return 'Run code';
  }
  if (!name) return 'Tool call';
  const agent = /^call_agent_(.+)$/.exec(name);
  if (agent) return `Ask agent ${agent[1].replace(/_/g, ' ')}`;
  // A hosted environment's own tool: env_<environment>_<tool>.
  const env = /^env[_.]([a-z0-9]+(?:-[a-z0-9]+)*)[_.](.+)$/i.exec(name);
  if (env) return `${humanize(env[2])} on ${env[1]}`;
  return humanize(name);
}

/** How an editor should show a call: what kind of thing it does. */
export function toolKind(name: string, nodeType?: string): ToolKind {
  if (nodeType === 'llm_call' || nodeType === 'sub_agent') return 'think';
  if (nodeType && nodeType !== 'tool_call') return 'other';
  switch (name) {
    case EDITOR_READ_FILE:
      return 'read';
    case EDITOR_WRITE_FILE:
      return 'edit';
    case EDITOR_RUN_COMMAND:
      return 'execute';
    case 'search_tools':
      return 'search';
  }
  if (!name) return 'other';
  if (name.startsWith('call_agent_')) return 'think';
  const words = new Set(name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const has = (...w: string[]) => w.some((x) => words.has(x));
  if (has('shell', 'exec', 'execute', 'run', 'command', 'bash', 'terminal', 'invoke')) return 'execute';
  if (has('delete', 'remove', 'destroy')) return 'delete';
  if (has('move', 'rename')) return 'move';
  if (has('search', 'find', 'query', 'lookup')) return 'search';
  if (has('fetch', 'http', 'request', 'browse', 'web', 'download', 'scrape')) return 'fetch';
  if (has('read', 'get', 'list', 'show', 'view', 'cat')) return 'read';
  if (has('write', 'create', 'update', 'edit', 'set', 'patch', 'put', 'add', 'insert', 'save')) return 'edit';
  return 'other';
}

/** A value as text content for a tool call, clipped. */
export function textContent(value: unknown): ToolCallContent[] | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (!text) return undefined;
  return [{ type: 'content', content: { type: 'text', text: clip(text, MAX_TOOL_CONTENT_CHARS) } }];
}

/** A call's arguments as an object (ACP rawInput), whatever shape the event sent them in. */
export function rawInputOf(data: Record<string, any>): Record<string, unknown> | undefined {
  for (const key of ['params', 'parameters', 'arguments', 'input']) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        /* not JSON */
      }
      return { value };
    }
    return { value };
  }
  return undefined;
}

// ── Mapping functions ────────────────────────────────────────────

/**
 * Convert a single almyty StreamEvent into zero or more ACP SessionUpdate
 * payloads. Most events map 1:1, but some (like node.output of an LLM
 * node) produce both a tool_call_update and an agent_message_chunk. An
 * autonomous run's events carry their fields under `data` (runEventData).
 */
export function mapStreamEvent(event: StreamEvent): SessionUpdatePayload[] {
  const updates: SessionUpdatePayload[] = [];
  const data = runEventData(event);

  switch (event.event) {
    // ── Node lifecycle events (workflow agents) ──────────────────

    case 'node.started': {
      const nodeId = String(data.nodeId ?? data.id ?? '');
      const nodeType = String(data.nodeType ?? data.type ?? '');
      const label = String(data.label ?? data.name ?? '') || humanize(nodeType) || 'Step';
      const rawInput = rawInputOf(data);
      updates.push({
        type: 'tool_call',
        toolCallId: nodeId,
        title: label,
        kind: toolKind(String(data.toolName ?? ''), nodeType),
        status: 'pending',
        ...(rawInput ? { rawInput } : {}),
      });
      updates.push({ type: 'tool_call_update', toolCallId: nodeId, status: 'in_progress' });
      break;
    }

    case 'node.output': {
      const nodeId = String(data.nodeId ?? data.id ?? '');
      const output = data.output ?? data.result;
      const outputStr = typeof output === 'string' ? output : JSON.stringify(output);

      // If this is an LLM node, surface as agent message chunk
      if ((data.nodeType === 'llm_call' || data.type === 'llm_call') && outputStr) {
        updates.push({ type: 'agent_message_chunk', text: outputStr });
      }

      const content = textContent(output);
      updates.push({ type: 'tool_call_update', toolCallId: nodeId, status: 'completed', ...(content ? { content } : {}) });
      break;
    }

    case 'node.completed': {
      const nodeId = String(data.nodeId ?? data.id ?? '');
      const content = textContent(data.output ?? data.result);
      updates.push({ type: 'tool_call_update', toolCallId: nodeId, status: 'completed', ...(content ? { content } : {}) });
      break;
    }

    case 'node.error': {
      const nodeId = String(data.nodeId ?? data.id ?? '');
      updates.push({
        type: 'tool_call_update',
        toolCallId: nodeId,
        status: 'failed',
        content: textContent(String(data.error ?? data.message ?? 'Unknown error')),
      });
      break;
    }

    // ── Text streaming events ────────────────────────────────────

    case 'text':
    case 'message':
    case 'chunk':
    case 'token': {
      const text = String(data.text ?? data.content ?? data.chunk ?? data.token ?? '');
      if (text) updates.push({ type: 'agent_message_chunk', text });
      break;
    }

    case 'thought':
    case 'thinking': {
      const text = String(data.text ?? data.content ?? '');
      if (text) updates.push({ type: 'agent_thought_chunk', text });
      break;
    }

    // ── Tool call events (autonomous agents) ─────────────────────

    case 'tool_call':
    case 'tool.started': {
      const toolCallId = String(data.toolCallId ?? data.id ?? data.callId ?? '');
      const toolName = String(data.toolName ?? data.name ?? data.tool ?? '');
      const rawInput = rawInputOf(data);
      // A call starts pending and moves forward. An editor tool stays
      // pending: the editor runs it (client-tools.ts), after the user allows it.
      updates.push({
        type: 'tool_call',
        toolCallId,
        title: toolTitle(toolName, rawInput, data.displayName ?? data.toolDisplayName ?? data.title),
        kind: toolKind(toolName),
        status: 'pending',
        ...(rawInput ? { rawInput } : {}),
      });
      if (!isEditorToolName(toolName)) updates.push({ type: 'tool_call_update', toolCallId, status: 'in_progress' });
      break;
    }

    case 'tool_result':
    case 'tool.completed': {
      const toolCallId = String(data.toolCallId ?? data.id ?? data.callId ?? '');
      const content = textContent(data.content ?? data.result ?? data.output);
      updates.push({ type: 'tool_call_update', toolCallId, status: 'completed', ...(content ? { content } : {}) });
      break;
    }

    // An autonomous run's tool call ended: `success` says how, and a
    // failure carries its `error`.
    case 'tool.result': {
      const toolCallId = String(data.toolCallId ?? data.id ?? data.callId ?? '');
      // Not run yet: it waits on a machine starting or on an approval.
      if (data.status === 'waiting') {
        updates.push({ type: 'tool_call_update', toolCallId, status: 'pending' });
        break;
      }
      const failed = data.success === false || data.status === 'error' || !!data.error;
      if (failed) {
        updates.push({
          type: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: textContent(String(data.error ?? 'Tool execution failed')),
        });
      } else {
        const content = textContent(data.content ?? data.result ?? data.output ?? data.preview);
        updates.push({ type: 'tool_call_update', toolCallId, status: 'completed', ...(content ? { content } : {}) });
      }
      break;
    }

    case 'tool.error': {
      const toolCallId = String(data.toolCallId ?? data.id ?? data.callId ?? '');
      updates.push({
        type: 'tool_call_update',
        toolCallId,
        status: 'failed',
        content: textContent(String(data.error ?? data.message ?? 'Tool execution failed')),
      });
      break;
    }

    // ── Execution lifecycle ──────────────────────────────────────

    case 'execution.started':
    case 'execution.completed':
    case 'execution.error':
    case 'run.completed':
    case 'run.error':
    case 'run.failed':
    case 'done':
      // Terminal events — the caller handles these to finalize the
      // PromptResponse. Errors are said to the user as message chunks.
      if (data.error) {
        updates.push({ type: 'agent_message_chunk', text: `Error: ${errorText(data.error)}` });
      }
      if (data.output && event.event === 'execution.completed') {
        const text = typeof data.output === 'string' ? data.output : JSON.stringify(data.output);
        updates.push({ type: 'agent_message_chunk', text });
      }
      break;

    default:
      // Unknown event types are silently ignored.
      break;
  }

  return updates;
}

/** An error, whatever shape it came in, as one sentence. */
export function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const e = error as Record<string, unknown>;
    if (typeof e.message === 'string') return e.message;
  }
  return JSON.stringify(error);
}

/**
 * An event's own fields. The run stream of an autonomous run sends each
 * runtime event whole, `{ type, data, timestamp, pos }`, so what the event
 * says is under `data`; an event without that envelope (a workflow's
 * stream) is read as it is.
 */
export function runEventData(event: StreamEvent): Record<string, any> {
  const raw = (event.data ?? {}) as Record<string, any>;
  const enveloped = raw.type === event.event && raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data);
  return enveloped ? raw.data : raw;
}

/** A run's output as text: a string, or the `text` of an output object. */
export function runOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output || undefined;
  if (output && typeof output === 'object' && typeof (output as any).text === 'string') return (output as any).text || undefined;
  return undefined;
}

/**
 * An autonomous run's model output as it is written, sorted into the
 * answer (`agent_message_chunk`) and the working (`agent_thought_chunk`).
 *
 * Every step of an autonomous run streams its model output as `llm.chunk`,
 * the steps that go on to call tools as much as the one that answers. The
 * run says which is which: `llm.started` with `answer: true` is a call that
 * writes the answer, `answer: false` one that works; a step announced
 * neither way is held until the provider says what it is (`llm.step_kind`:
 * `text` or `tool`), and a step whose provider never says goes out whole
 * when its `llm.response` lands with no tool calls. The same rules the
 * hosted chat applies to what a visitor sees (answer-stream.filter.ts on
 * the server), except that here the working is shown too, as thought.
 *
 * `map` answers null for any event that is not model output, which the
 * caller hands to mapStreamEvent; `answer()` is the answer text sent so far.
 */
export function autonomousTextStream(): {
  map(event: StreamEvent): SessionUpdatePayload[] | null;
  answer(): string;
} {
  type Step = { kind: 'text' | 'tool' | null; held: string[]; sent: string };
  const steps = new Map<number, Step>();
  let answer = '';
  const stateOf = (step: number): Step => {
    let state = steps.get(step);
    if (!state) {
      state = { kind: null, held: [], sent: '' };
      steps.set(step, state);
    }
    return state;
  };
  const say = (state: Step | null, text: string): SessionUpdatePayload => {
    if (state) state.sent += text;
    answer += text;
    return { type: 'agent_message_chunk', text };
  };
  const think = (text: string): SessionUpdatePayload => ({ type: 'agent_thought_chunk', text });

  return {
    answer: () => answer,
    map(event) {
      const data = runEventData(event);
      const step = typeof data.step === 'number' ? data.step : null;
      switch (event.event) {
        case 'llm.started': {
          if (step === null) return [];
          steps.delete(step);
          if (data.answer === true) steps.set(step, { kind: 'text', held: [], sent: '' });
          else if (data.answer === false) steps.set(step, { kind: 'tool', held: [], sent: '' });
          return [];
        }
        case 'llm.chunk': {
          const content = data.content;
          if (step === null || typeof content !== 'string' || !content) return [];
          const state = stateOf(step);
          if (state.kind === 'text') return [say(state, content)];
          if (state.kind === 'tool') return [think(content)];
          state.held.push(content);
          return [];
        }
        case 'llm.step_kind': {
          if (step === null) return [];
          const state = stateOf(step);
          if (state.kind) return [];
          const held = state.held.join('');
          state.held = [];
          if (data.kind === 'tool') {
            state.kind = 'tool';
            return held ? [think(held)] : [];
          }
          if (data.kind === 'text') {
            state.kind = 'text';
            return held ? [say(state, held)] : [];
          }
          return [];
        }
        case 'llm.response': {
          const state = step === null ? undefined : steps.get(step);
          if (step !== null) steps.delete(step);
          const calledTools = Array.isArray(data.toolCalls) && data.toolCalls.length > 0;
          const held = state?.held.join('') ?? '';
          // Working, unless the run says this draft now stands as the answer.
          if (calledTools || (state?.kind === 'tool' && data.answer !== true)) return held ? [think(held)] : [];
          const content = data.content;
          if (typeof content !== 'string' || !content) return [];
          const sent = state?.sent ?? '';
          // What streamed is the start of the answer: the rest, if any.
          if (content.startsWith(sent)) {
            const rest = content.slice(sent.length);
            return rest ? [say(null, rest)] : [];
          }
          // The stream and the response disagree. What was sent cannot be
          // taken back here; the turn's final text (the run's output) is
          // what the prompt answers with.
          return [];
        }
        default:
          return null;
      }
    },
  };
}

/**
 * Build an ACP Plan from almyty pipeline nodes. Maps node types to
 * priorities and starts every entry as pending.
 */
export function buildPlanFromPipeline(nodes: PipelineNode[]): Plan {
  return { type: 'plan', entries: planSteps(nodes).map((s) => s.entry) };
}

/** The pipeline nodes a plan lists (not input/output), each with its entry. */
function planSteps(nodes: PipelineNode[]): Array<{ id: string; entry: PlanEntry }> {
  return nodes
    .filter((n) => n.type !== 'input' && n.type !== 'output')
    .map((node) => ({
      id: node.id,
      entry: {
        content: node.label || humanize(node.type) || node.id,
        priority: inferPriority(node.type),
        status: 'pending' as const,
      },
    }));
}

/**
 * A workflow's plan as its run goes: a node that starts is in progress, one
 * that finishes (or fails: the plan has no failed state, and the tool call
 * says it failed) is completed. `update` answers the whole plan again when
 * an event moved an entry, as ACP wants every plan update complete, else null.
 */
export class PlanTracker {
  private readonly steps: Array<{ id: string; entry: PlanEntry }>;

  constructor(nodes: PipelineNode[]) {
    this.steps = planSteps(nodes);
  }

  get empty(): boolean {
    return this.steps.length === 0;
  }

  plan(): Plan {
    return { type: 'plan', entries: this.steps.map((s) => ({ ...s.entry })) };
  }

  update(event: StreamEvent): Plan | null {
    const data = runEventData(event);
    const nodeId = String(data.nodeId ?? data.id ?? '');
    const step = nodeId ? this.steps.find((s) => s.id === nodeId) : undefined;
    if (!step) return null;
    let next: PlanEntry['status'] | null = null;
    if (event.event === 'node.started') next = 'in_progress';
    else if (event.event === 'node.completed' || event.event === 'node.output' || event.event === 'node.error') next = 'completed';
    if (!next || step.entry.status === next || step.entry.status === 'completed') return null;
    step.entry.status = next;
    return this.plan();
  }
}

/**
 * Map node type to plan entry priority.
 */
function inferPriority(nodeType: string): PlanEntry['priority'] {
  switch (nodeType) {
    case 'llm_call':
    case 'tool_call':
    case 'sub_agent':
      return 'high';
    case 'condition':
    case 'loop':
    case 'parallel':
      return 'medium';
    default:
      return 'low';
  }
}

/**
 * Check if a StreamEvent indicates the execution has finished.
 */
export function isTerminalEvent(event: StreamEvent): boolean {
  return [
    'execution.completed',
    'execution.error',
    'run.completed',
    'run.error',
    'run.failed',
    'run.cancelled',
    'done',
  ].includes(event.event);
}

/**
 * Extract final output text from a terminal StreamEvent.
 */
export function extractFinalOutput(event: StreamEvent): string | undefined {
  const data = runEventData(event);
  if (data.output) {
    return runOutputText(data.output) ?? (typeof data.output === 'string' ? data.output : JSON.stringify(data.output));
  }
  if (data.result) {
    return typeof data.result === 'string' ? data.result : JSON.stringify(data.result);
  }
  if (data.error) {
    return `Error: ${errorText(data.error)}`;
  }
  return undefined;
}

// ── Tool call status: only forward ───────────────────────────────

const STATUS_RANK: Record<ToolCallStatus, number> = { pending: 0, in_progress: 1, completed: 2, failed: 2 };

/**
 * Keeps every tool call's status moving forward: pending, in_progress,
 * then completed or failed. Several sources speak about one call (the
 * run's events, the editor tool runner, a permission prompt), and an
 * editor shows the last status it got, so an update that would move a
 * call back (a `tool.result` saying it waits, after it ran) loses its
 * status; one left with nothing else to say is dropped. A `tool_call`
 * starts a call afresh (a workflow loop runs the same node again).
 */
export class ToolCallStatusGuard {
  private readonly status = new Map<string, ToolCallStatus>();

  /** Forget every call (a new prompt turn). */
  reset(): void {
    this.status.clear();
  }

  /** The update to send, with a backward status taken out, or null when nothing is left of it. */
  filter(update: SessionUpdatePayload): SessionUpdatePayload | null {
    if (update.type === 'tool_call') {
      this.status.set(update.toolCallId, update.status);
      return update;
    }
    if (update.type !== 'tool_call_update' || !update.status) return update;
    const current = this.status.get(update.toolCallId);
    if (current === undefined || STATUS_RANK[update.status] > STATUS_RANK[current]) {
      this.status.set(update.toolCallId, update.status);
      return update;
    }
    if (update.status === current && STATUS_RANK[current] < 2) return update;
    const { status: _backward, ...rest } = update;
    const said = Object.entries(rest).some(([k, v]) => k !== 'type' && k !== 'toolCallId' && v !== undefined);
    return said ? rest : null;
  }
}

// ── Autonomous strategies as a plan ──────────────────────────────

/** The phases a plan lists, per autonomous strategy (agent `models.strategy`). */
const STRATEGY_PHASES: Record<string, string[]> = {
  explore_extract_patch: ['Explore the code', 'Write the brief', 'Make the change', 'Check the change'],
  cascade: ['Draft with the fast model', 'Check the draft'],
};
/** The phase a cascade adds when its check sends the draft to the main model. */
const CASCADE_REDO = 'Redo with the main model';

/**
 * An autonomous run's plan, from its strategy's phases: Explore, extract,
 * patch lists exploring, the brief, the change and its check; Cascade the
 * draft and its check, and the redo when the check escalates. Moved by
 * the run's own events (`explore.started`, `explore.completed`, an answer
 * written (`llm.response` with no tool calls), `step.completed` with
 * `revising`, `cascade.escalated`, `run.completed`). Other strategies
 * (Single included) have no phases to show: `forStrategy` answers null.
 */
export class StrategyPlanTracker {
  private readonly entries: PlanEntry[];

  private constructor(private readonly strategy: string) {
    this.entries = STRATEGY_PHASES[strategy].map((content) => ({ content, priority: 'high', status: 'pending' }));
  }

  static forStrategy(strategy: unknown): StrategyPlanTracker | null {
    return typeof strategy === 'string' && STRATEGY_PHASES[strategy] ? new StrategyPlanTracker(strategy) : null;
  }

  plan(): Plan {
    return { type: 'plan', entries: this.entries.map((e) => ({ ...e })) };
  }

  /** The whole plan again when the event moved it, else null. */
  update(event: StreamEvent): Plan | null {
    const before = JSON.stringify(this.entries);
    const data = runEventData(event);
    const set = (i: number, status: PlanEntry['status']) => {
      if (this.entries[i]) this.entries[i].status = status;
    };
    const answered = event.event === 'llm.response' && !(Array.isArray(data.toolCalls) && data.toolCalls.length > 0);
    if (event.event === 'run.completed') {
      for (const e of this.entries) e.status = 'completed';
    } else if (this.strategy === 'explore_extract_patch') {
      const [, , patch] = this.entries;
      if (event.event === 'explore.started') set(0, 'in_progress');
      else if (event.event === 'explore.completed') {
        set(0, 'completed');
        set(1, 'completed');
        set(2, 'in_progress');
      } else if (answered && patch.status === 'in_progress') {
        set(2, 'completed');
        set(3, 'in_progress');
      } else if (event.event === 'step.completed' && data.status === 'revising') {
        set(2, 'in_progress');
        set(3, 'pending');
      }
    } else if (this.strategy === 'cascade') {
      const redo = this.entries[2];
      if (event.event === 'llm.started' && this.entries[0].status === 'pending') set(0, 'in_progress');
      else if (event.event === 'cascade.escalated') {
        set(0, 'completed');
        set(1, 'completed');
        if (!redo) this.entries.push({ content: CASCADE_REDO, priority: 'high', status: 'in_progress' });
        else redo.status = 'in_progress';
      } else if (answered && redo?.status === 'in_progress') {
        set(2, 'completed');
      } else if (answered && this.entries[1].status === 'pending') {
        set(0, 'completed');
        set(1, 'in_progress');
      }
    }
    return JSON.stringify(this.entries) === before ? null : this.plan();
  }
}
