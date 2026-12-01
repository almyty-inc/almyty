import { In, type FindOptionsRelations, type Repository } from 'typeorm';
import { Tool, ToolStatus } from '../../entities/tool.entity';
import type { Agent } from '../../entities/agent.entity';
import { agentApiIds } from './agent-capabilities';
import { readableToolName, type NamedTool } from '../tools/tool-readable-name';

/**
 * Which of an agent's tools are put in front of its model or run for it:
 * only active ones.
 *
 * That holds for a tool the agent was given singly (`toolIds`) as much as
 * for the tools of an API it was given (`agentConfig.apiIds`). A tool
 * someone turns off or deletes stops being offered on the next step, and a
 * workflow step that names it fails with `toolUnavailableError` instead of
 * running it. The agent keeps the id, so its page still lists the tool,
 * marked inactive. The executor refuses a tool that is not active as well;
 * this is what keeps the model from being shown one in the first place.
 */
export function isUsableTool(tool: Pick<Tool, 'status'> | null | undefined): boolean {
  return tool?.status === ToolStatus.ACTIVE;
}

type AgentToolRefs = Pick<Agent, 'organizationId' | 'toolIds' | 'agentConfig'>;

/** The find conditions for an agent's usable tools, org-scoped; empty when it has none. */
export function agentToolsWhere(agent: AgentToolRefs): any[] {
  const apiIds = agentApiIds(agent);
  const where: any[] = [];
  if (agent.toolIds?.length) where.push({ id: In(agent.toolIds), organizationId: agent.organizationId, status: ToolStatus.ACTIVE });
  if (apiIds.length) where.push({ apiId: In(apiIds), organizationId: agent.organizationId, status: ToolStatus.ACTIVE });
  return where;
}

/**
 * The tools an agent may use, read now: its single tools and every tool of
 * its APIs (including ones added later), active ones only, each once. The
 * run's scope is applied by the caller (filterExecutable, the executor).
 */
export async function loadAgentTools(
  repository: Pick<Repository<Tool>, 'find'>,
  agent: AgentToolRefs,
  relations?: FindOptionsRelations<Tool>,
): Promise<Tool[]> {
  const where = agentToolsWhere(agent);
  if (!where.length) return [];
  const rows = await repository.find({ where, ...(relations ? { relations } : {}) });
  const seen = new Set<string>();
  return rows.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

/**
 * Why a workflow step may not run this tool, in words for the person who
 * built the workflow; null when it may. `tool` is the row as read for the
 * run's organization, null when there is none.
 */
export function toolUnavailableError(tool: (NamedTool & Pick<Tool, 'status'>) | null | undefined): string | null {
  if (isUsableTool(tool)) return null;
  if (!tool) return 'The tool this step runs was deleted. Pick another tool for the step.';
  const name = `"${readableToolName(tool)}"`;
  if (tool.status === ToolStatus.DELETED) return `The tool ${name} was deleted. Pick another tool for the step.`;
  if (tool.status === ToolStatus.DRAFT) return `The tool ${name} is not turned on yet. Turn it on in Tools, or pick another tool for the step.`;
  return `The tool ${name} is turned off. Turn it back on in Tools, or pick another tool for the step.`;
}
