/**
 * The run stream, reduced.
 *
 * Every event a run or a pipeline emits lands here and turns into three
 * things: the assistant text so far (rendered as it arrives), lines for
 * the transcript, and a running cost/token tally. Kept pure and free of
 * ink so both the REPL and the non-interactive path drive the same
 * reducer, and so it can be tested without a terminal.
 *
 * Event shapes come from the backend: run events are
 * llm.started / llm.chunk / llm.response / tool.started / tool.result /
 * step.completed / verify.failed / run.completed / run.failed /
 * run.cancelled; workflow pipelines emit execution.started /
 * node.started / node.output / node.completed / node.skipped /
 * execution.completed / execution.failed.
 *
 * A strategy's child runs (the explorers of Explore, extract, patch, a
 * teammate) are forwarded onto the parent's stream: child.started /
 * child.ended, and their tool calls as tool.started / tool.result carrying
 * `child`, whose `label` names the role and its model ("Explorer 1 ·
 * kimi-k3.1-pro"). Their lines say who made them, and the footer names the
 * team that worked on the answer.
 */

import type { StreamEvent } from '@almyty/client';

export type ActivityRole = 'agent' | 'tool' | 'info' | 'error';

export interface Activity {
  role: ActivityRole;
  text: string;
}

/** What a run cost, as far as the stream has said. */
export interface Usage {
  /** US dollars. The backend's cost fields are dollars, not cents. */
  cost: number;
  tokens: number;
  steps: number;
  /** Which model answered, when the server names one. */
  model?: string;
  /** Why the router picked it, when routing is in play. */
  rationale?: string;
  /** 1-based position of the answering candidate in the routing plan. */
  attempt?: number;
  /** The other roles that worked on the answer, "Explorer 1 (kimi-k3.1-pro)", in the order they started. */
  team?: string[];
}

export interface StreamState {
  /** Assistant text streamed so far. Rendered live, not at the end. */
  partial: string;
  /** Spinner label: what the agent is doing right now. */
  label: string;
  /** Transcript lines produced since the last drain. */
  emit: Activity[];
  usage: Usage;
  /** Terminal output, once a completion event carries one. */
  output?: string;
  done: boolean;
  failed?: string;
  cancelled: boolean;
  /** The hosted machine is starting (or busy); its calls wait for it (said once, until a call goes through). */
  waking?: boolean;
  /** Which wait it is: the machine starting, or another run using the workspace. */
  waitLabel?: string;
}

export const INITIAL_LABEL = 'Thinking';

/** What the CLI says while a hosted workspace wakes up. */
export const WAKING_LABEL = 'Waking the machine…';

/** What the CLI says while another run has the hosted workspace. */
export const BUSY_LABEL = 'Waiting for the workspace (another run is using it)…';

export function initialStreamState(): StreamState {
  return {
    partial: '',
    label: INITIAL_LABEL,
    emit: [],
    usage: { cost: 0, tokens: 0, steps: 0 },
    done: false,
    cancelled: false,
  };
}

