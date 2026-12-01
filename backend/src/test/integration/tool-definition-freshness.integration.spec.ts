/**
 * A tool edited on one API replica is what the next run step on every
 * replica describes to the model, and what every gateway listing serves.
 *
 * Seen on staging: a tool renamed through PUT /tools/:id (apr_check_payout
 * -> apr_check_tally) was still put in front of the model under its old name
 * by a run that started seconds later. AgentStepProcessor held each resolved
 * tool set in memory for 60s and nothing invalidated it, so any replica that
 * had resolved the set kept the old definition. The gateway listings had the
 * same fault in Redis: McpChangeBus scanned for tools/list keys without the
 * exposure segment their writer puts in them, and dropped no UTCP manual.
 *
 * Two "replicas" here are two DataSources on one Postgres schema and two
 * ioredis connections to one Redis, each with its own AgentStepProcessor,
 * McpChangeBus and ToolsService, the way two API pods share them.
 *
 * Requires RUN_DB_INTEGRATION=1, Postgres at DATABASE_HOST:DATABASE_PORT and
 * Redis at REDIS_HOST:REDIS_PORT (default localhost:6379).
 */
import { DataSource } from 'typeorm';
import { versionsConfig } from 'typeorm-versions';
import Redis from 'ioredis';

import { Api, ApiStatus, ApiType } from '../../entities/api.entity';
import { Gateway, GatewayType } from '../../entities/gateway.entity';
import { GatewayTool } from '../../entities/gateway-tool.entity';
import { Organization } from '../../entities/organization.entity';
import { Tool, ToolStatus, ToolType } from '../../entities/tool.entity';
import { ToolCategory } from '../../entities/tool-category.entity';
import { ToolExecution } from '../../entities/tool-execution.entity';
import { ToolVersion } from '../../entities/tool-version.entity';
import { Operation } from '../../entities/operation.entity';
import { ApiSchema } from '../../entities/api-schema.entity';
import { User } from '../../entities/user.entity';
import { AgentStepProcessor } from '../../modules/agents/agent-step-processor';
import { McpChangeBus } from '../../modules/mcp-events/mcp-change-bus.service';
import { mcpToolsListKey, utcpManualKey } from '../../modules/mcp-events/tool-list-cache-keys';
import { ToolsService } from '../../modules/tools/tools.service';
import { CodeModeService } from '../../modules/code-mode/code-mode.service';
import { AgentNodeExecutor } from '../../modules/agents/agent-node-executor';
import { AgentTemplateResolver } from '../../modules/agents/agent-template-resolver';

const SHOULD_RUN = process.env.RUN_DB_INTEGRATION === '1';
const describeIfDb = SHOULD_RUN ? describe : describe.skip;
const SCHEMA = 'tool_definition_freshness_test';
const REDIS_HOST = process.env.REDIS_HOST || 'localhost';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);

jest.setTimeout(120_000);

const connection = () => ({
  type: 'postgres' as const,
  host: process.env.DATABASE_HOST || '127.0.0.1',
  port: Number(process.env.DATABASE_PORT || 5432),
  username: process.env.DATABASE_USERNAME || 'postgres',
  password: process.env.DATABASE_PASSWORD || '',
  database: process.env.DATABASE_NAME || 'almyty_test',
});

const dataSource = (first: boolean) =>
  new DataSource(versionsConfig({
    ...connection(),
    schema: SCHEMA,
    entities: [__dirname + '/../../entities/*.entity{.ts,.js}'],
    extra: { options: `-c search_path=${SCHEMA},public` },
    migrations: [__dirname + '/../../migrations/*{.ts,.js}'],
    migrationsRun: first,
    migrationsTransactionMode: 'each',
    dropSchema: first,
  }) as any);

type Replica = { ds: DataSource; redis: Redis; processor: AgentStepProcessor; bus: McpChangeBus; tools: ToolsService };

