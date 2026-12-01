import { In } from 'typeorm';
import { ToolStatus } from '../../../entities/tool.entity';
import { UnifiedAgentHelper } from '../unified-agent.helper';

/**
 * GET /:org/:agent describes the agent to a gateway client, its tools
 * included. It lists the tools a run of the agent can use: the active
 * single tools and the active tools of its APIs, each once. It used to
 * list only the single tools, so an agent built on an imported API
 * showed none of that API's tools.
 */
describe('the unified endpoint lists the active tools an agent runs with', () => {
  function setup(find: jest.Mock) {
    const agentRepository: any = { manager: { getRepository: () => ({ find }) } };
    const runtime: any = { executionAccess: { canExecute: async () => ({ allowed: true }) } };
    const helper = new UnifiedAgentHelper(agentRepository, {} as any, {} as any, runtime, {} as any);
    jest.spyOn(helper, 'authenticate').mockResolvedValue({ id: 'k-1', userId: 'u-1' } as any);
    jest.spyOn(helper as any, 'keyReachesAgent').mockResolvedValue(true);
    return helper;
  }

  async function get(helper: UnifiedAgentHelper, agent: any) {
    const res: any = { json: jest.fn() };
    await helper.handleAgentRequest(agent, { id: 'org-1' } as any, { method: 'GET', path: '/acme/books' } as any, res, {});
    return res.json.mock.calls[0][0].data;
  }

  it('asks for the active single tools and the active tools of its APIs', async () => {
    const find = jest.fn().mockResolvedValue([
      { id: 't-1', name: 'ledger_open', description: 'Opens the ledger' },
      { id: 't-api', name: 'get_invoice', description: 'Reads an invoice', apiId: 'api-1' },
    ]);
    const agent: any = {
      id: 'a-1', name: 'Books', organizationId: 'org-1', mode: 'autonomous', status: 'active',
      toolIds: ['t-1', 't-off'], agentConfig: { apiIds: ['api-1'] },
    };

    const data = await get(setup(find), agent);

    expect(find.mock.calls[0][0].where).toEqual([
      { id: In(['t-1', 't-off']), organizationId: 'org-1', status: ToolStatus.ACTIVE },
      { apiId: In(['api-1']), organizationId: 'org-1', status: ToolStatus.ACTIVE },
    ]);
    expect(data.tools).toEqual([
      { id: 't-1', name: 'ledger_open', description: 'Opens the ledger' },
      { id: 't-api', name: 'get_invoice', description: 'Reads an invoice' },
    ]);
    expect(Object.keys(data)).toEqual(['id', 'name', 'description', 'mode', 'status', 'tools']);
  });

  it('lists a tool picked singly and through its API once', async () => {
    const find = jest.fn().mockResolvedValue([
      { id: 't-api', name: 'get_invoice', description: 'Reads an invoice' },
      { id: 't-api', name: 'get_invoice', description: 'Reads an invoice' },
    ]);
    const data = await get(setup(find), {
      id: 'a-1', organizationId: 'org-1', toolIds: ['t-api'], agentConfig: { apiIds: ['api-1'] },
    });
    expect(data.tools).toEqual([{ id: 't-api', name: 'get_invoice', description: 'Reads an invoice' }]);
  });

  it('lists an agent that has only an API by that API\'s tools', async () => {
    const find = jest.fn().mockResolvedValue([{ id: 't-api', name: 'get_invoice', description: 'Reads an invoice' }]);
    const data = await get(setup(find), { id: 'a-1', organizationId: 'org-1', toolIds: [], agentConfig: { apiIds: ['api-1'] } });
    expect(find.mock.calls[0][0].where).toEqual([{ apiId: In(['api-1']), organizationId: 'org-1', status: ToolStatus.ACTIVE }]);
    expect(data.tools).toEqual([{ id: 't-api', name: 'get_invoice', description: 'Reads an invoice' }]);
  });

  it('does not query when the agent has no tools and no APIs', async () => {
    const find = jest.fn();
    const data = await get(setup(find), { id: 'a-1', organizationId: 'org-1', toolIds: [] });
    expect(find).not.toHaveBeenCalled();
    expect(data.tools).toEqual([]);
  });
});
