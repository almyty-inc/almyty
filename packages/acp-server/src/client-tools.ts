/**
 * Editor tools: an almyty run reading and changing the files on the
 * user's machine, and running commands there, through the ACP client.
 *
 * When the client says it can (`clientCapabilities.fs.readTextFile`,
 * `fs.writeTextFile`, `terminal`), a session's runs are started with
 * these tools declared (`clientTools` on POST /agents/:id/runs). The model
 * calls one like any other tool; the run pauses (`waiting_client_tool`)
 * and says so on its stream (`client_tool.requested`); this server runs
 * the call through the editor and posts the result back
 * (POST /agents/:id/runs/:runId/client-tool-results), which resumes the run.
 *
 * Writes and commands ask the user first (`session/request_permission`:
 * allow once, always allow, reject). Paths are taken relative to the
 * session's working directory and refused when they lead out of it.
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ClientRpc } from './client-rpc.js';
import type { Session } from './session.js';
import {
  EDITOR_READ_FILE,
  EDITOR_RUN_COMMAND,
  EDITOR_WRITE_FILE,
  textContent,
  toolKind,
  toolTitle,
  type SessionUpdatePayload,
  type ToolCallContent,
  type ToolKind,
} from './events.js';
import { redactSecrets, refusedCommand } from './secrets.js';

/** What the client told `initialize` it can do (ACP ClientCapabilities), the parts read here. */
export interface ClientCapabilities {
  fs?: { readTextFile?: boolean; writeTextFile?: boolean };
  terminal?: boolean;
}

/**
 * What the client said it is at `initialize` (ACP `clientInfo`).
 */
export interface ClientInfo {
  name?: string;
  title?: string;
  version?: string;
}

/**
 * Clients that run `terminal/create` through a shell of their own: they
 * spawn `command` with `shell: true`, which joins `command` and `args`
 * with spaces into one shell line. The spec's form, `sh` with
 * `["-c", "npm test"]`, then runs `sh -c npm test`, and only `npm` runs.
 * Such a client gets the whole command line as `command` and no `args`,
 * which its shell runs as written. Matched on `clientInfo.name`.
 */
export const SHELL_SPAWNING_CLIENTS = ['vscode-acp-client', 'formulahendry.acp-client'];

/** Whether a client runs terminal commands through its own shell (SHELL_SPAWNING_CLIENTS). */
export function spawnsWithShell(client: ClientInfo | undefined): boolean {
  const name = client?.name?.trim().toLowerCase();
  return !!name && SHELL_SPAWNING_CLIENTS.includes(name);
}

/**
 * How `terminal/create` is asked to run a command line: the spec's form
 * (a shell program and its arguments, run without another shell), or for
 * a client that adds a shell of its own the line itself.
 */
export function terminalCommand(
  command: string,
  client: ClientInfo | undefined,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (spawnsWithShell(client)) return { command, args: [] };
  return platform === 'win32' ? { command: 'cmd.exe', args: ['/d', '/s', '/c', command] } : { command: 'sh', args: ['-c', command] };
}

