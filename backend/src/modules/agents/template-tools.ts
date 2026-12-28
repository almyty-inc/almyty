import type { Repository } from 'typeorm';

import { Tool, ToolExecutionMethod, ToolType } from '../../entities/tool.entity';
import type { AgentTemplate } from './agent-templates';
import { openHandoff } from '../gateways/channels/template-handoff';

/** A name not in `taken`: the name itself, or with `_2`, `_3`, ... */
export function freeToolName(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name}_${n}`;
    if (!taken(candidate)) return candidate;
  }
}

/**
 * The ids of the tools a template brings, in the caller's organization:
 * the tool this template made there before when it is still the same (same
 * name, same code), else a new JavaScript tool under a free name. Only code
 * the template itself ships is ever made into a tool.
 */
export async function toolsForTemplate(
  template: Pick<AgentTemplate, 'id' | 'tools'>,
  organizationId: string,
  userId: string,
  deps: {
    tools: Pick<Repository<Tool>, 'find'>;
    createTool: (dto: Record<string, any>, organizationId: string, userId: string) => Promise<Pick<Tool, 'id'>>;
  },
): Promise<string[]> {
  const specs = template.tools ?? [];
  if (!specs.length) return [];
  const existing = await deps.tools.find({ where: { organizationId }, select: { id: true, name: true, code: true, metadata: true } } as any);
  const ids: string[] = [];
  for (const spec of specs) {
    const same = existing.find((t) => t.name === spec.name && t.code === spec.code && t.metadata?.template === template.id);
    if (same) {
      ids.push(same.id);
      continue;
    }
    const names = new Set(existing.map((t) => t.name));
    const created = await deps.createTool(
      {
        name: freeToolName(spec.name, (candidate) => names.has(candidate)),
        description: spec.description,
        type: ToolType.FUNCTION,
        executionMethod: ToolExecutionMethod.CUSTOM,
        code: spec.code,
        parameters: spec.parameters,
        metadata: { template: template.id },
      },
      organizationId,
      userId,
    );
    ids.push(created.id);
  }
  return ids;
}

/**
 * What a try-page handoff token carries for this template
 * (gateways/channels/template-handoff.ts): the visitor's numbers, for
 * renderAgentTemplate to check against the template's declared settings.
 * Empty for a missing, foreign, changed or expired token: a bad token
 * never stops the draft from being made.
 */
export function handoffSettings(templateId: string, token: string | null | undefined): Record<string, number> {
  if (!token) return {};
  const opened = openHandoff(token);
  return opened && opened.templateId === templateId ? opened.settings : {};
}
