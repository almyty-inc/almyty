/**
 * A fake ACP client for tests: drives an AlmytyAcpAgent in process the way
 * an editor does, answers the agent's requests (fs, terminal, permission)
 * from an in-memory workspace, and checks EVERY message the agent sends
 * against the official ACP v1 schema (@agentclientprotocol/sdk).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Ajv2020 from 'ajv/dist/2020.js';
import { AlmytyAcpAgent } from '../agent.js';

const require = createRequire(import.meta.url);
const schema = JSON.parse(readFileSync(require.resolve('@agentclientprotocol/sdk/schema/v1/schema.json'), 'utf8'));

const ajv = new (Ajv2020 as any)({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema(schema, 'acp');

const validators = new Map<string, any>();
/** Validate a value against one of the schema's definitions; the errors, or null when it conforms. */
export function schemaErrors(def: string, value: unknown): string | null {
  let validate = validators.get(def);
  if (!validate) {
    validate = ajv.compile({ $ref: `acp#/$defs/${def}` });
    validators.set(def, validate);
  }
  return validate(value) ? null : ajv.errorsText(validate.errors, { separator: '\n' });
}

/** The schema definition each agent response is checked against, by the request's method. */
const RESPONSE_DEFS: Record<string, string> = {
  initialize: 'InitializeResponse',
  authenticate: 'AuthenticateResponse',
  'session/new': 'NewSessionResponse',
  'session/load': 'LoadSessionResponse',
  'session/list': 'ListSessionsResponse',
  'session/prompt': 'PromptResponse',
  'session/set_config_option': 'SetSessionConfigOptionResponse',
  'session/set_mode': 'SetSessionModeResponse',
  'session/close': 'CloseSessionResponse',
  logout: 'LogoutResponse',
};

/** The schema definition each request the agent sends the client is checked against. */
const REQUEST_DEFS: Record<string, string> = {
  'session/request_permission': 'RequestPermissionRequest',
  'fs/read_text_file': 'ReadTextFileRequest',
  'fs/write_text_file': 'WriteTextFileRequest',
  'terminal/create': 'CreateTerminalRequest',
  'terminal/output': 'TerminalOutputRequest',
  'terminal/wait_for_exit': 'WaitForTerminalExitRequest',
  'terminal/kill': 'KillTerminalRequest',
  'terminal/release': 'ReleaseTerminalRequest',
};

export interface FakeClientOptions {
  proxy: any;
  agentRef?: string;
  /** What `initialize` says the client can do. Default: fs read/write and terminal. */
  capabilities?: Record<string, unknown>;
  /** The workspace's files, by absolute path. */
  files?: Record<string, string>;
  /** How permission prompts are answered, in order; the last one repeats. Default: allow. */
  permissions?: Array<'allow' | 'always' | 'reject' | 'cancelled'>;
  /** What commands print and exit with. */
  command?: { output: string; exitCode: number };
  sessionStore?: any;
  /** What `initialize` says the client is (ACP `clientInfo`). */
  clientInfo?: { name: string; title?: string; version: string };
}

export class FakeAcpClient {
  readonly agent: AlmytyAcpAgent;
  /** Every message the agent sent, in order. */
  readonly sent: any[] = [];
  /** Requests the agent made of the client. */
  readonly requests: Array<{ method: string; params: any }> = [];
  /** Messages that did not conform to the ACP schema, with why. */
  readonly violations: string[] = [];
  readonly files: Record<string, string>;
  private readonly pendingMethods = new Map<string | number, string>();
  private nextId = 1;
  private permissionAnswers: Array<'allow' | 'always' | 'reject' | 'cancelled'>;
  private terminals = 0;

  constructor(private readonly options: FakeClientOptions) {
    this.files = { ...(options.files ?? {}) };
    this.permissionAnswers = [...(options.permissions ?? ['allow'])];
    this.agent = new AlmytyAcpAgent({
      connect: () => options.proxy,
      agentRef: options.agentRef,
      send: (msg: any) => this.onMessage(msg),
      ...(options.sessionStore ? { sessionStore: options.sessionStore } : {}),
    });
  }

