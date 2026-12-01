import { In } from 'typeorm';
import { ToolStatus } from '../../../entities/tool.entity';
import { UnifiedAgentHelper } from '../unified-agent.helper';

/**
 * GET /:org/:agent describes the agent to a gateway client, its tools
 * included. A tool the agent was given and that someone then turned off or
 * deleted was still listed there; only active ones are now, as on a run.
 */
describe('the unified endpoint lists only an agent\'s active tools', () => {
  it('asks for active tools only', async () => {
    const find = jest.fn().mockResolvedValue([{ id: 't-1', name: 'ledger_open', description: 'Opens the ledger' }]);
    const agentRepository: any = { manager: { getRepository: () => ({ find }) } };
    const runtime: any = { executionAccess: { canExecute: async () => ({ allowed: true }) } };
    const helper = new UnifiedAgentHelper(agentRepository, {} as any, {} as any, runtime, {} as any);
    jest.spyOn(helper, 'authenticate').mockResolvedValue({ id: 'k-1', userId: 'u-1' } as any);
    jest.spyOn(helper as any, 'keyReachesAgent').mockResolvedValue(true);
    const agent: any = { id: 'a-1', name: 'Books', organizationId: 'org-1', toolIds: ['t-1', 't-off'], mode: 'autonomous' };
    const res: any = { json: jest.fn() };

    await helper.handleAgentRequest(agent, { id: 'org-1' } as any, { method: 'GET', path: '/acme/books' } as any, res, {});

    expect(find.mock.calls[0][0].where).toEqual({ id: In(['t-1', 't-off']), organizationId: 'org-1', status: ToolStatus.ACTIVE });
    expect(res.json.mock.calls[0][0].data.tools).toEqual([{ id: 't-1', name: 'ledger_open', description: 'Opens the ledger' }]);
  });
});
