/**
 * Real-Postgres integration spec for costs in more than one currency
 * (common/money.ts, common/cost-caps.ts, common/cost-sql.ts).
 *
 * A cost is a map per currency that travels with every result on the
 * path the dollar total always took: the workflow engine's node results
 * and its guarded terminal write, the step processor's fenced commit and
 * the durable run log, a sub-agent's result folded into its parent. These
 * runs go through the production engine, node executor, sub-agent
 * executor, step processor and SQL over the migrated schema; only the
 * model and the tools are doubled. The model double asks the real gate
 * (LlmChatRunnerHelper.assertPricedWithinLimits) before it answers, the
 * way the runner does before any call leaves.
 *
 * None of these runs has a request scope of its own: they start the way a
 * scheduled run does, from a queue worker with no HTTP request around it.
 *
 * Gated behind `RUN_DB_INTEGRATION=1`. Redis is REDIS_HOST / REDIS_PORT.
 */
import { randomUUID } from 'crypto';
import { DataSource, Repository } from 'typeorm';

import { Agent, AgentStatus } from '../../entities/agent.entity';
import { AgentExecution, AgentExecutionStatus } from '../../entities/agent-execution.entity';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { Conversation } from '../../entities/conversation.entity';
import { HostedModelCall } from '../../entities/hosted-model-call.entity';
import { LlmProvider, LlmProviderType, LlmProviderStatus } from '../../entities/llm-provider.entity';
import { Organization } from '../../entities/organization.entity';
import { SpendBudget } from '../../entities/spend-budget.entity';
import { getRequestContext } from '../../common/request-context';
import { budgetReached } from '../../common/cost-caps';
import { sumCostSql, sumCostsJsonSql } from '../../common/cost-sql';
import { userPrincipal } from '../../common/authorization/execution-access.service';
import { AgentExecutionEngine } from '../../modules/agents/agent-execution.engine';
import { AgentExecutionStateHelper } from '../../modules/agents/agent-execution-state.helper';
import { AgentExecutionCancellationService } from '../../modules/agents/agent-execution-cancellation.service';
import { AgentNodeExecutor } from '../../modules/agents/agent-node-executor';
import { AgentSubAgentExecutors } from '../../modules/agents/agent-subagent-executors.helper';
import { AgentTemplateResolver } from '../../modules/agents/agent-template-resolver';
import { AgentVerifierHelper } from '../../modules/agents/agent-verifier.helper';
import { AutonomousStrategyRunner } from '../../modules/agents/autonomous-strategy.runner';
import { loadAgentRunStats } from '../../modules/agents/agent-run-stats';
import { resolveRunLimits } from '../../modules/agents/run-limits';
import { writeRun } from '../../modules/agents/run-event-writer';
import { claimRun } from '../../modules/agents/run-lease';
import { SpendService } from '../../modules/budgets/spend.service';
import { ChannelPolicyService } from '../../modules/gateways/channel-policy.service';
import { LlmChatRunnerHelper } from '../../modules/llm-providers/llm-chat-runner.helper';
import { LlmStatsHelper } from '../../modules/llm-providers/llm-stats.helper';
import { ConnectionsGovernanceService } from '../../../ee/modules/connections-governance/connections-governance.service';
import { answers, callsTools, externalService, resumeAgent, resumeRun, resumeWorkers } from '../../modules/agents/__tests__/resume-harness';
import { membershipFixture } from '../execution-access.fixture';

const SHOULD_RUN = process.env.RUN_DB_INTEGRATION === '1';
const describeIfDb = SHOULD_RUN ? describe : describe.skip;
const SCHEMA = 'costs_currency_test';

jest.setTimeout(120_000);

const node = (id: string, type: string, data: Record<string, any> = {}) => ({ id, type, position: { x: 0, y: 0 }, data }) as any;
const edge = (source: string, target: string) => ({ id: `${source}->${target}`, source, target });
/** input -> each of `middle` in order -> output. */
const chain = (...middle: any[]) => {
  const nodes = [node('in', 'input'), ...middle, node('out', 'output', { outputMapping: '{{nodes.' + middle[middle.length - 1].id + '.output}}' })];
  const ids = nodes.map((n) => n.id);
  return { nodes, edges: ids.slice(1).map((id, i) => edge(ids[i], id)) };
};
/** An llm_call on a model whose name says what it is priced in: eur-*, usd-*, anything else unpriced. */
const llm = (id: string, model: string) => node(id, 'llm_call', { providerId: 'p-1', model, userPromptTemplate: 'Say ok.' });
const sub = (id: string, agentId: string) => node(id, 'sub_agent', { agentId });