  /** Send a request to the agent and wait for its response. */
  async request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    this.pendingMethods.set(id, method);
    await this.agent.handleMessage({ jsonrpc: '2.0', id, method, params });
    return this.sent.find((m) => m.id === id && !m.method);
  }

  async initialize(): Promise<any> {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: this.options.capabilities ?? { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      ...(this.options.clientInfo ? { clientInfo: this.options.clientInfo } : {}),
    });
  }

  /** The session/update payloads sent for a session. */
  updates(sessionId?: string): any[] {
    return this.sent
      .filter((m) => m.method === 'session/update' && (!sessionId || m.params.sessionId === sessionId))
      .map((m) => m.params.update);
  }

  /** The text of the agent_message_chunks, joined. */
  said(): string {
    return this.updates()
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.content.text)
      .join('');
  }

  private check(def: string, value: unknown, what: string): void {
    const errors = schemaErrors(def, value);
    if (errors) this.violations.push(`${what} is not a valid ${def}: ${errors}\n${JSON.stringify(value)}`);
  }

  private onMessage(msg: any): void {
    this.sent.push(msg);
    if (msg.jsonrpc !== '2.0') this.violations.push(`not JSON-RPC 2.0: ${JSON.stringify(msg)}`);
    // A response to one of our requests.
    if (!msg.method) {
      const method = this.pendingMethods.get(msg.id);
      this.pendingMethods.delete(msg.id);
      if (msg.error) {
        if (typeof msg.error.code !== 'number' || typeof msg.error.message !== 'string') {
          this.violations.push(`malformed error: ${JSON.stringify(msg)}`);
        }
        return;
      }
      const def = method ? RESPONSE_DEFS[method] : undefined;
      if (def) this.check(def, msg.result, `${method} response`);
      return;
    }
    // A notification.
    if (msg.id === undefined) {
      if (msg.method === 'session/update') this.check('SessionNotification', msg.params, 'session/update');
      else this.violations.push(`unexpected notification ${msg.method}`);
      return;
    }
    // A request to the client.
    const def = REQUEST_DEFS[msg.method];
    if (def) this.check(def, msg.params, `${msg.method} request`);
    else this.violations.push(`unexpected request ${msg.method}`);
    this.requests.push({ method: msg.method, params: msg.params });
    queueMicrotask(() => this.answer(msg));
  }

  private answer(msg: any): void {
    const reply = (result: unknown) => this.agent.handleResponse({ id: msg.id, result });
    const fail = (message: string) => this.agent.handleResponse({ id: msg.id, error: { code: -32002, message } });
    const p = msg.params;
    switch (msg.method) {
      case 'session/request_permission': {
        const answer = this.permissionAnswers.length > 1 ? this.permissionAnswers.shift()! : this.permissionAnswers[0];
        return reply(answer === 'cancelled' ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId: answer } });
      }
      case 'fs/read_text_file':
        return p.path in this.files ? reply({ content: this.files[p.path] }) : fail(`File not found: ${p.path}`);
      case 'fs/write_text_file':
        this.files[p.path] = p.content;
        return reply({});
      case 'terminal/create':
        return reply({ terminalId: `term-${++this.terminals}` });
      case 'terminal/wait_for_exit':
        return reply({ exitCode: this.options.command?.exitCode ?? 0, signal: null });
      case 'terminal/output':
        return reply({ output: this.options.command?.output ?? '', truncated: false, exitStatus: { exitCode: this.options.command?.exitCode ?? 0, signal: null } });
      case 'terminal/kill':
      case 'terminal/release':
        return reply({});
      default:
        return fail(`unknown method ${msg.method}`);
    }
  }
}

/** A runtime event as the run stream sends it: the event whole, with its place. */
export const ev = (type: string, data: Record<string, unknown>, pos = '1-0') => ({
  event: type,
  data: { type, data, timestamp: 't', pos },
});
