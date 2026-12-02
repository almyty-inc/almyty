/**
 * AlmytyAcpAgent: handles all ACP JSON-RPC methods.
 *
 * Bridges the ACP protocol to the almyty backend REST API. Manages
 * session lifecycle, dispatches prompts to the correct execution engine,
 * and streams SessionUpdate notifications back to the client.
 */

import { isPermanentStatus, type AlmytyProxy, type AgentInfo, type AgentRun } from './proxy.js';
import { SessionManager, type Session } from './session.js';
import {
  mapStreamEvent,
  autonomousTextStream,
  runEventData,
  runOutputText,
  buildPlanFromPipeline,
  isTerminalEvent,
  extractFinalOutput,
  type SessionUpdate,
  type SessionUpdatePayload,
} from './events.js';
import { VERSION } from './version.js';

// ── ACP JSON-RPC types ───────────────────────────────────────────

/** JSON-RPC 2.0 request. */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

/** JSON-RPC 2.0 response. */
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** JSON-RPC 2.0 notification (no id). */
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification;

/** Callback for sending messages to the ACP client. */
export type SendFn = (msg: JsonRpcMessage) => void;

/** ACP ContentBlock from the prompt request. */
interface ContentBlock {
  type: 'text' | 'image' | 'audio' | 'resource_link' | 'resource';
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
}

/** ACP PromptResponse. */
interface PromptResponse {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
  content?: ContentBlock[];
}

/** ACP initialize result. */
interface InitializeResult {
  protocolVersion: number;
  agentCapabilities: {
    tools?: boolean;
    streaming?: boolean;
    sessions?: boolean;
    sessionList?: boolean;
    plan?: boolean;
    modes?: boolean;
  };
  authMethods: AuthMethod[];
  agentInfo: {
    name: string;
    title?: string;
    version: string;
  };
}

/**
 * An ACP auth method. `terminal` is the one the ACP Registry requires: the
 * client reruns this program with `args` in a terminal. `env_var` is not in
 * the stable schema; clients read a method of a type they do not know as
 * `agent`, which is why it carries a `name` and `authenticate` takes its id.
 */
export interface AuthMethod {
  id: string;
  name: string;
  description?: string;
  type: 'agent' | 'env_var' | 'terminal';
  args?: string[];
  envVars?: string[];
  _meta?: Record<string, unknown>;
}

/** An ACP session config option of type `select`. */
interface SelectConfigOption {
  id: string;
  name: string;
  description?: string;
  type: 'select';
  currentValue: string;
  options: Array<{ value: string; name: string; description?: string }>;
}

// ── Standard JSON-RPC error codes ────────────────────────────────

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
/** ACP `auth_required`: the request needs a login the server does not have. */
export const AUTH_REQUIRED = -32000;

/** The argument that makes `almyty-acp` run the browser login instead of serving. */
export const LOGIN_FLAG = '--login';

/** The session config option that picks the almyty agent. */
export const AGENT_CONFIG_ID = 'agent';

/**
 * How to rerun this program for its login, for clients that still read
 * terminal auth from `_meta` rather than from the method's `type`.
 */
function legacyTerminalAuth(): Record<string, unknown> | undefined {
  const script = process.argv[1];
  if (!script) return undefined;
  return {
    'terminal-auth': {
      command: process.execPath,
      args: [script, LOGIN_FLAG],
      label: 'almyty login',
    },
  };
}

/** The auth methods `initialize` offers. Listing them needs no credentials. */
export function authMethods(): AuthMethod[] {
  const meta = legacyTerminalAuth();
  return [
    {
      id: 'almyty_login',
      name: 'Log in to almyty',
      description: 'Opens almyty in your browser and saves the login for every almyty CLI.',
      type: 'terminal',
      args: [LOGIN_FLAG],
      ...(meta ? { _meta: meta } : {}),
    },
    {
      id: 'almyty_token',
      name: 'almyty API key',
      description: 'Uses the API key in the ALMYTY_TOKEN environment variable.',
      type: 'env_var',
      envVars: ['ALMYTY_TOKEN'],
    },
  ];
}

/** Builds a backend client from the credentials on hand, or null when there are none. */
export type Connect = () => AlmytyProxy | null;

export interface AlmytyAcpAgentOptions {
  connect: Connect;
  /** Agent name, slug, `org/slug` or id from the command line. Omitted: the default agent. */
  agentRef?: string;
  send: SendFn;
}

const slugify = (s: string) => s.toLowerCase().replace(/\s+/g, '-');

