import { ApisToolGeneratorHelper } from '../apis-tool-generator.helper';
import { ToolsService } from '../../tools/tools.service';
import { Tool, ToolStatus } from '../../../entities/tool.entity';
import { Organization } from '../../../entities/organization.entity';
import { fakeManager, fakeRepository, FakeRepository } from '../../../test/fake-repository';

/**
 * A tool's name is what agents, gateways and skills call it by. It is
 * derived from its API's name once, when the tool is first made.
 *
 * Staging: "Northwind Help Center" was renamed "... (Haiku take)" and a
 * second API took the old name. Generation matched tools by the name it
 * computed from the API's current name, so
 *  - regenerating the renamed API made a second set of tools under the new
 *    name next to the old ones, and
 *  - importing the new API "updated" the renamed API's tools in place:
 *    they moved under the new API, and every agent using them now called it.
 * The tools of a staging run were renamed by hand to dodge the second.
 */
describe('tool names when an API is renamed', () => {
  const ORG = 'org-1';
  const op = (id: string, apiId: string, operationId: string) =>
    ({ id, apiId, name: operationId, operationId, method: 'GET', endpoint: `/${operationId}`, description: `Do ${operationId}`, isActive: true }) as any;

  let tools: FakeRepository<Tool>;
  let apis: Record<string, any>;
  let helper: ApisToolGeneratorHelper;

  beforeEach(() => {
    tools = fakeRepository<Tool>({ idPrefix: 'tool', make: () => new Tool() });
    const organizations = fakeRepository<Organization>([{ id: ORG, settings: {} } as any]);
    const manager = fakeManager([
      [Tool, tools],
      [Organization, organizations],
    ]);
    apis = {};
    const toolsService = {
      findByName: ToolsService.prototype.findByName.bind({ toolRepository: tools }),
      buildFromOperation: jest.fn(async (operation: any, opts: any) =>
        Object.assign(new Tool(), {
          name: opts.name,
          description: opts.description,
          organizationId: ORG,
          status: ToolStatus.ACTIVE,
          generated: true,
          operationId: operation.id,
          apiId: operation.apiId,
        }),
      ),
      prepareUpdateFromOperation: jest.fn(async (existing: Tool, operation: any, opts: any) =>
        // As the real one: the tool follows the operation it is regenerated from.
        Object.assign(existing, { description: opts.description, operationId: operation.id, apiId: operation.apiId }),
      ),
      createToolVersion: jest.fn(async () => undefined),
    };
    const apiRepository = { findOne: jest.fn(async ({ where }: any) => apis[where.id]), manager } as any;
    helper = new ApisToolGeneratorHelper(apiRepository, toolsService as any, {} as any);
  });

  const live = () => tools.rows().filter((t) => t.status !== ToolStatus.DELETED);

  it('regenerating a renamed API updates its tools under the names they have', async () => {
    const search = op('op-search', 'api-old', 'searchArticles');
    apis['api-old'] = { id: 'api-old', name: 'Northwind Help Center', organizationId: ORG };
    await helper.generateToolsFromApi('api-old', ORG, [search]);
    const [made] = live();
    expect(made.name).toBe('northwind_help_center_search_articles');

    apis['api-old'].name = 'Northwind Help Center (Haiku take)';
    const result = await helper.generateToolsFromApi('api-old', ORG, [search]);

    expect(live()).toHaveLength(1);
    expect(live()[0]).toMatchObject({ id: made.id, name: 'northwind_help_center_search_articles', apiId: 'api-old' });
    expect(result.tools.map((t) => t.name)).toEqual(['northwind_help_center_search_articles']);
  });

  it("a new API under the old name never takes over the renamed API's tools", async () => {
    apis['api-old'] = { id: 'api-old', name: 'Northwind Help Center', organizationId: ORG };
    await helper.generateToolsFromApi('api-old', ORG, [op('op-old', 'api-old', 'searchArticles')]);
    const old = live()[0];
    apis['api-old'].name = 'Northwind Help Center (Haiku take)';

    apis['api-new'] = { id: 'api-new', name: 'Northwind Help Center', organizationId: ORG };
    await helper.generateToolsFromApi('api-new', ORG, [op('op-new', 'api-new', 'searchArticles')]);

    // The renamed API's tool is as it was: same id, same name, same API.
    expect(tools.row(old.id)).toMatchObject({ name: 'northwind_help_center_search_articles', apiId: 'api-old', operationId: 'op-old' });
    // The new API has its own tool, under a name of its own.
    const mine = live().filter((t) => t.apiId === 'api-new');
    expect(mine).toHaveLength(1);
    expect(mine[0].name).toMatch(/^northwind_help_center_search_articles_[0-9a-f]{6}$/);
    expect(mine[0].name).toBe(helper.distinctToolName('northwind_help_center_search_articles', 'api-new'));

    // And keeps it: regenerating the new API updates the same tool.
    await helper.generateToolsFromApi('api-new', ORG, [op('op-new', 'api-new', 'searchArticles')]);
    expect(live().filter((t) => t.apiId === 'api-new').map((t) => t.id)).toEqual([mine[0].id]);
    expect(live()).toHaveLength(2);
  });

  it('a distinct name stays within the 64-character limit', () => {
    const long = 'a'.repeat(64);
    const name = helper.distinctToolName(long, 'api-new');
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/_[0-9a-f]{6}$/);
  });
});
