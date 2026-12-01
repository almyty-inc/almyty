import { ToolStatus } from '../../../entities/tool.entity';
import { CodeModeService } from '../code-mode.service';

/**
 * A workflow Code step's script sees the agent's tools as its scope. A tool
 * the agent was given singly and that someone then turned off or deleted
 * was still in that scope (only an API's tools were filtered), so a script
 * could still find it by name.
 */
describe('CodeModeService.agentScope', () => {
  function service(rows: any[]) {
    const find = jest.fn().mockResolvedValue(rows);
    const svc = Object.create(CodeModeService.prototype) as CodeModeService;
    (svc as any).executions = { manager: { getRepository: () => ({ find }) } };
    return { svc, find };
  }

  it('asks for active tools only, single ones and an API\'s alike', async () => {
    const { svc, find } = service([{ id: 't-1' }]);
    await svc.agentScope({ organizationId: 'org-1', toolIds: ['t-1'], agentConfig: { apiIds: ['api-1'] } } as any);
    const [{ where, relations }] = find.mock.calls[0];
    expect(where).toHaveLength(2);
    for (const condition of where) {
      expect(condition.status).toBe(ToolStatus.ACTIVE);
      expect(condition.organizationId).toBe('org-1');
    }
    expect(relations).toEqual({ api: true, outputSchema: true });
  });

  it('is empty, without a query, for an agent with no tools', async () => {
    const { svc, find } = service([]);
    expect(await svc.agentScope({ organizationId: 'o', toolIds: [] } as any)).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });
});