/** A tool a run is started with that the client runs (backend `clientTools`). */
export interface ClientToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** A client tool call the run is waiting on (the `client_tool.requested` event). */
export interface ClientToolCall {
  toolCallId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/** What goes back to the run: the result the model reads, or why it failed. */
export interface ClientToolOutcome {
  result?: string;
  error?: string;
}

/** The longest file or command output handed back to the model. */
export const MAX_RESULT_CHARS = 100_000;
/** A command's default and longest wait, in seconds. */
const DEFAULT_COMMAND_TIMEOUT_S = 120;
const MAX_COMMAND_TIMEOUT_S = 600;
/** How much output the editor keeps of a command. */
const COMMAND_OUTPUT_BYTES = 64_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters not shown)` : text);

/** The editor tools this client can run, for the run-start request. None when it can run none. */
export function clientToolSpecs(caps: ClientCapabilities | undefined): ClientToolSpec[] {
  const specs: ClientToolSpec[] = [];
  if (caps?.fs?.readTextFile) {
    specs.push({
      name: EDITOR_READ_FILE,
      description:
        "Read a text file in the user's workspace, open in their editor (unsaved changes included). " +
        'Paths are relative to the workspace root.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root, e.g. src/index.ts' },
          line: { type: 'integer', minimum: 1, description: 'First line to read (1-based). Optional.' },
          limit: { type: 'integer', minimum: 1, description: 'Most lines to read. Optional.' },
        },
        required: ['path'],
      },
    });
  }
  if (caps?.fs?.writeTextFile) {
    specs.push({
      name: EDITOR_WRITE_FILE,
      description:
        "Change a text file in the user's workspace, through their editor; the user approves each change. " +
        'Either give `content` (the whole new file; creates it when missing) or `old_text` and `new_text` ' +
        '(replace one exact, unique occurrence). Paths are relative to the workspace root.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root' },
          content: { type: 'string', description: 'The complete new content of the file' },
          old_text: { type: 'string', description: 'Exact text to replace; must occur exactly once' },
          new_text: { type: 'string', description: 'The text to put in its place' },
        },
        required: ['path'],
      },
    });
  }
  if (caps?.terminal) {
    specs.push({
      name: EDITOR_RUN_COMMAND,
      description:
        "Run a shell command in the user's workspace, in their editor's terminal; the user approves each command. " +
        'Returns the exit code and output. Use it to build, test, search (grep, ls) and inspect the project.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The shell command line, e.g. npm test' },
          cwd: { type: 'string', description: 'Directory relative to the workspace root to run it in. Optional.' },
          timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_COMMAND_TIMEOUT_S, description: `Give up after this long (default ${DEFAULT_COMMAND_TIMEOUT_S}).` },
        },
        required: ['command'],
      },
    });
  }
  return specs;
}

/** Whether a tool name is one of the editor tools. */
export function isEditorTool(name: string): boolean {
  return name === EDITOR_READ_FILE || name === EDITOR_WRITE_FILE || name === EDITOR_RUN_COMMAND;
}

/**
 * A path the model gave, as an absolute path inside the workspace; throws
 * when it leads out of it (`..`, an absolute path elsewhere).
 */
export function resolveWorkspacePath(cwd: string, path: unknown): string {
  if (typeof path !== 'string' || !path.trim()) throw new Error('A path is required.');
  const root = resolve(cwd);
  const abs = resolve(root, path.trim());
  const rel = relative(root, abs);
  if (rel === '' ) return abs;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refused: ${path} is outside the workspace (${root}).`);
  }
  return abs;
}

type PermissionAnswer = 'allow' | 'always' | 'reject' | 'cancelled';

export interface ClientToolRunnerOptions {
  rpc: ClientRpc;
  /** What the client can do, as it said at `initialize`. */
  capabilities: () => ClientCapabilities | undefined;
  /** What the client is, as it said at `initialize` (how it runs terminal commands). */
  clientInfo?: () => ClientInfo | undefined;
  /** Send a session/update for the session. */
  update: (sessionId: string, update: SessionUpdatePayload) => void;
}

/** Runs editor tool calls through the ACP client. */
export class ClientToolRunner {
  constructor(private readonly options: ClientToolRunnerOptions) {}

  /**
   * Run one call: shown to the user as a tool call, asked about first when
   * it writes or runs something, then made through the editor. Never
   * throws: a failure is the outcome's `error`, which the model reads.
   * What goes back to almyty has its secrets redacted (secrets.ts); the
   * editor shows the call as it ran.
   */
  async run(session: Session, call: ClientToolCall, signal?: AbortSignal, announced = false): Promise<ClientToolOutcome> {
    const outcome = await this.runInEditor(session, call, signal, announced);
    return {
      ...(outcome.result !== undefined ? { result: redactSecrets(outcome.result) } : {}),
      ...(outcome.error !== undefined ? { error: redactSecrets(outcome.error) } : {}),
    };
  }