function replica(ds: DataSource, redis: Redis): Replica {
  const s: any = {
    logger: { warn: jest.fn(), debug: jest.fn(), log: jest.fn(), error: jest.fn() },
    toolRepository: ds.getRepository(Tool),
  };
  const processor = new AgentStepProcessor(s, {} as any, {} as any, {} as any);
  const bus = new McpChangeBus(ds.getRepository(GatewayTool), redis as any);
  const audit: any = { computeChanges: () => ({}), logUpdate: jest.fn(), logDelete: jest.fn(), log: jest.fn() };
  const accessPolicy: any = { canAccess: async () => ({ allowed: true }) };
  const tools = new ToolsService(
    ds.getRepository(Tool),
    ds.getRepository(ToolVersion),
    ds.getRepository(ToolCategory),
    ds.getRepository(ToolExecution),
    ds.getRepository(Api),
    ds.getRepository(Operation),
    ds.getRepository(ApiSchema),
    ds.getRepository(User),
    ds.getRepository(Organization),
    audit,
    {} as any,
    {} as any,
    accessPolicy,
    bus,
  );
  return { ds, redis, processor, bus, tools };
}

describeIfDb('tool definitions stay current across replicas (real Postgres + Redis)', () => {
  let a: Replica;
  let b: Replica;
  let orgId: string;
  let userId: string;
  let gatewayId: string;
  let toolId: string;
  let apiToolId: string;
  let agent: any;

  const names = async (r: Replica) =>
    ((await (r.processor as any).resolveTools(agent)) as Tool[]).map((t) => t.name).sort();

  beforeAll(async () => {
    const bootstrap = new DataSource(connection());
    await bootstrap.initialize();
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await bootstrap.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public`);
    await bootstrap.destroy();

    const dsA = dataSource(true);
    await dsA.initialize();
    const dsB = dataSource(false);
    await dsB.initialize();
    a = replica(dsA, new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: false }));
    b = replica(dsB, new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: false }));

    const ds = a.ds;
    orgId = (await ds.getRepository(Organization).save({ name: 'Fresh', slug: `fresh-${Date.now()}` } as any)).id;
    userId = (await ds.getRepository(User).save({ email: `fresh-${Date.now()}@t.test`, passwordHash: 'x', firstName: 'F', lastName: 'T' } as any)).id;
    const api = await ds.getRepository(Api).save(ds.getRepository(Api).create({
      name: 'Payouts', description: 'd', baseUrl: 'https://payouts.example.com', type: ApiType.HTTP, status: ApiStatus.ACTIVE, organizationId: orgId, version: '1.0.0',
    } as any)) as unknown as Api;
    const tool = (r: Record<string, unknown>) => ds.getRepository(Tool).save(ds.getRepository(Tool).create({
      type: ToolType.FUNCTION, status: ToolStatus.ACTIVE, parameters: { type: 'object', properties: {} }, version: '1.0.0',
      organizationId: orgId, createdBy: userId, ...r,
    } as any)) as unknown as Promise<Tool>;
    toolId = (await tool({ name: 'apr_check_payout', description: 'Checks a payout' })).id;
    apiToolId = (await tool({ name: 'payouts_list', description: 'Lists payouts', apiId: api.id })).id;
    gatewayId = (await ds.getRepository(Gateway).save({
      name: 'gw', type: GatewayType.MCP, endpoint: `/gw-fresh-${Date.now()}`, configuration: {}, organizationId: orgId, accessScope: 'org',
    } as any)).id;
    await ds.getRepository(GatewayTool).save({ gatewayId, toolId, organizationId: orgId } as any);
    agent = { id: 'agent-1', organizationId: orgId, toolIds: [toolId], agentConfig: { apiIds: [api.id] } };
  });

  afterAll(async () => {
    for (const r of [b, a]) {
      if (!r) continue;
      await r.bus.onModuleDestroy();
      r.redis.disconnect();
      if (r.ds?.isInitialized) await r.ds.destroy();
    }
  });

  it('a rename on one replica is what the next step on either replica describes', async () => {
    // Both replicas have resolved the agent's tools (a run in progress on each).
    expect(await names(a)).toEqual(['apr_check_payout', 'payouts_list']);
    expect(await names(b)).toEqual(['apr_check_payout', 'payouts_list']);

    await a.tools.updateTool(toolId, { name: 'apr_check_tally', description: 'Checks the tally' } as any, orgId, userId);

    // A run started right after the PUT, on the other replica and on this one.
    expect(await names(b)).toEqual(['apr_check_tally', 'payouts_list']);
    expect(await names(a)).toEqual(['apr_check_tally', 'payouts_list']);
    const described = ((await (b.processor as any).resolveTools(agent)) as Tool[]).find((t) => t.id === toolId)!;
    expect(described.description).toBe('Checks the tally');
  });

  it('a new input schema is what the next step describes', async () => {
    await names(b);
    const parameters = { type: 'object', properties: { day: { type: 'string' } }, required: ['day'] };
    await a.tools.updateTool(toolId, { parameters } as any, orgId, userId);
    const described = ((await (b.processor as any).resolveTools(agent)) as Tool[]).find((t) => t.id === toolId)!;
    expect(described.parameters).toEqual(parameters);
  });

  it("an API's tool deactivated or deleted on one replica is gone from the next step on the other", async () => {
    expect(await names(b)).toContain('payouts_list');
    await a.tools.deactivateTool(apiToolId, orgId, userId);
    expect(await names(b)).not.toContain('payouts_list');

    await a.tools.activateTool(apiToolId, orgId, userId);
    expect(await names(b)).toContain('payouts_list');
    await a.tools.deleteTool(apiToolId, orgId, userId);
    expect(await names(b)).not.toContain('payouts_list');
  });

  it('a tool given to the agent singly, turned off then deleted, is gone from the next step, a script\'s scope, and a tool step', async () => {
    // Only an API's tools used to be filtered by status; a tool picked
    // singly stayed in front of the model whatever happened to it.
    const single = await a.ds.getRepository(Tool).save(a.ds.getRepository(Tool).create({
      name: 'ledger_close', description: 'Closes the ledger', type: ToolType.FUNCTION, status: ToolStatus.ACTIVE,
      parameters: { type: 'object', properties: {} }, version: '1.0.0', organizationId: orgId, createdBy: userId,
    } as any)) as unknown as Tool;
    const held = { ...agent, toolIds: [...agent.toolIds, single.id] };
    const step = async (r: Replica) => ((await (r.processor as any).resolveTools(held)) as Tool[]).map((t) => t.name);
    const codeScope = Object.create(CodeModeService.prototype) as CodeModeService;
    (codeScope as any).executions = b.ds.getRepository(ToolExecution);
    const script = async () => (await codeScope.agentScope(held)).map((t) => t.name);
    const nodes = new AgentNodeExecutor(
      new AgentTemplateResolver(), {} as any, { executeTool: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      undefined, undefined, undefined, b.ds.getRepository(Tool),
    );
    const toolStep = () => (nodes as any).executeToolCallNode(
      { id: 'tool_1', type: 'tool_call', data: { toolId: single.id } }, { input: {}, nodes: {} }, { organizationId: orgId, userId },
    );

    expect(await step(b)).toContain('ledger_close');
    expect(await script()).toContain('ledger_close');

    await a.tools.deactivateTool(single.id, orgId, userId);
    expect(await step(b)).not.toContain('ledger_close');
    expect(await script()).not.toContain('ledger_close');
    await expect(toolStep()).rejects.toThrow('The tool "Closes the ledger" is turned off. Turn it back on in Tools, or pick another tool for the step.');

    await a.tools.deleteTool(single.id, orgId, userId);
    expect(await step(b)).not.toContain('ledger_close');
    expect(await script()).not.toContain('ledger_close');
    await expect(toolStep()).rejects.toThrow('The tool "Closes the ledger" was deleted. Pick another tool for the step.');

    // Removed from the table altogether: still not offered, and the step says so.
    await a.ds.getRepository(Tool).delete(single.id);
    expect(await step(b)).not.toContain('ledger_close');
    await expect(toolStep()).rejects.toThrow('The tool this step runs was deleted. Pick another tool for the step.');
  });

  it("an edit drops the gateway's cached MCP tools/list pages and UTCP manuals, whichever replica wrote them", async () => {
    const cached = [
      mcpToolsListKey(orgId, gatewayId, 'tools', 0),
      mcpToolsListKey(orgId, gatewayId, 'both', 50),
      utcpManualKey(gatewayId, 'tools'),
      utcpManualKey(gatewayId, 'code'),
      utcpManualKey(gatewayId, 'both'),
    ];
    for (const key of cached) await b.redis.set(key, JSON.stringify({ tools: [{ name: 'apr_check_tally' }] }), 'EX', 300);

    await a.tools.updateTool(toolId, { name: 'apr_check_final' } as any, orgId, userId);

    const left = await Promise.all(cached.map((key) => b.redis.exists(key)));
    expect(left).toEqual(cached.map(() => 0));
  });
});
