import { BadRequestException } from '@nestjs/common';
import type { AgentRun } from '../../entities/agent-run.entity';

/**
 * Client tools: tools a run is started with that its caller runs, not the
 * server. The ACP server (packages/acp-server) declares the editor's file
 * and terminal tools this way, so an agent works on the files on the
 * user's machine through their editor.
 *
 * The caller declares them on POST /agents/:id/runs (`clientTools`); they
 * are kept on the run (`metadata.clientTools`) and offered to the model
 * with the agent's own tools. When the model calls one, the step records
 * the call, the run waits (`waiting_client_tool`) with the call on
 * `workingMemory.pendingClientToolCalls`, and `client_tool.requested` goes
 * out on the run's stream. The caller runs it and posts the outcome to
 * POST /agents/:id/runs/:runId/client-tool-results (ClientToolsService),
 * which writes it as the call's result and resumes the run once no call
 * is left. A call nobody answers within CLIENT_TOOL_TIMEOUT_MS fails with
 * a message the model reads, and the run goes on.
 */

/** A tool the caller runs, as declared on the run. */
export interface ClientToolSpec {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

/** A client tool call the run waits on. */
export interface PendingClientToolCall {
  toolCallId: string;
  toolName: string;
  parameters: Record<string, any>;
  /** ISO 8601: when the run started waiting on it. */
  requestedAt: string;
}

/** Client tool names: a namespace of their own, so none can stand in for a built-in or one of the agent's tools. */
export const CLIENT_TOOL_NAME = /^editor_[a-z][a-z0-9_]{0,40}$/;
/** At most this many client tools per run. */
export const MAX_CLIENT_TOOLS = 16;
const MAX_DESCRIPTION = 2_000;
const MAX_SCHEMA_CHARS = 8_000;

/** How long a client tool call may wait for its outcome: CLIENT_TOOL_TIMEOUT_MS, default 15 minutes. */
export function clientToolTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CLIENT_TOOL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 15 * 60_000;
}

/**
 * The client tools a run-start request declares, checked: a list of
 * `{ name, description, parameters }` with names in the `editor_` space
 * and an object JSON schema each. Nothing declared: an empty list. A
 * malformed declaration is refused (400), never half taken.
 */
export function normalizeClientTools(raw: unknown): ClientToolSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('clientTools must be a list of { name, description, parameters }');
  if (raw.length > MAX_CLIENT_TOOLS) throw new BadRequestException(`At most ${MAX_CLIENT_TOOLS} clientTools per run`);
  const seen = new Set<string>();
  return raw.map((t: any, i: number) => {
    const where = `clientTools[${i}]`;
    if (!t || typeof t !== 'object') throw new BadRequestException(`${where} must be an object`);
    if (typeof t.name !== 'string' || !CLIENT_TOOL_NAME.test(t.name)) {
      throw new BadRequestException(`${where}.name must match ${CLIENT_TOOL_NAME.source} (for example editor_read_file)`);
    }
    if (seen.has(t.name)) throw new BadRequestException(`${where}.name ${t.name} is declared twice`);
    seen.add(t.name);
    if (typeof t.description !== 'string' || !t.description.trim()) throw new BadRequestException(`${where}.description is required`);
    const parameters = t.parameters ?? { type: 'object', properties: {} };
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) || parameters.type !== 'object') {
      throw new BadRequestException(`${where}.parameters must be a JSON schema of type object`);
    }
    if (JSON.stringify(parameters).length > MAX_SCHEMA_CHARS) throw new BadRequestException(`${where}.parameters is too large`);
    return { name: t.name, description: t.description.trim().slice(0, MAX_DESCRIPTION), parameters };
  });
}

/**
 * The client tools that only read in the caller's editor. An explorer (a
 * read-only run, read-only-run.ts) is given only these of its parent's:
 * never editor_write_file or editor_run_command.
 */
