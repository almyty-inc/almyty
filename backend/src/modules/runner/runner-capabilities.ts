/**
 * The methods a runner publishes as tools (RunnerCapabilityPublisher):
 * `runner.<name>.<method>` for a self-hosted runner and
 * `env.<name>.<method>` for a hosted environment. Plain data, so the tool
 * executor can read a capability's declaration without importing the
 * publisher.
 */
export interface CapabilityDef {
  method: string;
  /** What the method does, as a self-hosted runner's tool describes it. */
  description: string;
  /**
   * The same for a hosted environment's tool, `{env}` standing for the
   * environment's name: the call runs there, not on any runner host
   * (hostedCapabilityDescription).
   */
  hostedDescription: string;
  requiresWorkspace: boolean;
  parameters: Record<string, unknown>;
  /**
   * Inputs that ARE the command or code the method runs. The pattern checks
   * for command and SQL injection and for path traversal skip them
   * (tools/tool-executable-inputs.ts): running a command is the method's
   * purpose, a `../` inside one is not a path the backend resolves (the
   * shell could `cd ..` as easily), and what guards it is the runner's
   * sandbox, its binary and deny policies, and ask-first approvals.
   */
  executableInputs?: string[];
  /**
   * Inputs handed to what runs as data, never interpreted by a shell: a
   * command's standard input. Skipped by the same checks as executable
   * inputs; a file written through stdin may hold backticks, `$(...)` or
   * `../` as text.
   */
  dataInputs?: string[];
  /**
   * Inputs that are a path relative to the workspace root. The generic
   * path-traversal pattern skips them; instead the tool executor refuses a
   * value that resolves outside the root (`../..`), which is the traversal
   * that matters. `repo/../docs` stays inside and passes.
   */
  workspacePathInputs?: string[];
}

export const RUNNER_CAPABILITIES: CapabilityDef[] = [
  {
    method: 'runner.info',
    description: 'Return runtime info (OS, arch, node version, installed binaries) for the runner host.',
    hostedDescription: 'Return runtime info (OS, arch, node version, installed binaries) for your workspace on the hosted environment {env}.',
    requiresWorkspace: false,
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    method: 'agent.list',
    description: 'List the coding-agent CLIs this runner can drive (claude, codex, gemini, cursor, copilot, …), with each platform\'s provider family, auth/config levers, MCP support, and resume mechanism.',
    hostedDescription: 'List the coding-agent CLIs the hosted environment {env} can drive (claude, codex, gemini, cursor, copilot, …), with each platform\'s provider family, auth/config levers, MCP support, and resume mechanism.',
    requiresWorkspace: false,
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    method: 'shell.exec',
    description: 'Execute a one-shot shell command on the runner host. Captures stdout/stderr and exit code. Workspace-scoped.',
    hostedDescription: 'Execute a one-shot shell command in your own workspace on the hosted environment {env}. Captures stdout/stderr and exit code.',
    requiresWorkspace: true,
    executableInputs: ['command'],
    dataInputs: ['input'],
    workspacePathInputs: ['cwd'],
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to run. Interpreted by the runner\'s default shell.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory relative to the workspace root. Defaults to the cloned repository on a hosted environment with one, else the workspace root.',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Extra environment variables for this invocation.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          description: 'Hard timeout in milliseconds. The runner kills the process if exceeded.',
        },
        input: {
          type: 'string',
          description: 'Text written to the command\'s standard input. Without it standard input is closed, so a command that reads it sees end-of-input instead of waiting.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
];

/** What a hosted environment's tool for `cap` says it does: where it runs is the environment, by name. */
export function hostedCapabilityDescription(cap: Pick<CapabilityDef, 'hostedDescription'>, envName: string): string {
  return cap.hostedDescription.split('{env}').join(envName);
}

/** The inputs of a runner method that are the command it runs (none for an unknown method). */
export function runnerExecutableInputs(method: string | null | undefined): string[] {
  return RUNNER_CAPABILITIES.find((cap) => cap.method === method)?.executableInputs ?? [];
}

/** The inputs of a runner method that are data handed to what runs (stdin). */
export function runnerDataInputs(method: string | null | undefined): string[] {
  return RUNNER_CAPABILITIES.find((cap) => cap.method === method)?.dataInputs ?? [];
}

/** The inputs of a runner method that are a path relative to the workspace root. */
export function runnerWorkspacePathInputs(method: string | null | undefined): string[] {
  return RUNNER_CAPABILITIES.find((cap) => cap.method === method)?.workspacePathInputs ?? [];
}

/**
 * Whether a path relative to the workspace root resolves outside it:
 * `..`, `../x`, `a/../../x`, and the same with backslashes. An absolute
 * path is left to the runner, which holds it to its allowedCwdRoots.
 */
export function escapesWorkspace(path: string): boolean {
  const parts = path.replace(/\\/g, '/').split('/');
  if (parts[0] === '') return false;
  let depth = 0;
  for (const part of parts) {
    if (part === '..') depth--;
    else if (part !== '' && part !== '.') depth++;
    if (depth < 0) return true;
  }
  return false;
}

/** The longest a single runner call is waited for: a command's own timeoutMs is honoured up to this. */
export const MAX_RUNNER_CALL_WAIT_MS = 60 * 60_000;
/** Time for a command's answer to come back after the runner stops it at its own timeout. */
const RUNNER_ANSWER_GRACE_MS = 10_000;

/**
 * How long to wait for a runner call. The tool's own timeout wins. Without
 * one, a call that sets its own hard timeout (shell.exec's `timeoutMs`) is
 * waited for that long plus time for the answer to arrive: the runner
 * stops the command then, and the answer says so. Otherwise undefined, the
 * dispatch default. Waiting only the 30-second default while the command
 * was allowed ten minutes reported a coding assistant still at work as a
 * runner that did not answer.
 */
export function runnerCallWait(configured: number | undefined, params: unknown): number | undefined {
  if (typeof configured === 'number' && configured > 0) return configured;
  const own = (params as { timeoutMs?: unknown } | null)?.timeoutMs;
  if (typeof own !== 'number' || !Number.isFinite(own) || own <= 0) return undefined;
  return Math.min(own, MAX_RUNNER_CALL_WAIT_MS) + RUNNER_ANSWER_GRACE_MS;
}
