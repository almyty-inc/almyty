import type { Agent } from '../../entities/agent.entity';
import type { AgentRun } from '../../entities/agent-run.entity';
import { isSideEffect, toolClass, type ClassifiableTool } from '../tools/tool-side-effect';
import { GUARDED_RUNNER_METHODS, READ_ONLY_RUNNER_METHODS, READ_ONLY_SHELL_NOTE } from '../runner/read-only-shell';

/**
 * A read-only run: an explorer's own run in Explore, extract, patch
 * (AutonomousStrategyRunner.exploreAndExtract starts it with
 * `metadata.readOnly`). It looks around and reports; it changes nothing.
 * Only the patch phase, the main role's own loop, holds tools that write.
 *
 * What a read-only run is given:
 *  - of the agent's tools, only those whose side-effect class is `read`
 *    (tools/tool-side-effect.ts), plus the runner methods that only report
 *    on the machine (`runner.info`, `agent.list`), plus a runner's
 *    `shell.exec` behind the read-only command policy
 *    (runner/read-only-shell.ts). The runner has no read-only mode and no
 *    read-only checkout, so that policy is the guard: every call carries
 *    `readOnly` and ToolExecutorService refuses, before dispatch, any
 *    command that is not a read (`git push`, `>`, `tee`, `$(...)`, ...).
 *    The shell's description tells the model what it may run.
 *  - of the built-ins, only `wait` (a hosted machine waking sleeps the run
 *    through it). No ask_user or request_approval: an explorer has no person
 *    to ask, its parent does. No memory writes, no agents created, called or
 *    invoked, no code mode (a script could reach a write tool through the
 *    broker), no discovery mode.
 * The tools it is not given are not described to its model, and a call to
 * one by name is refused like any tool the run does not hold.
 */

export { READ_ONLY_RUNNER_METHODS };

/** The built-ins a read-only run may call. */
export const READ_ONLY_BUILT_INS: ReadonlySet<string> = new Set(['wait']);

/** Every built-in a read-only run is refused (agent-builtin-tools.helper.ts, the memory tools). */
const WRITING_BUILT_INS: ReadonlySet<string> = new Set(['ask_user', 'request_approval', 'store_memory', 'forget_memory', 'create_agent', 'invoke_agent']);

type ReadableTool = ClassifiableTool & { description?: string | null; runnerConfig?: { method?: string | null } | null };

/** Whether this run may only read. */
export function isReadOnlyRun(run: Pick<AgentRun, 'metadata'> | null | undefined): boolean {
  return run?.metadata?.readOnly === true;
}

/**
 * An explorer's tool-call cap (`metadata.toolCallCap`, set by
 * exploreAndExtract from the agent's `models.explorerToolCalls`), or null
 * for any other run. Told to the model in its brief, and held here: the
 * filmed GLM explorer was told "at most 8" and made 12.
 */
export function explorerToolCap(run: Pick<AgentRun, 'metadata'> | null | undefined): number | null {
  if (!isReadOnlyRun(run)) return null;
  const cap = Number(run?.metadata?.toolCallCap);
  return Number.isInteger(cap) && cap > 0 ? cap : null;
}

/**
 * Whether an explorer has made all the tool calls its cap allows. From then
 * on its calls are refused and its steps offer no tools, so its next answer
 * is its report, made from what it found.
 */
export function explorerCapReached(run: Pick<AgentRun, 'metadata' | 'toolCallCount'> | null | undefined): boolean {
  const cap = explorerToolCap(run);
  return cap !== null && (run?.toolCallCount ?? 0) >= cap;
}

/**
 * Whether a read-only run holds this tool: its side-effect class is read, or
 * it is a runner method that only reports, or a runner shell (held behind
 * the read-only command policy).
 */
export function isReadOnlyTool(tool: ReadableTool): boolean {
  const method = tool.runnerConfig?.method;
  if (method) return READ_ONLY_RUNNER_METHODS.has(method) || GUARDED_RUNNER_METHODS.has(method);
  const sideEffect = isSideEffect(tool.sideEffect) ? tool.sideEffect : toolClass(tool).sideEffect;
  return sideEffect === 'read';
}

/** Whether this tool is a runner shell a read-only run holds only behind the command policy. */
export function isGuardedShell(tool: Pick<ReadableTool, 'runnerConfig'>): boolean {
  const method = tool.runnerConfig?.method;
  return !!method && GUARDED_RUNNER_METHODS.has(method);
}

/**
 * The tools a read-only run is given. A shell comes as a copy whose
 * description says it only runs read commands, so the model knows before
 * its first call; the tool row is not changed.
 */
export function readOnlyTools<T extends ReadableTool>(tools: T[]): T[] {
  return tools.filter(isReadOnlyTool).map((tool) => {
    if (!isGuardedShell(tool)) return tool;
    const copy = Object.assign(Object.create(Object.getPrototypeOf(tool)), tool) as T;
    copy.description = [tool.description, READ_ONLY_SHELL_NOTE].filter(Boolean).join('\n\n');
    return copy;
  });
}

/**
 * Why explorers would have nothing to look with, or null: the agent's work
 * mode has explorer roles, and none of its tools is one a read-only run
 * holds (no read-class tool, no reporting runner method, no runner shell).
 * Said when the agent is saved and on the Work mode card; not a refusal.
 */
export function explorersWithoutReadTools(
  agent: { models?: { strategy?: string; roles?: Array<{ purpose?: string }> } | null },
  tools: ReadableTool[],
): string | null {
  const models = agent.models;
  if (models?.strategy !== 'explore_extract_patch') return null;
  if (!models.roles?.some((r) => r.purpose === 'explorer')) return null;
  if (tools.some(isReadOnlyTool)) return null;
  return 'The explorers have no tools they can read with: explorers only get tools that read (lookups, a runner shell limited to read commands). Add one, or they report nothing and the run still pays for them.';
}

/**
 * The agent as a read-only run sees it: no memory, no agents to create or
 * call, direct tool mode, and `agentConfig.readOnly` set so the tool
 * definitions leave out every built-in but wait. A copy; the agent row is
 * not changed.
 */
export function readOnlyAgent<A extends Pick<Agent, 'agentConfig' | 'memoryConfig'>>(agent: A): A {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(agent)), agent) as A;
  copy.agentConfig = {
    ...(agent.agentConfig ?? {}),
    readOnly: true,
    canCreateAgents: false,
    canCallAgents: false,
    callableAgentIds: [],
    toolMode: 'direct',
    pinnedToolIds: [],
  } as A['agentConfig'];
  if (agent.memoryConfig) copy.memoryConfig = { ...agent.memoryConfig, enabled: false } as A['memoryConfig'];
  return copy;
}

/** Why a read-only run may not call this built-in, or null when it may (or the name is not a built-in). */
export function readOnlyBuiltInRefusal(run: Pick<AgentRun, 'metadata'>, toolName: string): string | null {
  if (!isReadOnlyRun(run) || READ_ONLY_BUILT_INS.has(toolName) || !WRITING_BUILT_INS.has(toolName)) return null;
  return `${toolName} is not available while exploring: this run only reads and reports what it found.`;
}
