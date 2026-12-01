import { In } from 'typeorm';
import { ToolStatus } from '../../../entities/tool.entity';
import { agentToolsWhere, isUsableTool, loadAgentTools, toolUnavailableError } from '../agent-tool-scope';

/**
 * An agent's tools reach its model only while they are active, whether it
 * was given the tool singly (toolIds) or through a whole API (apiIds).
 * Before, a single tool someone turned off or deleted was still described
 * to the model on every step; only an API's tools were filtered.
 */
describe('agent-tool-scope', () => {
  const agent = { organizationId: 'org-1', toolIds: ['t-1', 't-2'], agentConfig: { apiIds: ['api-1'] } } as any;

  it('asks for active tools only, for single tools and for an API\'s tools alike', () => {
    expect(agentToolsWhere(agent)).toEqual([
      { id: In(['t-1', 't-2']), organizationId: 'org-1', status: ToolStatus.ACTIVE },
      { apiId: In(['api-1']), organizationId: 'org-1', status: ToolStatus.ACTIVE },
    ]);
  });

  it('asks for nothing when the agent has no tools', () => {
    expect(agentToolsWhere({ organizationId: 'o', toolIds: [], agentConfig: {} } as any)).toEqual([]);
  });

  it('loads each tool once, with the relations asked for', async () => {
    const find = jest.fn().mockResolvedValue([{ id: 't-1' }, { id: 't-1' }, { id: 't-3' }]);
    const tools = await loadAgentTools({ find } as any, agent, { api: true });
    expect(tools.map((t) => t.id)).toEqual(['t-1', 't-3']);
    expect(find).toHaveBeenCalledWith({ where: agentToolsWhere(agent), relations: { api: true } });
  });

  it('does not query when the agent has no tools', async () => {
    const find = jest.fn();
    expect(await loadAgentTools({ find } as any, { organizationId: 'o', toolIds: [] } as any)).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it.each([
    [ToolStatus.ACTIVE, true],
    [ToolStatus.INACTIVE, false],
    [ToolStatus.DELETED, false],
    [ToolStatus.DRAFT, false],
    [ToolStatus.DEPRECATED, false],
  ])('a %s tool is usable: %s', (status, usable) => {
    expect(isUsableTool({ status })).toBe(usable);
  });

  describe('toolUnavailableError', () => {
    const named = (status: ToolStatus) => ({ name: 'payouts_check', description: null, status });

    it('lets an active tool run', () => {
      expect(toolUnavailableError(named(ToolStatus.ACTIVE))).toBeNull();
    });

    it('says a tool someone turned off is turned off', () => {
      expect(toolUnavailableError(named(ToolStatus.INACTIVE))).toBe(
        'The tool "Payouts check" is turned off. Turn it back on in Tools, or pick another tool for the step.',
      );
    });

    it('says a deleted tool was deleted, with or without its row', () => {
      expect(toolUnavailableError(named(ToolStatus.DELETED))).toBe(
        'The tool "Payouts check" was deleted. Pick another tool for the step.',
      );
      expect(toolUnavailableError(null)).toBe('The tool this step runs was deleted. Pick another tool for the step.');
    });

    it('says a draft tool is not turned on yet', () => {
      expect(toolUnavailableError(named(ToolStatus.DRAFT))).toBe(
        'The tool "Payouts check" is not turned on yet. Turn it on in Tools, or pick another tool for the step.',
      );
    });
  });
});