  private async runInEditor(session: Session, call: ClientToolCall, signal: AbortSignal | undefined, announced: boolean): Promise<ClientToolOutcome> {
    const { update } = this.options;
    const args = call.arguments ?? {};
    const kind = toolKind(call.tool);
    const title = toolTitle(call.tool, args);
    // Shown once: a call the run already announced (tool.started) is
    // updated with what it does, its status left where it is (a status
    // only moves forward: pending, in_progress, completed or failed).
    if (announced) update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, title, kind, rawInput: args });
    else update(session.id, { type: 'tool_call', toolCallId: call.toolCallId, title, kind, status: 'pending', rawInput: args });
    const fail = (error: string): ClientToolOutcome => {
      update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed', content: textContent(error) });
      return { error };
    };
    try {
      switch (call.tool) {
        case EDITOR_READ_FILE:
          return await this.readFile(session, call, args, signal);
        case EDITOR_WRITE_FILE:
          return await this.writeFile(session, call, args, title, kind, signal);
        case EDITOR_RUN_COMMAND:
          return await this.runCommand(session, call, args, title, kind, signal);
        default:
          return fail(`Unknown editor tool: ${call.tool}`);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return fail('Cancelled in the editor.');
      return fail(err?.message ? String(err.message) : String(err));
    }
  }

  private requireCapability(ok: boolean | undefined, what: string): void {
    if (!ok) throw new Error(`This editor does not let agents ${what}.`);
  }

  private async readFile(session: Session, call: ClientToolCall, args: Record<string, unknown>, signal?: AbortSignal): Promise<ClientToolOutcome> {
    this.requireCapability(this.options.capabilities()?.fs?.readTextFile, 'read files');
    const path = resolveWorkspacePath(session.cwd, args.path);
    this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'in_progress', locations: [{ path }] });
    const line = positiveInt(args.line);
    const limit = positiveInt(args.limit);
    const res = await this.options.rpc.request<{ content: string }>(
      'fs/read_text_file',
      { sessionId: session.id, path, ...(line ? { line } : {}), ...(limit ? { limit } : {}) },
      { signal },
    );
    const content = typeof res?.content === 'string' ? res.content : '';
    this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', content: textContent(content || '(empty file)') });
    return { result: clip(content, MAX_RESULT_CHARS) };
  }

  private async writeFile(
    session: Session,
    call: ClientToolCall,
    args: Record<string, unknown>,
    title: string,
    kind: ToolKind,
    signal?: AbortSignal,
  ): Promise<ClientToolOutcome> {
    this.requireCapability(this.options.capabilities()?.fs?.writeTextFile, 'write files');
    const path = resolveWorkspacePath(session.cwd, args.path);
    let oldText: string | null = null;
    let newText: string;
    if (typeof args.old_text === 'string') {
      if (typeof args.new_text !== 'string') throw new Error('new_text is required with old_text.');
      this.requireCapability(this.options.capabilities()?.fs?.readTextFile, 'read files, which an old_text edit needs');
      const current = await this.options.rpc.request<{ content: string }>('fs/read_text_file', { sessionId: session.id, path }, { signal });
      oldText = typeof current?.content === 'string' ? current.content : '';
      const count = oldText.split(args.old_text).length - 1;
      if (count === 0) throw new Error(`old_text was not found in ${args.path}.`);
      if (count > 1) throw new Error(`old_text occurs ${count} times in ${args.path}; give more context so it is unique.`);
      newText = oldText.replace(args.old_text, () => String(args.new_text));
    } else if (typeof args.content === 'string') {
      newText = args.content;
      if (this.options.capabilities()?.fs?.readTextFile) {
        oldText = await this.options.rpc
          .request<{ content: string }>('fs/read_text_file', { sessionId: session.id, path }, { signal })
          .then((r) => (typeof r?.content === 'string' ? r.content : null))
          .catch(() => null); // A new file.
      }
    } else {
      throw new Error('Give either content, or old_text and new_text.');
    }
    const diff: ToolCallContent[] = [{ type: 'diff', path, oldText, newText }];
    const answer = await this.askPermission(session, { toolCallId: call.toolCallId, title, kind, rawInput: args, content: diff, locations: [{ path }] }, signal);
    if (answer === 'reject' || answer === 'cancelled') return this.declined(session, call, 'change this file');
    this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'in_progress', content: diff, locations: [{ path }] });
    await this.options.rpc.request('fs/write_text_file', { sessionId: session.id, path, content: newText }, { signal });
    this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', content: diff });
    return { result: oldText === null ? `Created ${args.path}.` : `Updated ${args.path}.` };
  }

  private async runCommand(
    session: Session,
    call: ClientToolCall,
    args: Record<string, unknown>,
    title: string,
    kind: ToolKind,
    signal?: AbortSignal,
  ): Promise<ClientToolOutcome> {
    this.requireCapability(this.options.capabilities()?.terminal, 'run commands');
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) throw new Error('A command is required.');
    // Printing the environment or a secret file is refused before anyone is asked.
    const refused = refusedCommand(command);
    if (refused) throw new Error(refused);
    const dir = args.cwd !== undefined && args.cwd !== '' ? resolveWorkspacePath(session.cwd, args.cwd) : resolve(session.cwd);
    const timeoutS = Math.min(positiveInt(args.timeout_seconds) ?? DEFAULT_COMMAND_TIMEOUT_S, MAX_COMMAND_TIMEOUT_S);
    const answer = await this.askPermission(session, { toolCallId: call.toolCallId, title, kind, rawInput: args }, signal);
    if (answer === 'reject' || answer === 'cancelled') return this.declined(session, call, 'run this command');

    const { rpc } = this.options;
    const shell = terminalCommand(command, this.options.clientInfo?.());
    const created = await rpc.request<{ terminalId: string }>(
      'terminal/create',
      { sessionId: session.id, ...shell, cwd: dir, outputByteLimit: COMMAND_OUTPUT_BYTES },
      { signal },
    );
    const terminalId = created?.terminalId;
    if (!terminalId) throw new Error('The editor did not open a terminal.');
    this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'in_progress', content: [{ type: 'terminal', terminalId }] });
    try {
      let timedOut = false;
      const exit = await Promise.race([
        rpc.request<{ exitCode?: number | null; signal?: string | null }>('terminal/wait_for_exit', { sessionId: session.id, terminalId }, { signal, timeoutMs: (timeoutS + 30) * 1000 }),
        new Promise<null>((r) => {
          const t = setTimeout(() => r(null), timeoutS * 1000);
          t.unref?.();
        }),
      ]);
      if (exit === null) {
        timedOut = true;
        await rpc.request('terminal/kill', { sessionId: session.id, terminalId }, { timeoutMs: 10_000 }).catch(() => undefined);
      }
      const out = await rpc.request<{ output: string; truncated: boolean; exitStatus?: { exitCode?: number | null; signal?: string | null } | null }>(
        'terminal/output',
        { sessionId: session.id, terminalId },
        { timeoutMs: 30_000 },
      );
      const exitCode = exit?.exitCode ?? out?.exitStatus?.exitCode ?? null;
      const sig = exit?.signal ?? out?.exitStatus?.signal ?? null;
      const status = timedOut
        ? `Timed out after ${timeoutS}s and was stopped.`
        : exitCode !== null && exitCode !== undefined
          ? `Exit code ${exitCode}.`
          : sig
            ? `Stopped by signal ${sig}.`
            : 'Finished.';
      const output = typeof out?.output === 'string' ? out.output : '';
      const result = `${status}${out?.truncated ? ' (Output truncated to its last part.)' : ''}\n${clip(output, MAX_RESULT_CHARS)}`;
      const ok = !timedOut && exitCode === 0;
      this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: ok ? 'completed' : 'failed', content: [{ type: 'terminal', terminalId }] });
      return { result };
    } finally {
      await rpc.request('terminal/release', { sessionId: session.id, terminalId }, { timeoutMs: 10_000 }).catch(() => undefined);
    }
  }

  private declined(session: Session, call: ClientToolCall, what: string): ClientToolOutcome {
    const error = `The user declined to let the agent ${what}.`;
    this.options.update(session.id, { type: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed', content: textContent(error) });
    return { error };
  }

  /**
   * Ask the user through the editor (`session/request_permission`), unless
   * they already chose "Always allow" for this kind of call in this session.
   */
  async askPermission(
    session: Session,
    toolCall: { toolCallId: string; title: string; kind: ToolKind; rawInput?: Record<string, unknown>; content?: ToolCallContent[]; locations?: Array<{ path: string }> },
    signal?: AbortSignal,
    remember: string | null = toolCall.kind,
  ): Promise<PermissionAnswer> {
    if (remember && session.alwaysAllowed.has(remember)) return 'allow';
    const res = await this.options.rpc.request<{ outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } }>(
      'session/request_permission',
      {
        sessionId: session.id,
        // No status: the call keeps the one it has (it is pending until allowed); a
        // permission prompt never moves it back.
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          ...(remember ? [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }] : []),
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      },
      { signal },
    );
    const outcome = res?.outcome;
    if (!outcome || outcome.outcome !== 'selected') return 'cancelled';
    if (outcome.optionId === 'always') {
      if (remember) session.alwaysAllowed.add(remember);
      return 'always';
    }
    return outcome.optionId === 'allow' ? 'allow' : 'reject';
  }
}

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;
}