/**
 * The agent a session starts on: the one named on the command line, else
 * the organization's most recently edited active agent (the list comes
 * newest first), else its most recently edited one.
 */
export function pickAgent(agents: AgentInfo[], ref?: string): AgentInfo {
  if (ref) {
    const agentRef = ref.includes('/') ? ref.split('/').slice(1).join('/') : ref;
    const needle = slugify(agentRef);
    const match = agents.find((a) => {
      const aSlug = a.slug || slugify(a.name);
      return a.id === agentRef || aSlug === needle || a.name === agentRef || slugify(a.name) === needle;
    });
    if (match) return match;
    const available = agents.map((a) => a.slug || slugify(a.name)).join(', ');
    throw new JsonRpcError(INVALID_PARAMS, `Agent "${ref}" not found. Available: ${available || '(none)'}`);
  }
  const chosen = agents.find((a) => a.status === 'active') ?? agents[0];
  if (!chosen) {
    throw new JsonRpcError(
      INVALID_REQUEST,
      'Your almyty organization has no agents yet. Create one at https://app.almyty.com, then start a new session.',
    );
  }
  return chosen;
}

// ── Agent implementation ─────────────────────────────────────────

export class AlmytyAcpAgent {
  private readonly sessions: SessionManager;
  private readonly connect: Connect;
  private readonly agentRef?: string;
  private send: SendFn;
  private proxy: AlmytyProxy | null = null;
  /** The organization's agents, fetched once per login. */
  private agentList: Promise<AgentInfo[]> | null = null;
  /** Full agent records (pipeline included), by id. */
  private readonly agentDetails = new Map<string, AgentInfo>();

  constructor({ connect, agentRef, send }: AlmytyAcpAgentOptions) {
    this.sessions = new SessionManager();
    this.connect = connect;
    this.agentRef = agentRef;
    this.send = send;
  }

  /**
   * Update the send function (used if transport is re-initialized).
   */
  setSend(send: SendFn): void {
    this.send = send;
  }

  /**
   * Handle an incoming JSON-RPC message from the ACP client.
   */
  async handleMessage(msg: JsonRpcRequest): Promise<void> {
    const { id, method, params } = msg;

    // Notifications have no id — they don't expect a response
    const isNotification = id === undefined || id === null;

    try {
      let result: unknown;

      switch (method) {
        case 'initialize':
          result = this.handleInitialize();
          break;

        case 'authenticate':
          result = await this.handleAuthenticate(params ?? {});
          break;

        case 'session/new':
          result = await this.handleSessionNew(params ?? {});
          break;

        case 'session/list':
          result = await this.handleSessionList();
          break;

        case 'session/load':
          result = await this.handleSessionLoad(params ?? {});
          break;

        case 'session/prompt':
          result = await this.handleSessionPrompt(params ?? {});
          break;

        case 'session/cancel':
          this.handleSessionCancel(params ?? {});
          if (isNotification) return; // No response for notifications
          result = {};
          break;

        case 'session/set_mode':
          result = this.handleSessionSetMode(params ?? {});
          break;

        case 'session/set_config_option':
          result = await this.handleSetConfigOption(params ?? {});
          break;

        case 'session/close':
          result = this.handleSessionClose(params ?? {});
          break;

        case 'logout':
          this.forgetLogin();
          result = {};
          break;

        // Document sync notifications — acknowledge silently
        case 'document/didOpen':
        case 'document/didChange':
        case 'document/didClose':
        case 'document/didSave':
        case 'document/didFocus':
          return; // Notifications, no response

        default:
          if (isNotification) return;
          this.sendError(id!, METHOD_NOT_FOUND, `Unknown method: ${method}`);
          return;
      }

      if (!isNotification) {
        this.sendResult(id!, result);
      }
    } catch (err) {
      if (!isNotification) {
        if (err instanceof JsonRpcError) {
          this.sendError(id!, err.code, err.message, err.data);
        } else {
          const message = err instanceof Error ? err.message : String(err);
          this.sendError(id!, INTERNAL_ERROR, message);
        }
      } else {
        process.stderr.write(`[acp] Error handling notification ${method}: ${err}\n`);
      }
    }
  }

  // ── Backend access ─────────────────────────────────────────────

  /**
   * The backend client, built from the credentials on hand. Read afresh
   * until there are some, so a login made while the server runs (terminal
   * auth) is picked up without a restart.
   */
  private backend(): AlmytyProxy {
    if (!this.proxy) this.proxy = this.connect();
    if (!this.proxy) throw authRequired();
    return this.proxy;
  }

