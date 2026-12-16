import { ToolStatsHelper } from '../tool-stats.helper';
import { GatewayTool } from '../../../entities/gateway-tool.entity';
import { Tool } from '../../../entities/tool.entity';

/**
 * A gateway's per-tool usage count.
 *
 * `gateway_tools.usageCount` had a column, an index, a sort option and a
 * stats endpoint reading it, and nothing ever wrote it: after MCP Inspector
 * called a tool through a gateway, the gateway totals and Analytics counted
 * the call while the gateway's count for that tool stayed 0. Recording a
 * tool execution that came through a gateway now bumps it.
 */
describe('ToolStatsHelper.recordExecution — gateway per-tool usage', () => {
  type Update = { target: any; set: Record<string, any>; where: string; params: any };
  let updates: Update[];
  let helper: ToolStatsHelper;

  const qb = () => {
    const u: Partial<Update> = {};
    const q: any = {
      update: (target: any) => ((u.target = target), q),
      set: (set: any) => ((u.set = set), q),
      where: (where: string, params: any) => ((u.where = where), (u.params = params), q),
      execute: async () => {
        updates.push(u as Update);
        return { affected: 1 };
      },
    };
    return q;
  };

  const tool = { id: 'tool-npm', name: 'npm_get_package_latest' } as any;
  const result = { success: true, data: { version: '1.0.0' } } as any;
  const meta = { cached: false, executionTime: 40, retryCount: 0 };

  beforeEach(() => {
    updates = [];
    const toolRepository: any = { createQueryBuilder: jest.fn(qb), manager: { createQueryBuilder: jest.fn(qb) } };
    helper = new ToolStatsHelper(
      toolRepository,
      { create: jest.fn((v) => v), save: jest.fn().mockResolvedValue({}) } as any,
      { logToolExecution: jest.fn() } as any,
    );
    jest.spyOn((helper as any).logger, 'error').mockImplementation(() => undefined);
  });

  it('adds one to the gateway tool a tools/call came through', async () => {
    await helper.recordExecution(tool, {}, result, { userId: 'u1', organizationId: 'org-1', gatewayId: 'gw-a99ce37b' }, meta);

    const gatewayUpdate = updates.find((u) => u.target === GatewayTool);
    expect(gatewayUpdate).toBeDefined();
    expect(gatewayUpdate!.params).toEqual({ gatewayId: 'gw-a99ce37b', toolId: 'tool-npm' });
    expect(gatewayUpdate!.where).toContain('"gatewayId" = :gatewayId');
    expect(gatewayUpdate!.where).toContain('"toolId" = :toolId');
    // Atomic in SQL, so two concurrent calls cannot lose one.
    expect(gatewayUpdate!.set.usageCount()).toBe('"usageCount" + 1');
    expect(gatewayUpdate!.set.lastUsedAt).toBeInstanceOf(Date);
    // A use is not a configuration change.
    expect(gatewayUpdate!.set.updatedAt()).toBe('"updatedAt"');
    // The tool's own stats are still bumped as before.
    expect(updates.some((u) => u.target === Tool)).toBe(true);
  });

  it('counts each call', async () => {
    for (let i = 0; i < 3; i++) {
      await helper.recordExecution(tool, {}, result, { userId: 'u1', organizationId: 'org-1', gatewayId: 'gw-1' }, meta);
    }
    expect(updates.filter((u) => u.target === GatewayTool)).toHaveLength(3);
  });

  it('leaves gateway counts alone for a call that came through no gateway', async () => {
    await helper.recordExecution(tool, {}, result, { userId: 'u1', organizationId: 'org-1' }, meta);
    expect(updates.some((u) => u.target === GatewayTool)).toBe(false);
  });
});