/** Anything the server hands back as an "output", as text. */
export function formatOutput(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** "Explorer 1 · kimi-k3.1-pro" as "Explorer 1 (kimi-k3.1-pro)": who a child run is, for a line. */
export function childName(child: unknown): string | undefined {
  if (!child || typeof child !== 'object') return undefined;
  const c = child as Record<string, unknown>;
  const label = str(c.label) ?? str(c.name);
  if (!label) return undefined;
  const at = label.indexOf(' · ');
  return at > 0 ? `${label.slice(0, at)} (${label.slice(at + 3)})` : label;
}

/** The short name of the role a child run ran for ("Explorer 1"), for a tool line. */
function childRole(child: unknown): string | undefined {
  if (!child || typeof child !== 'object') return undefined;
  const c = child as Record<string, unknown>;
  return str(c.label) ?? str(c.name);
}

/** A tool's duration, when the event reported one. */
function duration(ms: unknown): string {
  const n = num(ms);
  if (!n) return '';
  return n >= 1000 ? ` ${(n / 1000).toFixed(1)}s` : ` ${Math.round(n)}ms`;
}

/**
 * Fold one event into the state.
 *
 * Returns a new object every time so a React setState sees a change.
 */
export function reduceStreamEvent(prev: StreamState, event: StreamEvent): StreamState {
  const s: StreamState = { ...prev, emit: [...prev.emit], usage: { ...prev.usage } };
  const d = (event.data ?? {}) as Record<string, unknown>;

  switch (event.type) {
    case 'llm.started':
      s.label = 'Thinking';
      return s;

    case 'llm.chunk': {
      const chunk = str(d.content);
      if (chunk) s.partial += chunk;
      return s;
    }

    case 'llm.response': {
      s.usage.cost += num(d.cost);
      const usage = (d.usage ?? {}) as Record<string, unknown>;
      s.usage.tokens += num(usage.totalTokens) || num(usage.inputTokens) + num(usage.outputTokens);
      const routing = (d.routing ?? {}) as Record<string, unknown>;
      s.usage.model = str(d.model) ?? str(routing.vendorModelId) ?? str(routing.modelId) ?? s.usage.model;
      s.usage.rationale = str(routing.rationale) ?? s.usage.rationale;
      if (typeof routing.attempt === 'number') s.usage.attempt = routing.attempt;

      const content = str(d.content);
      const toolCalls = Array.isArray(d.toolCalls) ? d.toolCalls : [];

      // A provider without token streaming emits no chunks at all, so
      // the response body is the only copy of the answer.
      if (content && !s.partial) s.partial = content;

      // Text that came before a tool call is a preamble, not the
      // answer: flush it so the tool lines read underneath it, and
      // start the next step with an empty buffer.
      if (toolCalls.length) {
        if (s.partial.trim()) s.emit.push({ role: 'agent', text: s.partial.trim() });
        s.partial = '';
        s.label = 'Working';
      }
      return s;
    }

    case 'tool.started': {
      const tool = str(d.tool);
      if (tool) {
        // A child run's call says whose it is: "Explorer 1 · kimi-k3.1-pro: env.shop.shell.exec".
        const who = childRole(d.child);
        s.emit.push({ role: 'tool', text: who ? `${who}: ${tool}` : tool });
        s.label = who ? `${who}: running ${tool}` : `Running ${tool}`;
      }
      return s;
    }

    case 'tool.result': {
      const tool = str(d.tool) ?? 'tool';
      const who = childRole(d.child);
      // The hosted machine is still starting, or another run is using the
      // workspace: the call did not fail, the run sleeps and makes it again.
      // A status, said once, not a red "failed" line per call.
      if (d.waking === true || d.busy === true) {
        const label = d.busy === true ? BUSY_LABEL : WAKING_LABEL;
        if (!s.waking || s.waitLabel !== label) s.emit.push({ role: 'info', text: `${who ? `${who}: ` : ''}${label}` });
        s.waking = true;
        s.waitLabel = label;
        s.label = label;
        return s;
      }
      const ok = d.success !== false;
      if (ok) s.waking = false;
      s.emit.push({
        role: ok ? 'info' : 'error',
        text: `${who ? `${who}: ` : ''}${tool} ${ok ? 'ok' : 'failed'}${duration(d.executionTime)}`,
      });
      s.label = 'Thinking';
      return s;
    }

    case 'child.started': {
      const name = childName(d.child);
      if (name) {
        s.emit.push({ role: 'info', text: `${name} started` });
        s.usage.team = [...(s.usage.team ?? []).filter((n) => n !== name), name];
        s.label = `${name} working`;
      }
      return s;
    }

    case 'child.ended': {
      const name = childName(d.child);
      if (name) {
        const status = str(d.status);
        const error = str(d.error);
        const ok = !error && (!status || status === 'completed');
        s.emit.push({ role: ok ? 'info' : 'error', text: ok ? `${name} done` : `${name} ${status ?? 'failed'}${error ? `: ${error}` : ''}` });
        s.label = 'Thinking';
      }
      return s;
    }

    case 'step.completed': {
      s.usage.steps += 1;
      const status = str(d.status);
      if (status === 'waiting_input') s.label = 'Waiting for your input';
      // Asleep while the hosted machine starts: the calls are made again when it is up.
      else if (status === 'sleeping') {
        s.label = d.reason === 'workspace_busy' ? BUSY_LABEL : d.reason === 'machine' ? WAKING_LABEL : s.waking ? s.waitLabel ?? WAKING_LABEL : 'Sleeping';
      }
      else if (status === 'revising') s.label = 'Revising';
      else s.label = 'Thinking';
      return s;
    }

    case 'verify.failed':
      s.emit.push({ role: 'info', text: 'the check found errors in the draft — revising' });
      s.label = 'Revising';
      return s;

    // ── Workflow pipelines ───────────────────────────────────────
    case 'execution.started':
      s.label = 'Starting';
      return s;

    case 'node.started': {
      const label = str(d.nodeType) ?? 'node';
      const id = str(d.nodeId);
      s.emit.push({ role: 'tool', text: id ? `${label} · ${id}` : label });
      s.label = `Running ${label}`;
      return s;
    }

    case 'node.completed': {
      s.usage.cost += num(d.cost);
      s.usage.tokens += num(d.tokens);
      s.usage.steps += 1;
      const error = str(d.error);
      if (error) s.emit.push({ role: 'error', text: `${str(d.nodeId) ?? 'node'} failed: ${error}` });
      return s;
    }

    case 'node.skipped':
      s.emit.push({ role: 'info', text: `${str(d.nodeId) ?? 'node'} skipped` });
      return s;

    case 'node.output':
      // Intermediate node output is noise in a chat transcript; the
      // pipeline's final output arrives on execution.completed.
      return s;

    case 'execution.completed': {
      // The pipeline's totals are the sum of the node.completed figures
      // already counted above, not more on top of them: adding them
      // reported every workflow answer at twice its tokens and cost. They
      // stand in only where node events were missed.
      s.usage.cost = Math.max(s.usage.cost, num(d.totalCost));
      s.usage.tokens = Math.max(s.usage.tokens, num(d.totalTokens));
      const output = formatOutput(d.output);
      if (output) s.output = output;
      s.done = true;
      return s;
    }

    case 'execution.failed':
      s.failed = str(d.error) ?? str(d.message) ?? 'The pipeline failed';
      s.done = true;
      return s;

    // ── Autonomous runs ──────────────────────────────────────────
    case 'run.completed': {
      const output = formatOutput(d.output);
      if (output) s.output = output;
      s.done = true;
      return s;
    }

    case 'run.failed':
      s.failed = str(d.error) ?? 'The run failed';
      s.done = true;
      return s;

    case 'run.cancelled':
      s.cancelled = true;
      s.done = true;
      return s;

    default:
      return s;
  }
}

/**
 * The assistant text a finished stream should show.
 *
 * The streamed tokens are preferred over the completion event's output:
 * they are what the user already watched arrive, and re-rendering a
 * re-serialised copy of the same answer makes it flicker.
 */
export function finalText(state: StreamState, fallbackOutput?: unknown): string {
  const streamed = state.partial.trim();
  if (streamed) return streamed;
  if (state.output) return state.output;
  return formatOutput(fallbackOutput);
}

/** Take the pending transcript lines, leaving the state without them. */
export function drain(state: StreamState): { activities: Activity[]; state: StreamState } {
  if (!state.emit.length) return { activities: [], state };
  return { activities: state.emit, state: { ...state, emit: [] } };
}

/** Add two tallies, for a session total across turns. */
export function addUsage(a: Usage, b: Usage): Usage {
  return {
    cost: a.cost + b.cost,
    tokens: a.tokens + b.tokens,
    steps: a.steps + b.steps,
    model: b.model ?? a.model,
    rationale: b.rationale ?? a.rationale,
    attempt: b.attempt ?? a.attempt,
    ...(a.team?.length || b.team?.length ? { team: [...new Set([...(a.team ?? []), ...(b.team ?? [])])] } : {}),
  };
}

/** Dollars, at a precision that does not round a real cost to zero. */
export function formatCost(dollars: number): string {
  if (!dollars) return '$0';
  if (dollars < 0.01) return `$${dollars.toFixed(4)}`;
  if (dollars < 1) return `$${dollars.toFixed(3)}`;
  return `$${dollars.toFixed(2)}`;
}

export function formatTokens(tokens: number): string {
  return tokens.toLocaleString('en-US');
}

/**
 * One line of attribution: what answered, what it cost.
 *
 * This is the product's whole argument — many models, routed, with the
 * bill attached — so a chat session says it out loud rather than
 * leaving it in an audit log.
 */
export function formatUsage(usage: Usage): string {
  const parts: string[] = [];
  if (usage.model) {
    parts.push(usage.attempt && usage.attempt > 1 ? `${usage.model} (attempt ${usage.attempt})` : usage.model);
  }
  // The roles that worked with it: "with Explorer 1 (kimi-k3.1-pro), Explorer 2 (glm-5)".
  if (usage.team?.length) parts.push(`with ${usage.team.join(', ')}`);
  if (usage.tokens) parts.push(`${formatTokens(usage.tokens)} tok`);
  if (usage.cost) parts.push(formatCost(usage.cost));
  if (usage.steps) parts.push(`${usage.steps} step${usage.steps === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/**
 * Model attribution off a finished run's steps.
 *
 * Used when the stream did not name the model (a reconnect, or a server
 * that predates `model` on llm.response). Every llm_call step the run
 * records carries the model that answered, and a routed one its
 * `routing` too; the last one that says is the answer's.
 */
export function routingFromSteps(steps: unknown): Pick<Usage, 'model' | 'rationale' | 'attempt'> | null {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i--) {
    const output = (steps[i] as any)?.output;
    const routing = output?.routing && typeof output.routing === 'object' ? output.routing : undefined;
    const model = str(routing?.vendorModelId) ?? str(routing?.modelId) ?? str(output?.model);
    if (model) {
      return {
        model,
        rationale: str(routing?.rationale),
        attempt: typeof routing?.attempt === 'number' ? routing.attempt : undefined,
      };
    }
  }
  return null;
}

/**
 * How many steps a finished run took, as its run page counts them: the
 * entries on the run's step list (each model call, each tool call), which
 * the API serves as `stepCount`. Not `currentStep`, the loop's turn
 * counter that `maxSteps` limits: the filmed run read "10 steps" here and
 * "Steps 21" on its page. The live stream counts turns, so a finished
 * run's own count replaces it.
 */
export function stepsFromRun(run: { stepCount?: unknown; currentStep?: unknown; steps?: unknown }): number {
  if (typeof run.stepCount === 'number' && Number.isFinite(run.stepCount)) return run.stepCount;
  if (Array.isArray(run.steps)) return run.steps.length;
  if (typeof run.currentStep === 'number' && Number.isFinite(run.currentStep)) return run.currentStep;
  return 0;
}