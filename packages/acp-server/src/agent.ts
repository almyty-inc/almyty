/**
 * AlmytyAcpAgent: handles all ACP JSON-RPC methods.
 *
 * Bridges the ACP protocol to the almyty backend REST API. Manages
 * session lifecycle, dispatches prompts to the correct execution engine,
 * streams SessionUpdate notifications back to the client, and runs the
 * run's editor tool calls (read/write files, run commands) through the
 * client's own capabilities (client-tools.ts).
 */

import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPermanentStatus, type AlmytyProxy, type AgentInfo, type AgentRun, type StreamEvent } from './proxy.js';
import { SessionManager, type Session, type SessionStore } from './session.js';
import {
  mapStreamEvent,
  autonomousTextStream,
  runEventData,
  runOutputText,
  buildPlanFromPipeline,
  isTerminalEvent,
  extractFinalOutput,
  errorText,
  toolKind,
  toolTitle,
  PlanTracker,
  StrategyPlanTracker,
  ToolCallStatusGuard,
  type SessionUpdatePayload,
} from './events.js';
import { ClientRpc } from './client-rpc.js';
import { ClientToolRunner, clientToolSpecs, isEditorTool, type ClientCapabilities, type ClientInfo, type ClientToolCall } from './client-tools.js';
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

/** A request this server sends the client (fs, terminal, permission). */
export interface JsonRpcOutgoingRequest {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params: Record<string, unknown>;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcOutgoingRequest;

/** Callback for sending messages to the ACP client. */
export type SendFn = (msg: JsonRpcMessage) => void;

/** ACP ContentBlock from the prompt request. */
interface ContentBlock {
  type: 'text' | 'image' | 'audio' | 'resource_link' | 'resource';
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; mimeType?: string };
}

/** ACP PromptResponse. */
interface PromptResponse {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
}