describeIfDb('costs per currency (real Postgres)', () => {
  let ds: DataSource;
  let agents: Repository<Agent>;
  let executions: Repository<AgentExecution>;
  let runs: Repository<AgentRun>;
  let orgs: Repository<Organization>;
  let orgId: string;
  const USER = randomUUID();
  /** What each priced call costs: 0.30 of its currency. */
  const PRICE = 0.3;
  /** Calls that got past the gate, i.e. went to a vendor. */
  let sent: string[] = [];

  const connection = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'postgres',
    password: process.env.DATABASE_PASSWORD || 'postgres',
    database: process.env.DATABASE_NAME || 'almyty_test',
  };

  beforeAll(async () => {
    const bootstrap = new DataSource(connection);
    await bootstrap.initialize();
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await bootstrap.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    await bootstrap.query('CREATE EXTENSION IF NOT EXISTS vector');
    await bootstrap.destroy();
    ds = new DataSource({
      ...connection,
      schema: SCHEMA,
      extra: { options: `-c search_path=${SCHEMA},public`, max: 20 },
      migrations: [__dirname + '/../../migrations/*{.ts,.js}'],
      migrationsRun: true,
      migrationsTransactionMode: 'each',
      dropSchema: true,
      entities: [__dirname + '/../../entities/*.entity{.ts,.js}'],
      logging: false,
    });
    await ds.initialize();
    agents = ds.getRepository(Agent);
    executions = ds.getRepository(AgentExecution);
    runs = ds.getRepository(AgentRun);
    orgs = ds.getRepository(Organization);
    orgId = (await orgs.save({ name: 'costs', slug: `costs-${Date.now()}`, plan: 'free', isActive: true, settings: {} } as any)).id;
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  beforeEach(() => {
    sent = [];
  });

  /** The production engine over the real tables, the model doubled behind the real gate. */
  function engine() {
    const gate: any = Object.create(LlmChatRunnerHelper.prototype);
    gate.modelsHelper = { pricedCurrency: (_p: any, model?: string) => (model?.startsWith('eur') ? 'EUR' : model?.startsWith('usd') ? 'USD' : null) };
    const chat = jest.fn(async (providerId: string, req: any) => {
      gate.assertPricedWithinLimits({ id: providerId, name: providerId, configuration: {} }, req.model);
      sent.push(req.model);
      const currency = gate.modelsHelper.pricedCurrency(null, req.model);
      return {
        message: { role: 'assistant', content: 'ok' },
        cost: currency === 'USD' ? PRICE : 0,
        costs: currency ? { [currency]: PRICE } : {},
        ...(currency ? { charge: { amount: PRICE, currency } } : {}),
        usage: { totalTokens: 10, inputTokens: 6, outputTokens: 4 },
        model: req.model,
      } as any;
    });
    const membership = membershipFixture();
    membership.member(orgId, USER);
    const resolver = new AgentTemplateResolver();
    const state = new AgentExecutionStateHelper(agents, executions);
    const cancellations = new AgentExecutionCancellationService(executions);
    const ref: { current?: AgentExecutionEngine } = {};
    const proxy = { execute: (...args: any[]) => (ref.current as any).execute(...args) };
    const subAgents = new AgentSubAgentExecutors(resolver, agents, proxy as any, {} as any, {} as any);
    const executor = new AgentNodeExecutor(
      resolver,
      { chat } as any,
      { executeTool: jest.fn() } as any,
      agents,
      proxy as any,
      {} as any,
      {} as any,
      subAgents,
      new AgentVerifierHelper({ chat } as any),
      {} as any,
      orgs,
    );
    const e = new AgentExecutionEngine(
      agents,
      executions,
      executor,
      { sendExecutionWebhook: jest.fn().mockResolvedValue(undefined) } as any,
      state,
      undefined,
      undefined,
      undefined,
      orgs,
      undefined,
      cancellations,
      membership.executionAccess,
    );
    ref.current = e;
    return e;
  }

  /** A workflow agent; `euroCapCents` adds a EUR limit to its run limits. */
  async function workflowAgent(pipeline: any, over: { euroCapCents?: number; usdCapCents?: number } = {}): Promise<Agent> {
    return agents.save(
      agents.create({
        name: `wf-${randomUUID().slice(0, 8)}`,
        organizationId: orgId,
        status: AgentStatus.ACTIVE,
        mode: 'workflow',
        visibility: 'org',
        pipeline,
        variables: {},
        settings: {},
        agentConfig: {
          runLimits: {
            ...(over.usdCapCents ? { maxCostCents: over.usdCapCents } : {}),
            ...(over.euroCapCents ? { maxCostCentsByCurrency: { EUR: over.euroCapCents } } : {}),
          },
        },
        createdBy: USER,
      } as any) as unknown as Agent,
    );
  }

  const run = (agent: Agent) => engine().execute(agent, orgId, USER, { input: { message: 'go' }, principal: userPrincipal(USER) });
  const rowOf = async (id: string) => (await executions.findOne({ where: { id } }))!;

  describe('a workflow run with no request scope (as the scheduler starts one)', () => {
    it('records its EUR on the run, and a EUR budget sees it while a USD one does not', async () => {
      expect(getRequestContext()).toBeUndefined();
      const agent = await workflowAgent(chain(llm('ask', 'eur-glm')), { euroCapCents: 100 });
      const done = await run(agent);
      expect(done.status).toBe(AgentExecutionStatus.COMPLETED);
      const row = await rowOf(done.id);
      expect(row.costs).toEqual({ EUR: PRICE });
      expect(row.totalCost).toBe(0);
      expect((row.nodeResults as any).ask.costs).toEqual({ EUR: PRICE });

      const spend = new SpendService(runs, executions, ds.getRepository(HostedModelCall));
      const scope = { organizationId: orgId, agentId: agent.id, from: new Date(Date.now() - 24 * 3600_000) };
      const eurCents = await spend.periodToDateCents(scope, 'EUR');
      expect(eurCents).toBe(30);
      expect(await spend.periodToDateCents(scope, 'USD')).toBe(0);
      expect(budgetReached(eurCents, { limitCents: 30, currency: 'EUR' })).toBe(true);
      expect(budgetReached(await spend.periodToDateCents(scope, 'USD'), { limitCents: 30, currency: 'USD' })).toBe(false);
    });

    it('trips a EUR cap on EUR spend, naming the euros', async () => {
      const agent = await workflowAgent(chain(llm('one', 'eur-a'), llm('two', 'eur-b')), { euroCapCents: 40 });
      const done = await run(agent);
      expect(done.status).toBe(AgentExecutionStatus.FAILED);
      expect(done.error).toBe('Budget limit (€0.40) exceeded: €0.60');
      expect((await rowOf(done.id)).costs).toEqual({ EUR: 0.6 });
    });

    it('fails closed: a USD-only cap refuses a EUR-priced model before the call, saying which cap to add; a EUR cap allows it', async () => {
      const refused = await run(await workflowAgent(chain(llm('ask', 'eur-glm'))));
      expect(refused.status).toBe(AgentExecutionStatus.FAILED);
      expect(refused.error).toContain("eur-glm is priced in EUR, and this agent's spending limit is in USD only. Add a EUR spending limit to the agent's run limits to use it.");
      expect(sent).toEqual([]);
      expect((await rowOf(refused.id)).costs).toEqual({});

      const allowed = await run(await workflowAgent(chain(llm('ask', 'eur-glm')), { euroCapCents: 100 }));
      expect(allowed.status).toBe(AgentExecutionStatus.COMPLETED);
      expect(sent).toEqual(['eur-glm']);
    });

    it('lets an unpriced model through, as every cap always has', async () => {
      const done = await run(await workflowAgent(chain(llm('ask', 'local-model'))));
      expect(done.status).toBe(AgentExecutionStatus.COMPLETED);
      expect((await rowOf(done.id)).costs).toEqual({});
    });

    it('keeps a USD+EUR run apart: each currency in its own entry, totalCost only the dollars', async () => {
      const done = await run(await workflowAgent(chain(llm('a', 'usd-gpt'), llm('b', 'eur-glm')), { euroCapCents: 100 }));
      expect(done.status).toBe(AgentExecutionStatus.COMPLETED);
      const row = await rowOf(done.id);
      expect(row.costs).toEqual({ USD: PRICE, EUR: PRICE });
      expect(row.totalCost).toBeCloseTo(PRICE, 10);
    });
  });

  describe('sub-agents', () => {
    it("rolls a workflow sub-agent's EUR into its parent's total, and the parent's cap holds it", async () => {
      const child = await workflowAgent(chain(llm('ask', 'eur-glm')), { euroCapCents: 100 });
      const parent = await workflowAgent(chain(sub('delegate', child.id)), { euroCapCents: 100 });
      const done = await run(parent);
      expect(done.status).toBe(AgentExecutionStatus.COMPLETED);
      expect((await rowOf(done.id)).costs).toEqual({ EUR: PRICE });

      // The child stays under its own 1.00 EUR; the parent's 0.20 EUR does not hold its 0.30.
      const tight = await workflowAgent(chain(sub('delegate', child.id)), { euroCapCents: 20 });
      const over = await run(tight);
      expect(over.status).toBe(AgentExecutionStatus.FAILED);
      expect(over.error).toContain('€0.20');
      expect((await rowOf(over.id)).costs).toEqual({ EUR: PRICE });
    });

    it('carries a depth-2 sub-agent up through the middle row', async () => {
      const leaf = await workflowAgent(chain(llm('ask', 'eur-glm')), { euroCapCents: 100 });
      const middle = await workflowAgent(chain(sub('to-leaf', leaf.id)), { euroCapCents: 100 });
      const top = await workflowAgent(chain(sub('to-middle', middle.id)), { euroCapCents: 100 });
      const done = await run(top);
      expect(done.status).toBe(AgentExecutionStatus.COMPLETED);
      const rows = await executions.find({ where: [{ agentId: leaf.id }, { agentId: middle.id }, { agentId: top.id }] });
      expect(rows.map((r) => r.costs)).toEqual([{ EUR: PRICE }, { EUR: PRICE }, { EUR: PRICE }]);
    });

    it("a parent with a USD-only cap refuses its child's EUR model too", async () => {
      const child = await workflowAgent(chain(llm('ask', 'eur-glm')), { euroCapCents: 100 });
      const parent = await workflowAgent(chain(sub('delegate', child.id)));
      const done = await run(parent);
      expect(done.status).toBe(AgentExecutionStatus.FAILED);
      expect(sent).toEqual([]);
    });
  });

  it('an approval resume rebuilds the EUR total from the steps it replays, and adds the rest once', async () => {
    const agent = await workflowAgent(chain(llm('a', 'eur-a'), llm('b', 'eur-b')), { euroCapCents: 100 });
    const first = await run(agent);
    const row = await rowOf(first.id);
    expect(row.costs).toEqual({ EUR: 0.6 });
    // Carry the run on as if it had waited after step a: a is replayed from
    // the record, b runs again.
    const { b: _b, ...kept } = row.nodeResults as any;
    row.nodeResults = kept;
    const resumed = await engine().execute(agent, orgId, USER, { input: { message: 'go' }, principal: userPrincipal(USER) }, undefined, { resume: { execution: row, settled: {} } });
    expect(resumed.status).toBe(AgentExecutionStatus.COMPLETED);
    expect(sent).toEqual(['eur-a', 'eur-b', 'eur-b']);
    expect((await rowOf(first.id)).costs).toEqual({ EUR: 0.6 });
  });

  describe('autonomous runs: the step commit and the run log', () => {
    let agentId: string;
    beforeAll(async () => {
      const { pipeline, ...agent } = resumeAgent(orgId);
      agentId = (await agents.save({ ...agent, pipeline } as any)).id;
    });
    const eur = <T extends { cost: number }>(reply: T, amount: number) => ({ ...reply, cost: 0, costs: { EUR: amount } });
    const charge = { id: 'tc-1', name: 'charge_card', parameters: { amount: 40 } };
    const start = async () => {
      const row = await runs.save(
        runs.create({
          ...resumeRun(orgId, agentId),
          conversationId: null,
          limits: { maxSteps: 20, maxCostCents: 100, maxCostCentsByCurrency: { EUR: 100 }, maxDurationMs: 3_600_000, maxToolCalls: 100 },
        } as any) as unknown as AgentRun,
      );
      const service = externalService();
      const w = await resumeWorkers({
        runs,
        runId: row.id,
        organizationId: orgId,
        agentId,
        replies: [eur(callsTools([charge]), 0.002), eur(answers('Charged.'), 0.001)],
        executeTool: async (toolId, parameters, options) => ({ success: true, data: service.call({ toolId, ...parameters }, options.idempotencyKey), executionTime: 3 }),
      });
      return { runId: row.id, w };
    };
    const drive = async (worker: { processStep(id: string, o?: any): Promise<string> }, runId: string) => {
      let out: string;
      do out = await worker.processStep(runId);
      while (out === 'continue');
      return out;
    };

    it('counts EUR once on a clean run, in the row and in the log', async () => {
      const { runId, w } = await start();
      expect(await drive(w.worker(), runId)).toBe('done');
      const row = (await runs.findOne({ where: { id: runId } }))!;
      expect(row.status).toBe(AgentRunStatus.COMPLETED);
      expect(row.costs).toEqual({ EUR: 0.003 });
      expect(row.totalCost).toBe(0);
      const committed = await ds.query(`SELECT payload FROM ${SCHEMA}.agent_run_events WHERE "runId" = $1 AND type = 'step_committed' ORDER BY seq DESC LIMIT 1`, [runId]);
      expect(committed[0].payload.costs).toEqual({ EUR: 0.003 });
    });

    it('counts EUR once when the same step is processed twice, and when a dead worker is taken over', async () => {
      const { runId, w } = await start();
      // Two workers race the same step: the fence lets one commit.
      const raced = await Promise.all([w.worker(), w.worker()].map((worker) => worker.processStep(runId, { step: 0 })));
      expect(raced.filter((o) => o === 'continue')).toHaveLength(1);
      expect(await drive(w.worker(), runId)).toBe('done');
      expect((await runs.findOne({ where: { id: runId } }))!.costs).toEqual({ EUR: 0.003 });

      // A worker that dies after the model answered, before its commit:
      // the next one resumes from the log and adds the answer once.
      const second = await start();
      const owner = (await claimRun(runs, second.runId, { leaseMs: 1 })) as any;
      expect(owner.claimed).toBe(true);
      const dying = second.w.worker();
      const commit = jest.spyOn(dying as any, 'commitStep').mockImplementation(() => new Promise(() => undefined));
      void (dying as any).processLeasedStep(second.runId, owner.owner);
      for (let i = 0; i < 400 && commit.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 20));
      expect(await drive(second.w.worker(), second.runId)).toBe('done');
      expect((await runs.findOne({ where: { id: second.runId } }))!.costs).toEqual({ EUR: 0.003 });
    });

    it("an inline strategy child adds its EUR to its parent, and may spend only the parent's currencies", async () => {
      const parent = await runs.save(runs.create({ ...resumeRun(orgId, agentId), conversationId: null, costs: { EUR: 0.1 } } as any) as unknown as AgentRun);
      const started: any[] = [];
      const s: any = {
        runRepository: runs,
        startRun: async (childAgentId: string, org: string, _user: any, input: any, options: any) => {
          started.push(options);
          return runs.save(runs.create({ ...resumeRun(org, childAgentId), conversationId: null, parentRunId: parent.id, input, limits: { maxCostCentsByCurrency: options.maxCostCentsByCurrency, costCurrencies: options.costCurrencies } } as any) as unknown as AgentRun);
        },
        // The child's own steps: one fenced write of its spend.
        processStep: async (id: string) => {
          await writeRun(runs, { id }, { status: AgentRunStatus.COMPLETED, output: 'found it', costs: { EUR: 0.25 }, totalCost: 0 } as any);
          return 'done';
        },
      };
      const runner = new AutonomousStrategyRunner(s, {} as any);
      const limits = resolveRunLimits({ agent: { agentConfig: { runLimits: { maxCostCentsByCurrency: { EUR: 100 } } } } as any, env: {} });
      const result = await (runner as any).runChild(parent, { key: 'explorer', name: 'Explorer', purpose: 'explorer', kind: 'model' }, agentId, 'look', limits);
      expect(result.costs).toEqual({ EUR: 0.25 });
      expect(parent.costs).toEqual({ EUR: 0.35 });
      expect(started[0]).toMatchObject({ costCurrencies: ['EUR', 'USD'], maxCostCentsByCurrency: { EUR: 90 } });
      expect(parent.metadata.roleCosts.explorer.costs).toEqual({ EUR: 0.25 });
    });
  });

  describe('the SQL over spend, for real', () => {
    let agentA: string;
    beforeAll(async () => {
      agentA = (await workflowAgent(chain(llm('x', 'usd-gpt')))).id;
      const now = new Date();
      // A mixed org: USD and EUR runs, a legacy row with only its dollars, a hosted call in CHF.
      await runs.save([
        runs.create({ ...resumeRun(orgId, agentA), conversationId: null, status: AgentRunStatus.COMPLETED, totalCost: 1, costs: { USD: 1 }, createdAt: now } as any),
        runs.create({ ...resumeRun(orgId, agentA), conversationId: null, status: AgentRunStatus.COMPLETED, totalCost: 0, costs: { EUR: 2 }, createdAt: now } as any),
      ] as any);
      await ds.query(`UPDATE ${SCHEMA}.agent_runs SET "costs" = '{}'::jsonb, "totalCost" = 0.5 WHERE id = (SELECT id FROM ${SCHEMA}.agent_runs WHERE "agentId" = $1 AND "totalCost" = 1 LIMIT 1)`, [agentA]);
      await ds.getRepository(HostedModelCall).insert({
        organizationId: orgId, agentId: null, userId: null, hostedRunnerId: randomUUID(), environmentId: randomUUID(), workspaceId: randomUUID(), providerId: null, modelId: null, vendorModelId: 'm', protocol: 'openai', status: 200, stream: false,
        inputTokens: 1, outputTokens: 1, totalCost: 0, costs: { CHF: 0.4 }, durationMs: 1,
      } as any);
    });

    it('keeps a mixed USD+EUR+CHF org total separate, the legacy row read as its dollars', async () => {
      const spend = new SpendService(runs, executions, ds.getRepository(HostedModelCall));
      const summary = await spend.getSummary(orgId, { from: new Date(Date.now() - 24 * 3600_000), viewerId: null });
      // USD: the legacy row's 0.50, plus the workflow runs above.
      expect(summary.totalCents).toBeGreaterThanOrEqual(50);
      expect(summary.otherCurrencyCents.CHF).toBe(40);
      expect(summary.otherCurrencyCents.EUR).toBeGreaterThanOrEqual(200);
      const a = summary.byAgent.find((r) => r.agentId === agentA)!;
      expect(a).toMatchObject({ spentCents: 50, otherCurrencyCents: { EUR: 200 } });
      expect((await spend.byTeam(orgId, new Date(Date.now() - 24 * 3600_000))).length).toBeGreaterThan(0);
    });

    it("loads an agent's numbers per currency", async () => {
      const stats = (await loadAgentRunStats(ds.manager, [agentA])).get(agentA)!;
      expect(stats.costs).toEqual({ USD: 0.5, EUR: 2 });
      expect(stats.totalCost).toBe(0.5);
    });

    it('sums one currency at a time, and whole maps in one value, over real jsonb', async () => {
      const one = await runs.createQueryBuilder('r').select(sumCostSql('r', 'EUR'), 't').where('r."agentId" = :a', { a: agentA }).getRawOne();
      expect(Number(one.t)).toBe(2);
      const all = await runs.createQueryBuilder('r').select(sumCostsJsonSql('r'), 'costs').where('r."agentId" = :a', { a: agentA }).getRawOne();
      expect(Object.fromEntries(Object.entries(all.costs).map(([k, v]) => [k, Number(v)]))).toEqual({ USD: 0.5, EUR: 2 });
    });

    it('grows a conversation and a provider by currency in one atomic statement, never written back by a save', async () => {
      const provider = await ds.getRepository(LlmProvider).save({ name: 'Hetzner', type: LlmProviderType.HETZNER, organizationId: orgId, status: LlmProviderStatus.ACTIVE, configuration: {} } as any);
      const conversation = await ds.getRepository(Conversation).save(Conversation.createConversation({ organizationId: orgId, providerId: provider.id } as any));
      const stats = new LlmStatsHelper(ds.getRepository(Conversation), ds.getRepository(LlmProvider));
      await Promise.all([1, 2, 3].map(() => stats.bumpSessionStats(conversation.id, { inputTokens: 1, outputTokens: 1, cost: 0, costs: { EUR: 0.01 }, toolCall: false, toolCallSuccess: false })));
      await stats.bumpProviderStats(provider.id, { tokens: 2, cost: 0, costs: { EUR: 0.01 }, success: true });
      // A save of the stale in-memory rows writes nothing back over them.
      await ds.getRepository(Conversation).save(conversation);
      await ds.getRepository(LlmProvider).save(provider);
      expect((await ds.getRepository(Conversation).findOne({ where: { id: conversation.id } }))!.costs).toEqual({ EUR: 0.03 });
      expect((await ds.getRepository(LlmProvider).findOne({ where: { id: provider.id } }))!.costs).toEqual({ EUR: 0.01 });
    });
  });

  describe('visitor caps', () => {
    const channelId = randomUUID();
    let agentId: string;
    beforeAll(async () => {
      agentId = (await workflowAgent(chain(llm('x', 'eur-glm')))).id;
      await runs.save(runs.create({ ...resumeRun(orgId, agentId), conversationId: null, channelId, status: AgentRunStatus.COMPLETED, totalCost: 0, costs: { EUR: 0.6 } } as any) as any);
    });
    const policy = () => new ChannelPolicyService({} as any, runs, {} as any);
    const scope = (limits: any) => ({ kind: 'channel' as const, channel: { id: channelId, organizationId: orgId, agentId, visitorRules: { limits } } as any, agent: { id: agentId, name: 'a', visitorRules: {} } as any });

    it('a channel with USD caps only counts EUR spend as reached (fail closed)', async () => {
      const status = await policy().spendStatus(scope({ dailySpendCapCents: 500, monthlySpendCapCents: 5000 }));
      expect(status.reached).toBe('month');
      expect(status.monthByCurrency).toEqual({ EUR: 60 });
      expect(status.monthCents).toBe(0);
    });

    it('trips on EUR spend against a EUR cap, and not under it', async () => {
      expect((await policy().spendStatus(scope({ dailySpendCapCents: 500, spendCapsByCurrency: { EUR: { dailySpendCapCents: 50 } } }))).reached).toBe('day');
      expect((await policy().spendStatus(scope({ dailySpendCapCents: 500, spendCapsByCurrency: { EUR: { dailySpendCapCents: 100 } } }))).reached).toBeNull();
    });
  });

  it('a governance budget compares like with like: a EUR budget is exhausted by EUR spend, a USD one is not', async () => {
    const budgets = ds.getRepository(SpendBudget);
    const agentId = (await workflowAgent(chain(llm('x', 'eur-glm')))).id;
    await runs.save(runs.create({ ...resumeRun(orgId, agentId), conversationId: null, status: AgentRunStatus.COMPLETED, totalCost: 0, costs: { EUR: 1 } } as any) as any);
    const eur = await budgets.save(budgets.create({ organizationId: orgId, agentId, periodType: 'month', limitCents: 100, currency: 'EUR', behavior: 'reject', active: true } as any) as any);
    const usd = await budgets.save(budgets.create({ organizationId: orgId, agentId, periodType: 'month', limitCents: 100, currency: 'USD', behavior: 'reject', active: true } as any) as any);
    const spend = new SpendService(runs, executions, ds.getRepository(HostedModelCall));
    const service = new ConnectionsGovernanceService({} as any, {} as any, {} as any, agents, {} as any, {} as any, budgets, {} as any, {} as any, spend);
    await expect(service.assertBudget(orgId, (eur as any).id)).rejects.toMatchObject({ response: { code: 'CONNECTION_BUDGET_EXHAUSTED', currency: 'EUR', spentCents: 100 } });
    await expect(service.assertBudget(orgId, (usd as any).id)).resolves.toBeUndefined();
  });
});