  /** Drop the client and everything fetched with it, so the next call reads credentials again. */
  private forgetLogin(): void {
    this.proxy = null;
    this.agentList = null;
    this.agentDetails.clear();
  }

  /** Run a backend call; a rejected login comes back as `auth_required`. */
  private async call<T>(fn: (proxy: AlmytyProxy) => Promise<T>): Promise<T> {
    const proxy = this.backend();
    try {
      return await fn(proxy);
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 401) {
        this.forgetLogin();
        throw authRequired();
      }
      throw err;
    }
  }

  private listAgents(): Promise<AgentInfo[]> {
    if (!this.agentList) {
      this.agentList = this.call((p) => p.listAgents()).catch((err: unknown) => {
        this.agentList = null;
        throw err;
      });
    }
    return this.agentList;
  }

  /** The full record (with pipeline) for an agent, fetched once. */
  private async agentDetail(agent: AgentInfo): Promise<AgentInfo> {
    const known = this.agentDetails.get(agent.id);
    if (known) return known;
    const detail = await this.call((p) => p.getAgent(agent.id)).catch(() => agent);
    this.agentDetails.set(agent.id, detail);
    return detail;
  }

  /** The agent picker offered on every session, current value first-class. */
  private async configOptions(agentId: string): Promise<SelectConfigOption[]> {
    const agents = await this.listAgents();
    return [
      {
        id: AGENT_CONFIG_ID,
        name: 'Agent',
        description: 'The almyty agent that answers in this session.',
        type: 'select',
        currentValue: agentId,
        options: agents.map((a) => ({
          value: a.id,
          name: a.name,
          ...(a.description ? { description: a.description } : {}),
        })),
      },
    ];
  }

  // ── Method handlers ────────────────────────────────────────────

  /** Answered without credentials or network: a client must learn how to log in first. */
  private handleInitialize(): InitializeResult {
    return {
      protocolVersion: 1,
      agentCapabilities: {
        tools: true,
        streaming: true,
        sessions: true,
        sessionList: true,
        plan: true,
        modes: false,
      },
      authMethods: authMethods(),
      agentInfo: { name: 'almyty', title: 'almyty', version: VERSION },
    };
  }

  /**
   * `almyty_token` (or a client that mistakes the terminal login for an
   * agent-handled one): check the credentials on hand now work.
   */
  private async handleAuthenticate(params: Record<string, unknown>): Promise<{ authenticated: boolean }> {
    const methodId = params.methodId as string | undefined;
    if (methodId !== 'almyty_token' && methodId !== 'almyty_login') {
      throw new JsonRpcError(INVALID_PARAMS, `Unknown auth method: ${methodId}`);
    }
    this.forgetLogin();
    await this.listAgents();
    return { authenticated: true };
  }

  private async handleSessionNew(
    _params: Record<string, unknown>,
  ): Promise<{ sessionId: string; configOptions: SelectConfigOption[] }> {
    const agent = await this.agentDetail(pickAgent(await this.listAgents(), this.agentRef));
    const mode = agent.mode ?? 'workflow';
    const session = this.sessions.create(agent.id, mode);

    process.stderr.write(`[acp] Session created: ${session.id} (agent: ${agent.name}, mode: ${mode})\n`);
    this.sendPlan(session.id, agent);

    return { sessionId: session.id, configOptions: await this.configOptions(agent.id) };
  }

  /** For workflow agents with a pipeline, send the plan. */
  private sendPlan(sessionId: string, agent: AgentInfo): void {
    if (agent.mode === 'workflow' && agent.pipeline?.nodes?.length) {
      this.sendNotification('session/update', {
        sessionId,
        update: buildPlanFromPipeline(agent.pipeline.nodes),
      });
    }
  }

  /** Switch the session to another agent. The conversation starts over on it. */
  private async handleSetConfigOption(params: Record<string, unknown>): Promise<{ configOptions: SelectConfigOption[] }> {
    const sessionId = params.sessionId as string;
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      throw new JsonRpcError(INVALID_PARAMS, `Session not found: ${sessionId}`);
    }
    if (params.configId !== AGENT_CONFIG_ID) {
      throw new JsonRpcError(INVALID_PARAMS, `Unknown config option: ${String(params.configId)}`);
    }
    const target = (await this.listAgents()).find((a) => a.id === params.value);
    if (!target) {
      throw new JsonRpcError(INVALID_PARAMS, `Agent not found: ${String(params.value)}`);
    }
    if (target.id !== session.agentId) {
      const agent = await this.agentDetail(target);
      this.sessions.cancel(session.id);
      this.sessions.update(session.id, {
        agentId: agent.id,
        mode: agent.mode ?? 'workflow',
        conversationId: undefined,
      });
      process.stderr.write(`[acp] Session ${session.id} now on agent ${agent.name}\n`);
      this.sendPlan(session.id, agent);
    }
    return { configOptions: await this.configOptions(target.id) };
  }

  private async handleSessionList(): Promise<{ sessions: Array<{ id: string; agentId: string; mode: string }> }> {
    const sessions = this.sessions.list().map((s) => ({
      id: s.id,
      agentId: s.agentId,
      mode: s.mode,
    }));
    return { sessions };
  }

  private async handleSessionLoad(params: Record<string, unknown>): Promise<{ sessionId: string }> {
    const sessionId = params.sessionId as string;
    if (!sessionId) {
      throw new JsonRpcError(INVALID_PARAMS, 'sessionId is required');
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new JsonRpcError(INVALID_PARAMS, `Session not found: ${sessionId}`);
    }

    return { sessionId: session.id };
  }

  private async handleSessionPrompt(params: Record<string, unknown>): Promise<PromptResponse> {
    const sessionId = params.sessionId as string;
    if (!sessionId) {
      throw new JsonRpcError(INVALID_PARAMS, 'sessionId is required');
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new JsonRpcError(INVALID_PARAMS, `Session not found: ${sessionId}`);
    }

    // Extract text from ContentBlock array
    // ACP spec uses "prompt", some clients send "content"
    const content = (params.prompt || params.content) as ContentBlock[] | undefined;
    const inputText = extractTextFromContent(content);

    if (!inputText) {
      throw new JsonRpcError(INVALID_PARAMS, 'No text content in prompt');
    }

    // Set up abort controller for this prompt turn
    const abortController = new AbortController();
    this.sessions.update(sessionId, { abortController });

    try {
      if (session.mode === 'autonomous') {
        return await this.handleAutonomousPrompt(session, inputText, abortController.signal);
      } else {
        return await this.handleWorkflowPrompt(session, inputText, abortController.signal);
      }
    } finally {
      this.sessions.update(sessionId, { abortController: undefined, activeRunId: undefined });
    }
  }

  /**
   * Handle a prompt for a workflow agent: POST /agents/:id/stream.
   * Streams events via SSE and maps them to ACP session updates.
   */
  private async handleWorkflowPrompt(
    session: Session,
    input: string,
    signal: AbortSignal,
  ): Promise<PromptResponse> {
    const collectedText: string[] = [];

    try {
      for await (const event of this.backend().streamAgent(session.agentId, { input }, signal)) {
        if (signal.aborted) {
          return { stopReason: 'cancelled' };
        }

        const updates = mapStreamEvent(event);
        for (const update of updates) {
          this.sendSessionUpdate(session.id, update);

          if (update.type === 'agent_message_chunk') {
            collectedText.push(update.text);
          }
        }

        if (isTerminalEvent(event)) {
          const finalOutput = extractFinalOutput(event);
          if (finalOutput && !collectedText.includes(finalOutput)) {
            collectedText.push(finalOutput);
          }
          if (event.event === 'execution.error' || event.event === 'run.error') {
            return {
              stopReason: 'end_turn',
            };
          }
        }
      }
    } catch (err) {
      if (signal.aborted) {
        return { stopReason: 'cancelled' };
      }

      // If streaming fails, fall back to synchronous invoke
      process.stderr.write(`[acp] Streaming failed, falling back to invoke: ${err}\n`);
      try {
        const result = await this.backend().invokeAgent(session.agentId, { input });
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);

        this.sendSessionUpdate(session.id, {
          type: 'agent_message_chunk',
          text,
        });

        return {
          stopReason: 'end_turn',
        };
      } catch (invokeErr) {
        const errMsg = invokeErr instanceof Error ? invokeErr.message : String(invokeErr);
        return {
          stopReason: 'end_turn',
        };
      }
    }

    return {
      stopReason: 'end_turn',
      content: collectedText.length > 0
        ? [{ type: 'text', text: collectedText.join('') }]
        : undefined,
    };
  }

  /**
   * Handle a prompt for an autonomous agent: start or continue a run.
   * If the session has no active conversation, starts a new run.
   * If the agent is waiting for input, sends input to the existing run.
   */
  private async handleAutonomousPrompt(
    session: Session,
    input: string,
    signal: AbortSignal,
  ): Promise<PromptResponse> {
    const collectedText: string[] = [];
    const text = autonomousTextStream();

    try {
      let run: AgentRun;

      if (session.activeRunId) {
        // Continue an existing run that is waiting for input
        run = await this.backend().sendRunInput(session.agentId, session.activeRunId, { message: input });
      } else {
        // Start a new run, reusing the session's conversation for history
        run = await this.backend().startRun(session.agentId, { message: input }, session.conversationId);
        this.sessions.update(session.id, {
          activeRunId: run.id,
          conversationId: run.conversationId || session.conversationId,
        });
      }

      process.stderr.write(`[acp] Run started: ${run.id} (status: ${run.status})\n`);

      // Stream events from the run
      try {
        for await (const event of this.backend().streamRun(session.agentId, run.id, signal)) {
          if (signal.aborted) {
            // Try to cancel the run on the backend
            try { await this.backend().cancelRun(session.agentId, run.id); } catch { /* best effort */ }
            return { stopReason: 'cancelled' };
          }

          // Model output streams as it is written: the answer as message
          // chunks, the working as thought (events.ts autonomousTextStream).
          const updates = text.map(event) ?? mapStreamEvent(event);
          for (const update of updates) {
            this.sendSessionUpdate(session.id, update);

            if (update.type === 'agent_message_chunk') {
              collectedText.push(update.text);
            }
          }

          if (isTerminalEvent(event)) {
            const streamed = text.answer();
            const finalOutput = streamed
              ? runOutputText(runEventData(event).output) ?? extractFinalOutput(event)
              : extractFinalOutput(event);
            if (finalOutput && streamed) {
              // The answer already streamed. Whatever of the final text it
              // did not carry goes out now; a final text that differs from
              // what streamed is what the turn answers with.
              if (finalOutput.startsWith(streamed)) {
                const rest = finalOutput.slice(streamed.length);
                if (rest) {
                  this.sendSessionUpdate(session.id, { type: 'agent_message_chunk', text: rest });
                  collectedText.push(rest);
                }
              } else {
                collectedText.splice(0, collectedText.length, finalOutput);
              }
            } else if (finalOutput && !collectedText.includes(finalOutput)) {
              collectedText.push(finalOutput);
            }
            break;
          }
        }
      } catch (streamErr) {
        // The run is gone, or not this token's: polling it would only say so
        // again. The session lets go of it so the next prompt starts afresh.
        if (isPermanentStatus(streamErr)) {
          this.sessions.update(session.id, { activeRunId: undefined });
          throw streamErr;
        }
        // If streaming fails, fall back to polling the run status
        process.stderr.write(`[acp] Run streaming failed, polling: ${streamErr}\n`);
        const finalRun = await this.pollRunToCompletion(session.agentId, run.id, signal);

        if (finalRun.output) {
          const text = typeof finalRun.output === 'string'
            ? finalRun.output
            : JSON.stringify(finalRun.output, null, 2);
          collectedText.push(text);

          this.sendSessionUpdate(session.id, {
            type: 'agent_message_chunk',
            text,
          });
        }

        if (finalRun.error) {
          collectedText.push(`Error: ${finalRun.error}`);
        }

        if (finalRun.status === 'waiting_input') {
          // Agent needs more input — keep the run active
          this.sessions.update(session.id, { activeRunId: finalRun.id });
          return {
            stopReason: 'end_turn',
            content: collectedText.length > 0
              ? [{ type: 'text', text: collectedText.join('') }]
              : [{ type: 'text', text: 'The agent is waiting for your input.' }],
          };
        }
      }

      // Check final run status — if still running, poll until complete
      let finalRun = await this.backend().getRun(session.agentId, run.id).catch(() => run);

      if (finalRun.status === 'running') {
        process.stderr.write(`[acp] Run still running after stream ended, polling...\n`);
        finalRun = await this.pollRunToCompletion(session.agentId, run.id, signal);
      }

      // Send output if streaming didn't capture it
      if (collectedText.length === 0 && finalRun.output) {
        const text = typeof finalRun.output === 'string'
          ? finalRun.output
          : JSON.stringify(finalRun.output, null, 2);
        collectedText.push(text);
        this.sendSessionUpdate(session.id, { type: 'agent_message_chunk', text });
      }
      if (finalRun.error) {
        const errText = typeof finalRun.error === 'string'
          ? finalRun.error
          : JSON.stringify(finalRun.error);
        if (!collectedText.includes(`Error: ${errText}`)) {
          collectedText.push(`Error: ${errText}`);
        }
      }

      if (finalRun.status === 'waiting_input') {
        this.sessions.update(session.id, { activeRunId: finalRun.id });
      } else {
        this.sessions.update(session.id, { activeRunId: undefined });
      }

      if (finalRun.status === 'cancelled') {
        return { stopReason: 'cancelled' };
      }

      return {
        stopReason: finalRun.status === 'failed' ? 'refusal' : 'end_turn',
        content: collectedText.length > 0
          ? [{ type: 'text', text: collectedText.join('') }]
          : undefined,
      };
    } catch (err) {
      if (signal.aborted) {
        return { stopReason: 'cancelled' };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        stopReason: 'end_turn',
      };
    }
  }

  /**
   * Poll a run until it reaches a terminal state or the signal is aborted.
   */
  private async pollRunToCompletion(
    agentId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<AgentRun> {
    const POLL_INTERVAL_MS = 1000;
    const MAX_POLLS = 300; // 5 minutes max

    for (let i = 0; i < MAX_POLLS; i++) {
      if (signal.aborted) {
        throw new Error('Cancelled');
      }

      const run = await this.backend().getRun(agentId, runId);

      if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'waiting_input') {
        return run;
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    throw new Error('Run polling timed out');
  }

  private handleSessionCancel(params: Record<string, unknown>): void {
    const sessionId = params.sessionId as string;
    if (sessionId) {
      process.stderr.write(`[acp] Cancelling session: ${sessionId}\n`);
      this.sessions.cancel(sessionId);
    }
  }

  private handleSessionSetMode(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = params.sessionId as string;
    const mode = params.mode as string | undefined;

    if (sessionId && mode) {
      this.sessions.update(sessionId, { userMode: mode });
    }

    // Acknowledge but no-op — almyty agents don't have client-side modes
    return {};
  }

  private handleSessionClose(params: Record<string, unknown>): { closed: boolean } {
    const sessionId = params.sessionId as string;
    if (!sessionId) {
      throw new JsonRpcError(INVALID_PARAMS, 'sessionId is required');
    }
    const closed = this.sessions.close(sessionId);
    process.stderr.write(`[acp] Session closed: ${sessionId} (found: ${closed})\n`);
    return { closed };
  }

  // ── Message sending helpers ────────────────────────────────────

  private sendResult(id: string | number, result: unknown): void {
    this.send({
      jsonrpc: '2.0',
      id,
      result,
    });
  }

  private sendError(id: string | number, code: number, message: string, data?: unknown): void {
    this.send({
      jsonrpc: '2.0',
      id,
      error: { code, message, data },
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.send({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  private sendSessionUpdate(sessionId: string, update: SessionUpdatePayload): void {
    // Transform internal format to ACP spec format:
    // - "type" -> "sessionUpdate"
    // - text content wrapped in { type: 'text', text }
    const specUpdate: Record<string, unknown> = { ...update };
    if ('type' in specUpdate) {
      specUpdate.sessionUpdate = specUpdate.type;
      delete specUpdate.type;
    }
    // Wrap bare text in content object for message/thought chunks
    if (specUpdate.sessionUpdate === 'agent_message_chunk' || specUpdate.sessionUpdate === 'agent_thought_chunk') {
      if ('text' in specUpdate && !('content' in specUpdate)) {
        specUpdate.content = { type: 'text', text: specUpdate.text };
        delete specUpdate.text;
      }
    }
    this.sendNotification('session/update', {
      sessionId,
      update: specUpdate,
    });
  }

  /**
   * Clean up all sessions. Called during shutdown.
   */
  shutdown(): void {
    this.sessions.closeAll();
  }
}

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Extract plain text from an array of ACP ContentBlocks.
 */
function extractTextFromContent(content?: ContentBlock[]): string {
  if (!content || !Array.isArray(content)) return '';
  return content
    .filter((block) => block.type === 'text' && block.text)
    .map((block) => block.text!)
    .join('\n');
}

/**
 * Typed JSON-RPC error for structured error responses.
 */
class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** ACP `auth_required`, with the ways to log in. */
function authRequired(): JsonRpcError {
  return new JsonRpcError(
    AUTH_REQUIRED,
    'Authentication required. Log in with `npx @almyty/acp-server --login`, or set ALMYTY_TOKEN.',
    { authMethods: authMethods() },
  );
}