/**
 * Real-Postgres spec: a grant's budget is held to spend in its own
 * currency (common/cost-caps.ts budgetReached). A EUR budget fills with
 * EUR spend; a USD budget does not, and nothing is converted.
 *
 * Gated behind `RUN_DB_INTEGRATION=1`, like the other DB specs.
 */
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';

import { Agent } from '../../../../src/entities/agent.entity';
import { AgentExecution } from '../../../../src/entities/agent-execution.entity';
import { AgentRun, AgentRunStatus } from '../../../../src/entities/agent-run.entity';
import { HostedModelCall } from '../../../../src/entities/hosted-model-call.entity';
import { Organization } from '../../../../src/entities/organization.entity';
import { SpendBudget } from '../../../../src/entities/spend-budget.entity';
import { SpendService } from '../../../../src/modules/budgets/spend.service';
import { resumeAgent, resumeRun } from '../../../../src/modules/agents/__tests__/resume-harness';
import { ConnectionsGovernanceService } from '../connections-governance.service';

const SHOULD_RUN = process.env.RUN_DB_INTEGRATION === '1';
const describeIfDb = SHOULD_RUN ? describe : describe.skip;
const SCHEMA = 'governance_currency_test';

jest.setTimeout(120_000);

describeIfDb('a grant budget compares like with like (real Postgres)', () => {
  let ds: DataSource;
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
    await bootstrap.destroy();
    ds = new DataSource({
      ...connection,
      schema: SCHEMA,
      extra: { options: `-c search_path=${SCHEMA},public` },
      migrations: [__dirname + '/../../../../src/migrations/*{.ts,.js}'],
      migrationsRun: true,
      migrationsTransactionMode: 'each',
      dropSchema: true,
      entities: [__dirname + '/../../../../src/entities/*.entity{.ts,.js}'],
      logging: false,
    });
    await ds.initialize();
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('a EUR budget is exhausted by EUR spend, a USD one is not', async () => {
    const orgId = (await ds.getRepository(Organization).save({ name: 'gov', slug: `gov-${randomUUID().slice(0, 8)}`, plan: 'free', isActive: true } as any)).id;
    const { pipeline, ...agent } = resumeAgent(orgId);
    const agentId = (await ds.getRepository(Agent).save({ ...agent, pipeline } as any)).id;
    const runs = ds.getRepository(AgentRun);
    await runs.save(runs.create({ ...resumeRun(orgId, agentId), conversationId: null, status: AgentRunStatus.COMPLETED, totalCost: 0, costs: { EUR: 1 } } as any) as any);
    const budgets = ds.getRepository(SpendBudget);
    const eur = await budgets.save(budgets.create({ organizationId: orgId, agentId, periodType: 'month', limitCents: 100, currency: 'EUR', behavior: 'reject', active: true } as any) as any);
    const usd = await budgets.save(budgets.create({ organizationId: orgId, agentId, periodType: 'month', limitCents: 100, currency: 'USD', behavior: 'reject', active: true } as any) as any);
    const spend = new SpendService(runs, ds.getRepository(AgentExecution), ds.getRepository(HostedModelCall));
    const service = new ConnectionsGovernanceService(
      {} as any, {} as any, {} as any, ds.getRepository(Agent), {} as any, {} as any, budgets, {} as any, {} as any, spend,
    );
    await expect(service.assertBudget(orgId, (eur as any).id)).rejects.toMatchObject({ response: { code: 'CONNECTION_BUDGET_EXHAUSTED', currency: 'EUR', spentCents: 100 } });
    await expect(service.assertBudget(orgId, (usd as any).id)).resolves.toBeUndefined();
  });
});