export const READ_ONLY_CLIENT_TOOLS: ReadonlySet<string> = new Set(['editor_read_file']);

/** The client tools a read-only run may hold, of `tools`. */
export function readOnlyClientTools(tools: ClientToolSpec[]): ClientToolSpec[] {
  return tools.filter((t) => READ_ONLY_CLIENT_TOOLS.has(t.name));
}

/**
 * The client tools a strategy's child run is started with: its parent's,
 * so the explorers and teammates of a run started from an editor work on
 * the same files; only the read ones for a read-only child.
 */
export function childClientTools(parent: Pick<AgentRun, 'metadata'>, readOnly: boolean): ClientToolSpec[] {
  const tools = clientToolsOf(parent);
  return readOnly ? readOnlyClientTools(tools) : tools;
}

/** The client tools declared on a run (only the read ones on a read-only run, whatever its metadata lists). */
export function clientToolsOf(run: Pick<AgentRun, 'metadata'>): ClientToolSpec[] {
  const tools = run.metadata?.clientTools;
  const declared: ClientToolSpec[] = Array.isArray(tools) ? tools.filter((t: any) => t && typeof t.name === 'string') : [];
  return run.metadata?.readOnly === true ? readOnlyClientTools(declared) : declared;
}

/** Whether a tool call names one of the run's client tools. */
export function isClientToolCall(run: Pick<AgentRun, 'metadata'>, name: string): boolean {
  return clientToolsOf(run).some((t) => t.name === name);
}

/** The model's definitions of the run's client tools, beside the agent's own. */
export function clientToolDefinitions(run: Pick<AgentRun, 'metadata'>): Array<{ name: string; description: string; parameters: Record<string, any> }> {
  return clientToolsOf(run).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}

/** The client tool calls a run waits on. */
export function pendingClientToolCalls(run: Pick<AgentRun, 'workingMemory'>): PendingClientToolCall[] {
  const calls = run.workingMemory?.pendingClientToolCalls;
  return Array.isArray(calls) ? calls : [];
}

/** A client tool call as the run's steps record it: run in the caller's editor. */
export function clientToolStep(call: PendingClientToolCall, outcome: { result?: string; error?: string }, now = new Date()) {
  return {
    type: 'tool_call',
    input: { tool: call.toolName, parameters: call.parameters, ranIn: 'editor' as const },
    output: outcome.error ? undefined : outcome.result ?? '',
    duration: Math.max(0, now.getTime() - (Date.parse(call.requestedAt) || now.getTime())),
    timestamp: now.toISOString(),
    ...(outcome.error ? { error: outcome.error } : {}),
  };
}

/**
 * The editor workspace a run with client tools works in, as the ACP server
 * sends it (`workspace: { name }`): a folder's name only. Whatever the
 * caller sends, a path is cut to its last part, so no absolute local path
 * is ever kept on the run. Null when there is none.
 */
export function workspaceOf(raw: unknown): { name: string } | null {
  const name = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).name : undefined;
  if (typeof name !== 'string') return null;
  const last = name.split(/[\\/]/).filter(Boolean).pop()?.trim().slice(0, 100);
  return last ? { name: last } : null;
}

/**
 * What the model is told about the editor a run's client tools run in:
 * that the user works there, in which workspace, and that paths are
 * relative to it. Kept out of the user's message, so the run's input is
 * what the user typed. Null for a run without client tools.
 */
export function editorContextNote(run: Pick<AgentRun, 'metadata'>): string | null {
  const tools = clientToolsOf(run);
  if (!tools.length) return null;
  const workspace = workspaceOf(run.metadata?.workspace);
  return (
    `[EDITOR]\nThe user is in their editor${workspace ? `, in the workspace "${workspace.name}"` : ''}. ` +
    `Use the editor tools (${tools.map((t) => t.name).join(', ')}) to read and change its files and run commands there; ` +
    'paths are relative to the workspace root.'
  );
}