/** ACP initialize result. */
interface InitializeResult {
  protocolVersion: number;
  agentCapabilities: {
    loadSession: boolean;
    promptCapabilities: { image: boolean; audio: boolean; embeddedContext: boolean };
    mcpCapabilities: { http: boolean; sse: boolean };
    sessionCapabilities: { list?: Record<string, never>; close?: Record<string, never> };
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

/** What a run that needs an organization, and has none, tells the user to do. */
export const ORG_REQUIRED_MESSAGE =
  'almyty needs to know which organization to work in. Set ALMYTY_ORG to your organization slug or id, ' +
  'or start the server with <org>/<agent> (npx -y @almyty/acp-server acme/my-agent), ' +
  'or use an API key created for one organization (almyty: Settings > API keys).';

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
  /** Where sessions are kept between runs of this server. Omitted: in memory only. */
  sessionStore?: SessionStore;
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

/** Whether a backend error says the request had no organization to act in. */
export function isOrgContextError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return (status === 403 || status === 400) && /Organization context required|NO_ORGANIZATION|No organization found/i.test(message);
}

/** A backend error as a sentence for the user: the server's own message, not the HTTP plumbing. */
function userMessage(err: unknown): string {
  if (isOrgContextError(err)) return ORG_REQUIRED_MESSAGE;
  const message = err instanceof Error ? err.message : String(err);
  const body = /\(\d{3}\): (.*)$/s.exec(message)?.[1];
  if (body) {
    try {
      const parsed = JSON.parse(body);
      const said = parsed?.message ?? parsed?.error?.message ?? parsed?.error;
      if (typeof said === 'string' && said) return said;
      if (Array.isArray(said)) return said.join('; ');
    } catch {
      /* not JSON */
    }
  }
  return message;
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
  /** What the client said it can do, at `initialize`. */
  private clientCapabilities: ClientCapabilities = {};
  /** What the client said it is, at `initialize` (`clientInfo`). */
  private clientInfo: ClientInfo | undefined;
  /** Per session: keeps each tool call's status moving forward. */
  private readonly statusGuards = new Map<string, ToolCallStatusGuard>();
  /** Per session: the entries of the plan last sent, so an identical one is not sent twice. */
  private readonly lastPlans = new Map<string, string>();
  /** Requests to the client, and the editor tools that use them. */
  private readonly rpc: ClientRpc;
  private readonly clientTools: ClientToolRunner;
  /** Work to do once the current request's response is sent (a plan after session/new). */
  private afterResponse: Array<() => void> = [];

  constructor({ connect, agentRef, send, sessionStore }: AlmytyAcpAgentOptions) {
    this.sessions = new SessionManager(sessionStore);
    this.connect = connect;
    this.agentRef = agentRef;
    this.send = send;
    this.rpc = new ClientRpc((msg) => this.send(msg));
    this.clientTools = new ClientToolRunner({
      rpc: this.rpc,
      capabilities: () => this.clientCapabilities,
      clientInfo: () => this.clientInfo,
      update: (sessionId, update) => this.sendSessionUpdate(sessionId, update),
    });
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
    const after: Array<() => void> = [];

    try {
      let result: unknown;

      switch (method) {
        case 'initialize':
          result = this.handleInitialize(params ?? {});
          break;

        case 'authenticate':
          result = await this.handleAuthenticate(params ?? {});
          break;

        case 'session/new':
          result = await this.handleSessionNew(params ?? {}, after);
          break;

        case 'session/list':
          result = await this.handleSessionList(params ?? {});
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
          result = await this.handleSetConfigOption(params ?? {}, after);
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
      for (const fn of after) fn();
    } catch (err) {
      if (!isNotification) {
        if (err instanceof JsonRpcError) {
          this.sendError(id!, err.code, err.message, err.data);
        } else {
          this.sendError(id!, INTERNAL_ERROR, userMessage(err));
        }
      } else {
        process.stderr.write(`[acp] Error handling notification ${method}: ${err}\n`);
      }
    }
  }

  /** A response from the client to a request this server sent it. */
  handleResponse(msg: { id: string | number; result?: unknown; error?: { code: number; message: string; data?: unknown } }): void {
    if (!this.rpc.handleResponse(msg)) {
      process.stderr.write(`[acp] Response to an unknown request: ${String(msg.id)}\n`);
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

  /**
   * Run a backend call; a rejected login comes back as `auth_required`, and
   * a request with no organization to act in as how to name one.
   */
  private async call<T>(fn: (proxy: AlmytyProxy) => Promise<T>): Promise<T> {
    const proxy = this.backend();
    try {
      return await fn(proxy);
    } catch (err) {
      if ((err as { status?: unknown } | null)?.status === 401) {
        if (/not scoped to the requested organization|not valid for that organization/i.test(String((err as Error)?.message))) {
          throw new JsonRpcError(
            INVALID_REQUEST,
            `This API key belongs to another organization than ${proxy.organization ?? 'the one asked for'}. ` +
              'Unset ALMYTY_ORG (or drop the <org>/ prefix) to use the key’s own, or use a key of that organization.',
          );
        }
        this.forgetLogin();
        throw authRequired();
      }
      if (isOrgContextError(err)) {
        throw new JsonRpcError(INVALID_REQUEST, ORG_REQUIRED_MESSAGE);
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

  /**
   * Answered without credentials or network: a client must learn how to
   * log in first. Keeps what the client says it can do: the editor tools
   * a session's runs get follow from it.
   */
  private handleInitialize(params: Record<string, unknown>): InitializeResult {
    const caps = (params.clientCapabilities ?? {}) as Record<string, any>;
    this.clientCapabilities = {
      fs: {
        readTextFile: caps?.fs?.readTextFile === true,
        writeTextFile: caps?.fs?.writeTextFile === true,
      },
      terminal: caps?.terminal === true,
    };
    this.clientInfo = clientInfoOf(params.clientInfo);
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, close: {} },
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
    params: Record<string, unknown>,
    after: Array<() => void>,
  ): Promise<{ sessionId: string; configOptions: SelectConfigOption[] }> {
    const cwd = workingDirectory(params.cwd);
    if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
      process.stderr.write(
        `[acp] Ignoring ${params.mcpServers.length} MCP server(s) from the client: almyty agents use the tools connected to them in almyty.\n`,
      );
    }
    const agent = await this.agentDetail(pickAgent(await this.listAgents(), this.agentRef));
    const mode = agent.mode ?? 'workflow';
    const session = this.sessions.create(agent.id, mode, cwd);

    process.stderr.write(`[acp] Session created: ${session.id} (agent: ${agent.name}, mode: ${mode}, cwd: ${cwd})\n`);
    // After the response: the client has to know the session before an update for it.
    after.push(() => this.sendPlan(session.id, agent));

    return { sessionId: session.id, configOptions: await this.configOptions(agent.id) };
  }

  /** For workflow agents with a pipeline, send the plan. */
  private sendPlan(sessionId: string, agent: AgentInfo): void {
    if (agent.mode === 'workflow' && agent.pipeline?.nodes?.length) {
      const plan = buildPlanFromPipeline(agent.pipeline.nodes);
      if (plan.entries.length) this.sendSessionUpdate(sessionId, plan);
    }
  }

  /** Switch the session to another agent. The conversation starts over on it. */
  private async handleSetConfigOption(
    params: Record<string, unknown>,
    after: Array<() => void>,
  ): Promise<{ configOptions: SelectConfigOption[] }> {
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
      after.push(() => this.sendPlan(session.id, agent));
    }
    return { configOptions: await this.configOptions(target.id) };
  }

  /** ACP session/list: every session the editor can load, in `cwd` when it asks for one. */
  private async handleSessionList(params: Record<string, unknown>): Promise<{
    sessions: Array<{ sessionId: string; cwd: string; title?: string; updatedAt: string; _meta: { agentId: string; mode: string } }>;
  }> {
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    const sessions = this.sessions.listAll(cwd).map((s) => ({
      sessionId: s.id,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : {}),
      updatedAt: s.updatedAt,
      _meta: { agentId: s.agentId, mode: s.mode },
    }));
    return { sessions };
  }

  /**
   * ACP session/load: the session again, its history replayed as
   * session/update notifications before the response, as the spec asks.
   */
  private async handleSessionLoad(params: Record<string, unknown>): Promise<{ configOptions: SelectConfigOption[] }> {
    const sessionId = params.sessionId as string;
    if (!sessionId) {
      throw new JsonRpcError(INVALID_PARAMS, 'sessionId is required');
    }
    const cwd = typeof params.cwd === 'string' && isAbsolute(params.cwd) ? params.cwd : undefined;
    const session = this.sessions.load(sessionId, cwd);
    if (!session) {
      throw new JsonRpcError(INVALID_PARAMS, `Session not found: ${sessionId}`);
    }
    for (const entry of session.transcript) {
      this.sendSessionUpdate(session.id, { type: entry.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', text: entry.text });
    }
    process.stderr.write(`[acp] Session loaded: ${session.id} (${session.transcript.length} messages replayed)\n`);
    return { configOptions: await this.configOptions(session.agentId) };
  }

  private async handleSessionPrompt(params: Record<string, unknown>): Promise<PromptResponse> {
    const sessionId = params.sessionId as string;
    if (!sessionId) {
      throw new JsonRpcError(INVALID_PARAMS, 'sessionId is required');
    }

    const session = this.sessions.get(sessionId) ?? this.sessions.load(sessionId);
    if (!session) {
      throw new JsonRpcError(INVALID_PARAMS, `Session not found: ${sessionId}`);
    }

    // Extract text from ContentBlock array
    // ACP spec uses "prompt", some clients send "content"
    const content = (params.prompt || params.content) as ContentBlock[] | undefined;
    const inputText = extractTextFromContent(content, session.cwd);

    if (!inputText) {
      throw new JsonRpcError(INVALID_PARAMS, 'No text content in prompt');
    }
    this.sessions.record(session.id, 'user', inputText);
    // A new turn: its tool calls start afresh (a workflow's node ids repeat every turn).
    this.statusGuards.get(session.id)?.reset();

    // Set up abort controller for this prompt turn
    const abortController = new AbortController();
    this.sessions.update(sessionId, { abortController });

    const said: string[] = [];
    const say = (text: string) => {
      if (!text) return;
      said.push(text);
      this.sendSessionUpdate(session.id, { type: 'agent_message_chunk', text });
    };
    try {
      if (session.mode === 'autonomous') {
        return await this.handleAutonomousPrompt(session, inputText, abortController.signal, said, say);
      } else {
        return await this.handleWorkflowPrompt(session, inputText, abortController.signal, said, say);
      }
    } finally {
      this.sessions.record(session.id, 'agent', said.join(''));
      this.sessions.update(sessionId, { abortController: undefined });
    }
  }

  /**
   * Handle a prompt for a workflow agent: POST /agents/:id/stream.
   * Streams events via SSE and maps them to ACP session updates; the plan
   * moves as the nodes run.
   */
  private async handleWorkflowPrompt(
    session: Session,
    input: string,
    signal: AbortSignal,
    said: string[],
    say: (text: string) => void,
  ): Promise<PromptResponse> {
    const detail = this.agentDetails.get(session.agentId);
    const plan = detail?.pipeline?.nodes?.length ? new PlanTracker(detail.pipeline.nodes) : null;

    try {
      for await (const event of this.backend().streamAgent(session.agentId, { input }, signal)) {
        if (signal.aborted) {
          return { stopReason: 'cancelled' };
        }

        for (const update of mapStreamEvent(event)) {
          if (update.type === 'agent_message_chunk') say(update.text);
          else this.sendSessionUpdate(session.id, update);
        }
        const moved = plan?.update(event);
        if (moved) this.sendSessionUpdate(session.id, moved);

        if (isTerminalEvent(event)) {
          const finalOutput = extractFinalOutput(event);
          if (finalOutput && !said.join('').includes(finalOutput)) say(finalOutput);
          return { stopReason: 'end_turn' };
        }
      }
    } catch (err) {
      if (signal.aborted) {
        return { stopReason: 'cancelled' };
      }

      // If streaming fails, fall back to synchronous invoke
      process.stderr.write(`[acp] Streaming failed, falling back to invoke: ${err}\n`);
      try {
        const result = await this.call((p) => p.invokeAgent(session.agentId, { input }));
        say(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
      } catch (invokeErr) {
        say(`Error: ${invokeErr instanceof JsonRpcError ? invokeErr.message : userMessage(invokeErr)}`);
      }
    }

    return { stopReason: signal.aborted ? 'cancelled' : 'end_turn' };
  }

  /**
   * Handle a prompt for an autonomous agent: start or continue a run.
   * If the session has no active conversation, starts a new run.
   * If the agent is waiting for input, sends input to the existing run.
   * Editor tool calls the run makes are run here, through the client;
   * approvals it waits on are asked through the client too.
   */
  private async handleAutonomousPrompt(
    session: Session,
    input: string,
    signal: AbortSignal,
    said: string[],
    say: (text: string) => void,
  ): Promise<PromptResponse> {
    const text = autonomousTextStream();
    let run: AgentRun | undefined;
    let startedHere = false;

    try {
      if (session.activeRunId) {
        // Continue an existing run that is waiting for input
        run = await this.call((p) => p.sendRunInput(session.agentId, session.activeRunId!, { input }));
        run = { ...run, id: run?.id ?? session.activeRunId };
      } else {
        // Start a new run, reusing the session's conversation for history.
        // The editor tools go with it when the client can run them; the
        // workspace (its folder's name) and the editor go beside the
        // message, so the run's input is only what the user typed.
        const clientTools = clientToolSpecs(this.clientCapabilities);
        run = await this.call((p) =>
          p.startRun(session.agentId, input, session.conversationId, {
            clientTools,
            ...(clientTools.length ? { workspace: { name: workspaceLabel(session.cwd) } } : {}),
            ...(this.clientInfo?.name ? { client: this.clientInfo } : {}),
          }),
        );
        startedHere = true;
        this.sessions.update(session.id, {
          activeRunId: run.id,
          conversationId: run.conversationId || session.conversationId,
        });
      }
      const runId = run.id;
      // A new run of a multi-phase strategy shows its phases as a plan.
      const detail = startedHere ? await this.agentDetail({ id: session.agentId } as AgentInfo) : null;
      const plan = StrategyPlanTracker.forStrategy(detail?.models?.strategy);
      if (plan) this.sendSessionUpdate(session.id, plan.plan());

      process.stderr.write(`[acp] Run started: ${runId} (status: ${run.status})\n`);

      const handledCalls = new Set<string>();
      const handledApprovals = new Set<string>();
      const announced = new Set<string>();
      let question: string | undefined;
      let waitingInput = false;
      let terminal = false;

      // Stream events from the run
      try {
        for await (const event of this.backend().streamRun(session.agentId, runId, signal)) {
          if (signal.aborted) break;
          const data = runEventData(event);

          if (event.event === 'client_tool.requested') {
            await this.runClientTool(session, runId, data, handledCalls, announced, signal, say);
            continue;
          }
          // An editor call's end was already shown, as the editor saw it (a
          // failed command included); the run's own echo of it is not.
          if (event.event === 'tool.result' && handledCalls.has(String(data.toolCallId ?? ''))) continue;
          if (event.event === 'tool.started' && data.tool === 'ask_user') {
            const q = (data.params ?? data.parameters ?? data.arguments)?.question;
            if (typeof q === 'string' && q) question = q;
          }
          if (event.event === 'step.completed') {
            if (data.status === 'waiting_approval') {
              await this.decideApprovals(session, runId, handledApprovals, signal, say);
            } else if (data.status === 'waiting_client_tool') {
              await this.runPendingClientTools(session, runId, handledCalls, announced, signal, say);
            } else if (data.status === 'waiting_input') {
              waitingInput = true;
              break;
            }
          }

          // Model output streams as it is written: the answer as message
          // chunks, the working as thought (events.ts autonomousTextStream).
          const updates = text.map(event) ?? mapStreamEvent(event);
          for (const update of updates) {
            if (update.type === 'agent_message_chunk') {
              say(update.text);
              continue;
            }
            if (update.type === 'tool_call') {
              // An editor tool is announced by its runner, with its arguments.
              if (announced.has(update.toolCallId)) continue;
              announced.add(update.toolCallId);
            }
            this.sendSessionUpdate(session.id, update);
          }
          // The strategy's phases, as the run goes through them.
          const moved = plan?.update(event);
          if (moved) this.sendSessionUpdate(session.id, moved);

          if (isTerminalEvent(event)) {
            terminal = event.event !== 'done';
            const streamed = text.answer();
            const finalOutput = streamed
              ? runOutputText(runEventData(event).output) ?? extractFinalOutput(event)
              : extractFinalOutput(event);
            if (finalOutput && streamed) {
              // The answer already streamed. Whatever of the final text it
              // did not carry goes out now.
              if (finalOutput.startsWith(streamed)) say(finalOutput.slice(streamed.length));
            } else if (finalOutput && !said.join('').includes(finalOutput) && !/^Error: /.test(finalOutput)) {
              say(finalOutput);
            }
            break;
          }
        }
      } catch (streamErr) {
        if (signal.aborted) throw streamErr;
        // The run is gone, or not this token's: polling it would only say so
        // again. The session lets go of it so the next prompt starts afresh.
        if (isPermanentStatus(streamErr)) {
          this.sessions.update(session.id, { activeRunId: undefined });
          throw streamErr;
        }
        process.stderr.write(`[acp] Run streaming failed, polling: ${streamErr}\n`);
      }

      if (signal.aborted) {
        await this.call((p) => p.cancelRun(session.agentId, runId)).catch(() => undefined);
        this.sessions.update(session.id, { activeRunId: undefined });
        return { stopReason: 'cancelled' };
      }

      // The run as it stands now; still going (the stream dropped): wait for it.
      let finalRun = await this.call((p) => p.getRun(session.agentId, runId)).catch(() => run!);
      if (!terminal && !waitingInput && (finalRun.status === 'running' || finalRun.status === 'pending' || finalRun.status === 'sleeping')) {
        process.stderr.write(`[acp] Run still running after stream ended, polling...\n`);
        finalRun = await this.pollRunToCompletion(session.agentId, runId, signal);
      }

      // Send output if streaming didn't capture it
      if (said.length === 0 && finalRun.output && finalRun.status !== 'failed') {
        say(runOutputText(finalRun.output) ?? (typeof finalRun.output === 'string' ? finalRun.output : JSON.stringify(finalRun.output, null, 2)));
      }
      // A run that failed says why, once.
      if (finalRun.error && (finalRun.status === 'failed' || finalRun.status === 'timeout')) {
        const errText = errorText(finalRun.error);
        if (!said.join('').includes(errText)) say(`${said.length ? '\n\n' : ''}Error: ${errText}`);
      }

      if (finalRun.status === 'waiting_input') {
        // Agent needs more input — keep the run active; the next prompt answers it.
        this.sessions.update(session.id, { activeRunId: runId });
        if (question && !said.join('').includes(question)) say(`${said.length ? '\n\n' : ''}${question}`);
        else if (said.length === 0) say('The agent is waiting for your reply.');
      } else {
        this.sessions.update(session.id, { activeRunId: undefined });
        // The stream ended while the run still waits on something this turn could not settle.
        if (finalRun.status === 'waiting_client_tool' || finalRun.status === 'waiting_approval') {
          say(
            `${said.length ? '\n\n' : ''}The run is still waiting ${finalRun.status === 'waiting_approval' ? 'for an approval' : 'for your editor'} in almyty (run ${runId}).`,
          );
        }
      }

      if (finalRun.status === 'cancelled') {
        return { stopReason: 'cancelled' };
      }
      return { stopReason: 'end_turn' };
    } catch (err) {
      if (signal.aborted) {
        if (run?.id) await this.call((p) => p.cancelRun(session.agentId, run!.id)).catch(() => undefined);
        this.sessions.update(session.id, { activeRunId: undefined });
        return { stopReason: 'cancelled' };
      }
      // Never swallowed: the user sees why the turn ended.
      const message = err instanceof JsonRpcError ? err.message : userMessage(err);
      say(`${said.length ? '\n\n' : ''}Error: ${message}`);
      return { stopReason: 'end_turn' };
    }
  }

  /** One editor tool call the run waits on: run through the client, the outcome posted back. */
  private async runClientTool(
    session: Session,
    runId: string,
    data: Record<string, any>,
    handled: Set<string>,
    announced: Set<string>,
    signal: AbortSignal,
    say: (text: string) => void,
  ): Promise<void> {
    const toolCallId = String(data.toolCallId ?? '');
    const tool = String(data.tool ?? data.name ?? '');
    if (!toolCallId || handled.has(toolCallId)) return;
    handled.add(toolCallId);
    const args = (data.arguments ?? data.parameters ?? data.params ?? {}) as Record<string, unknown>;
    const call: ClientToolCall = { toolCallId, tool, arguments: args && typeof args === 'object' ? args : {} };
    const already = announced.has(toolCallId);
    announced.add(toolCallId);
    const outcome = isEditorTool(tool)
      ? await this.clientTools.run(session, call, signal, already)
      : { error: `This editor does not run the tool ${tool}.` };
    if (signal.aborted) return;
    // A call an explorer or teammate made (a child run of this run) names
    // the run that waits on it and that run's own call id.
    const target = typeof data.runId === 'string' && data.runId ? data.runId : runId;
    const runToolCallId = typeof data.runToolCallId === 'string' && data.runToolCallId ? data.runToolCallId : toolCallId;
    try {
      await this.call((p) => p.postClientToolResult(session.agentId, target, { toolCallId: runToolCallId, ...outcome }));
    } catch (err) {
      say(`\n\nCould not hand the result of ${toolTitle(tool, call.arguments)} back to the run: ${userMessage(err)}\n\n`);
    }
  }

  /**
   * The run says it waits on editor tool calls: run any this stream did not
   * see requested (a reconnect, a missed event), from the run's own record.
   */
  private async runPendingClientTools(
    session: Session,
    runId: string,
    handled: Set<string>,
    announced: Set<string>,
    signal: AbortSignal,
    say: (text: string) => void,
  ): Promise<void> {
    const run = await this.call((p) => p.getRun(session.agentId, runId)).catch(() => null);
    const pending = run?.workingMemory?.pendingClientToolCalls;
    if (!Array.isArray(pending)) return;
    for (const p of pending) {
      if (!p?.toolCallId || handled.has(p.toolCallId)) continue;
      await this.runClientTool(session, runId, { toolCallId: p.toolCallId, tool: p.toolName, arguments: p.parameters }, handled, announced, signal, say);
    }
  }

  /**
   * The run waits on an approval (an ask-first tool, an approval rule):
   * asked here, through the editor's permission prompt, and decided as
   * the user answers. A request the user may not decide stays for almyty.
   */
  private async decideApprovals(
    session: Session,
    runId: string,
    handled: Set<string>,
    signal: AbortSignal,
    say: (text: string) => void,
  ): Promise<void> {
    let approvals;
    try {
      approvals = (await this.call((p) => p.listApprovals())).filter((a) => a.runId === runId && a.status === 'pending' && !handled.has(a.id));
    } catch (err) {
      say(`\n\nThe agent is waiting for an approval in almyty, which could not be read here: ${userMessage(err)}\n\n`);
      return;
    }
    for (const approval of approvals) {
      handled.add(approval.id);
      const payload = approval.payload ?? {};
      const tool = String(payload.tool ?? payload.toolName ?? payload._gate?.toolName ?? '');
      const params = (payload.parameters ?? payload.params ?? payload._gate?.parameters) as Record<string, unknown> | undefined;
      const title = approval.reason || (tool ? `Approve: ${toolTitle(tool, params)}` : 'Approve the agent’s request');
      let answer: string;
      try {
        answer = await this.clientTools.askPermission(
          session,
          {
            toolCallId: approval.toolCallId || `approval-${approval.id}`,
            title,
            kind: toolKind(tool),
            ...(params && typeof params === 'object' ? { rawInput: params } : {}),
          },
          signal,
          null,
        );
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        say(`\n\nCould not ask for the approval in the editor: ${err?.message ?? err}\n\n`);
        continue;
      }
      if (answer === 'cancelled') return;
      const decision = answer === 'reject' ? 'reject' : 'approve';
      try {
        await this.call((p) => p.decideApproval(approval.id, decision, 'Decided in the editor'));
      } catch (err) {
        say(`\n\nYour answer could not be recorded (${userMessage(err)}). Decide it in almyty: Approvals.\n\n`);
      }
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
        throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      }

      const run = await this.call((p) => p.getRun(agentId, runId));

      if (['completed', 'failed', 'cancelled', 'timeout', 'waiting_input'].includes(run.status)) {
        return run;
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    throw new Error('The run did not finish within 5 minutes; it is still going in almyty.');
  }

  private handleSessionCancel(params: Record<string, unknown>): void {
    const sessionId = params.sessionId as string;
    if (sessionId) {
      process.stderr.write(`[acp] Cancelling session: ${sessionId}\n`);
      const session = this.sessions.get(sessionId);
      session?.abortController?.abort();
    }
  }

  private handleSessionSetMode(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = params.sessionId as string;
    const mode = (params.modeId ?? params.mode) as string | undefined;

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
    this.statusGuards.delete(sessionId);
    this.lastPlans.delete(sessionId);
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
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.send({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  /**
   * Send a session/update in the spec's shape: the variant named by
   * `sessionUpdate`, a chunk's text in its `content` block.
   */
  private sendSessionUpdate(sessionId: string, update: SessionUpdatePayload): void {
    // A tool call's status only moves forward (events.ts ToolCallStatusGuard).
    let guard = this.statusGuards.get(sessionId);
    if (!guard) {
      guard = new ToolCallStatusGuard();
      this.statusGuards.set(sessionId, guard);
    }
    const sent = guard.filter(update);
    if (!sent) return;
    // A plan update replaces the client's whole plan (ACP: "the agent MUST
    // send a complete list of all plan entries"), so one identical to the
    // last says nothing new and is not sent again.
    if (sent.type === 'plan') {
      const entries = JSON.stringify(sent.entries);
      if (this.lastPlans.get(sessionId) === entries) return;
      this.lastPlans.set(sessionId, entries);
    }
    this.sendNotification('session/update', {
      sessionId,
      update: toSpecUpdate(sent),
    });
  }

  /**
   * Clean up all sessions. Called during shutdown.
   */
  shutdown(): void {
    this.rpc.rejectAll('The ACP server is shutting down.');
    this.sessions.closeAll();
  }
}

// ── Helpers ──────────────────────────────────────────────────────

/** An internal update payload as ACP sends it. */
export function toSpecUpdate(update: SessionUpdatePayload): Record<string, unknown> {
  const { type, ...rest } = update as SessionUpdatePayload & Record<string, unknown>;
  if (type === 'agent_message_chunk' || type === 'agent_thought_chunk' || type === 'user_message_chunk') {
    return { sessionUpdate: type, content: { type: 'text', text: (rest as { text: string }).text } };
  }
  const out: Record<string, unknown> = { sessionUpdate: type };
  for (const [k, v] of Object.entries(rest)) if (v !== undefined) out[k] = v;
  return out;
}

/** The session's working directory: the absolute path the client gave, else this process's. */
function workingDirectory(cwd: unknown): string {
  return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : process.cwd();
}

/** The client's `clientInfo` from `initialize`: its name, title and version, each a short string. */
export function clientInfoOf(raw: unknown): ClientInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined);
  const info: ClientInfo = { name: str(r.name), title: str(r.title), version: str(r.version) };
  return info.name ? info : undefined;
}

/**
 * The workspace as almyty is told it: its folder's name, never the
 * absolute path on the user's machine. Sent with the run (`workspace`),
 * not in the user's message, so the run's input is what the user typed.
 */
export function workspaceLabel(cwd: string): string {
  return basename(cwd) || 'workspace';
}

/**
 * A resource's URI as the run sees it: a file in the workspace by its path
 * relative to the workspace, a file elsewhere by its name only. Other URIs
 * are kept as they are.
 */
export function resourceLabel(uri: string, cwd: string): string {
  if (!uri.startsWith('file:')) return uri;
  let path: string;
  try {
    path = fileURLToPath(uri);
  } catch {
    return uri.split('/').pop() || uri;
  }
  const rel = relative(cwd, path);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  return basename(path);
}

/**
 * Extract plain text from an array of ACP ContentBlocks: text, embedded
 * resources (the file's text, with its name), and links to resources.
 * Files are named relative to the workspace (resourceLabel).
 */
function extractTextFromContent(content: ContentBlock[] | undefined, cwd: string): string {
  if (!content || !Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && block.text) parts.push(block.text);
    else if (block.type === 'resource' && typeof block.resource?.text === 'string') {
      const from = block.resource.uri ? resourceLabel(block.resource.uri, cwd) : 'the editor';
      parts.push(`Context from ${from}:\n\`\`\`\n${block.resource.text}\n\`\`\``);
    } else if (block.type === 'resource_link' && block.uri) {
      parts.push(`(Referenced: ${block.name ? `${block.name} ` : ''}${resourceLabel(block.uri, cwd)})`);
    }
  }
  return parts.join('\n');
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
