import type { Agent } from '../../entities/agent.entity';
import type { AgentRun } from '../../entities/agent-run.entity';
import { isSideEffect, toolClass, type ClassifiableTool } from '../tools/tool-side-effect';

/**
 * A read-only run: an explorer's own run in Explore, extract, patch
 * (AutonomousStrategyRunner.exploreAndExtract starts it with
 * `metadata.readOnly`). It looks around and reports; it changes nothing.
 * Only the patch phase, the main role's own loop, holds tools that write.
 *
 * What a read-only run is given:
 *  - of the agent's tools, only those whose side-effect class is `read`
 *    (tools/tool-side-effect.ts), plus the runner methods that only report
 *    on the machine (`runner.info`, `agent.list`). A runner's `shell.exec`
 *    can run anything and the runner has no read-only mode, so it is left
 *    out: a shell that can `git push` is not a read tool.
 *  - of the built-ins, only `wait` (a hosted machine waking sleeps the run
 *    through it). No ask_user or request_approval: an explorer has no person
 *    to ask, its parent does. No memory writes, no agents created, called or
 *    invoked, no code mode (a script could reach a write tool through the
 *    broker), no discovery mode.
 * The tools it is not given are not described to its model, and a call to
 * one by name is refused like any tool the run does not hold.
 */

/** Runner methods that only report on the runner; every other runner method can change the machine. */
export const READ_ONLY_RUNNER_METHODS: ReadonlySet<string> = new Set(['runner.info', 'agent.list']);

/** The built-ins a read-only run may call. */
export const READ_ONLY_BUILT_INS: ReadonlySet<string> = new Set(['wait']);

/** Every built-in a read-only run is refused (agent-builtin-tools.helper.ts, the memory tools). */
const WRITING_BUILT_INS: ReadonlySet<string> = new Set(['ask_user', 'request_approval', 'store_memory', 'create_agent', 'invoke_agent']);

/** Whether this run may only read. */
export function isReadOnlyRun(run: Pick<AgentRun, 'metadata'> | null | undefined): boolean {
  return run?.metadata?.readOnly === true;
}

/** Whether a tool only reads: its side-effect class, or a runner method that only reports. */
export function isReadOnlyTool(tool: ClassifiableTool & { runnerConfig?: { method?: string | null } | null }): boolean {
  const method = tool.runnerConfig?.method;
  if (method) return READ_ONLY_RUNNER_METHODS.has(method);
  const sideEffect = isSideEffect(tool.sideEffect) ? tool.sideEffect : toolClass(tool).sideEffect;
  return sideEffect === 'read';
}

/** The tools a read-only run is given. */
export function readOnlyTools<T extends ClassifiableTool & { runnerConfig?: { method?: string | null } | null }>(tools: T[]): T[] {
  return tools.filter(isReadOnlyTool);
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
