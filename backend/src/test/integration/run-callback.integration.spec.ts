/**
 * A run's callback URL against real Postgres (run-callback.service.ts):
 * the migration's columns, the run write that ends a run sending it, and
 * the claim that makes it go once, however many writers see the end.
 *
 * The run is moved the way the runtime moves it: every write through
 * writeRun, the approval as AgentRuntimeService writes it (a compare-and-set
 * from waiting_approval to running). Two RunCallbackService instances
 * listen, as two workers would; only the network is stubbed. They have no
 * queue, so they post directly (the fallback); the queued path is
 * run-callback-queue.integration.spec.ts.
 *
 * Gated behind `RUN_DB_INTEGRATION=1`, like the other DB specs.
 */
import { DataSource, Repository } from 'typeorm';

import { Agent, AgentStatus } from '../../entities/agent.entity';
import { AgentRun, AgentMode, AgentRunStatus } from '../../entities/agent-run.entity';
import { AgentExecution, AgentExecutionStatus } from '../../entities/agent-execution.entity';
import { Organization } from '../../entities/organization.entity';
import { AgentWebhookService } from '../../modules/agents/agent-webhook.service';
import { RunCallbackService } from '../../modules/agents/run-callback.service';
import { writeRun } from '../../modules/agents/run-event-writer';
import { restoreEnv } from '../env';

const SHOULD_RUN = process.env.RUN_DB_INTEGRATION === '1';
const describeIfDb = SHOULD_RUN ? describe : describe.skip;
const SCHEMA = 'run_callback_test';
const N8N = 'https://n8n.example.com/webhook-waiting/42?signature=tok';

jest.setTimeout(60_000);

describeIfDb('run callback (real Postgres)', () => {
  let ds: DataSource;
  let runs: Repository<AgentRun>;
  let executions: Repository<AgentExecution>;
  let orgId: string;
  let agentId: string;
  let webhooks: AgentWebhookService;
  let post: jest.SpyInstance;
  let workers: RunCallbackService[];
  const previousFrontend = process.env.FRONTEND_URL;

  const connection = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'postgres',
    password: process.env.DATABASE_PASSWORD || 'postgres',
    database: process.env.DATABASE_NAME || 'almyty_test',
  };

  beforeAll(async () => {
    process.env.FRONTEND_URL = 'https://app.almyty.com';
    const bootstrap = new DataSource(connection);
    await bootstrap.initialize();
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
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
    runs = ds.getRepository(AgentRun);
    executions = ds.getRepository(AgentExecution);

    const org = await ds.getRepository(Organization).save({ name: 'run-callback', slug: `run-callback-${Date.now()}`, plan: 'free', isActive: true } as any);
    orgId = org.id;
    const agent = await ds.getRepository(Agent).save({
      name: 'run-callback-agent',
      organizationId: orgId,
      status: AgentStatus.ACTIVE,
      pipeline: { nodes: [], edges: [] },
    } as any);
    agentId = agent.id;
  });

  beforeEach(() => {
    webhooks = new AgentWebhookService();
    // Only the network is stubbed: postCallback's own URL check still runs.
    post = jest.spyOn(webhooks as any, 'post').mockResolvedValue({ status: 200 });
    workers = [0, 1].map(() => new RunCallbackService(webhooks, runs, executions));
    for (const worker of workers) worker.onModuleInit();
  });

  afterEach(() => {
    for (const worker of workers) worker.onModuleDestroy();
  });

  afterAll(async () => {
    restoreEnv('FRONTEND_URL', previousFrontend);
    if (ds?.isInitialized) await ds.destroy();
  });

  const newRun = async (over: Partial<AgentRun> = {}): Promise<AgentRun> =>
    runs.save(
      runs.create({
        agentId,
        organizationId: orgId,
        mode: AgentMode.AUTONOMOUS,
        status: AgentRunStatus.RUNNING,
        input: 'Refund order 1042',
        steps: [],
        currentStep: 0,
        workingMemory: {},
        metadata: {},
        ...over,
      } as Partial<AgentRun>),
    );

  /** Until the listeners have finished with the run (they are not awaited by writeRun). */
  const settled = async (runId: string) => {
    for (let i = 0; i < 100; i++) {
      const row = await runs.findOne({ where: { id: runId } });
      // The direct path marks the delivery pending before it posts.
      if (row?.metadata?.callbackDelivery && row.metadata.callbackDelivery.status !== 'pending') return row;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the callback was never recorded on the run');
  };
  const quiet = () => new Promise((r) => setTimeout(r, 300));

  it('the migration adds the columns, and a run read back does not carry its callback URL', async () => {
    const run = await newRun({ callbackUrl: N8N });
    const read = await runs.findOne({ where: { id: run.id } });
    expect(read).not.toHaveProperty('callbackUrl');
    const stored = await runs.findOne({ where: { id: run.id }, select: { id: true, callbackUrl: true } });
    expect(stored?.callbackUrl).toBe(N8N);
  });

  it('a run that waited for an approval, was approved and completed posts its result exactly once', async () => {
    const run = await newRun({ callbackUrl: N8N });

    await writeRun(runs, { id: run.id }, { status: AgentRunStatus.WAITING_APPROVAL });
    await quiet();
    expect(post).not.toHaveBeenCalled();

    // The approval, as AgentRuntimeService writes it.
    const resumed = await writeRun(runs, { id: run.id, status: AgentRunStatus.WAITING_APPROVAL }, { status: AgentRunStatus.RUNNING });
    expect(resumed?.status).toBe(AgentRunStatus.RUNNING);
    await quiet();
    expect(post).not.toHaveBeenCalled();

    // The last step, and the same step processed a second time.
    const done = { status: AgentRunStatus.COMPLETED, output: { text: 'Refunded.' }, totalCost: 0.0123, executionTime: 4200 };
    await writeRun(runs, { id: run.id }, done);
    await writeRun(runs, { id: run.id }, done);
    const row = await settled(run.id);
    // Whoever else is told the run ended (another worker, a sweep) finds it claimed.
    await Promise.all(workers.map((w) => w.deliverRun(run.id)));
    await quiet();

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(N8N, {
      runId: run.id,
      agentId,
      status: 'completed',
      output: 'Refunded.',
      cost: 0.0123,
      durationMs: 4200,
      error: null,
      runUrl: `https://app.almyty.com/agents/${agentId}/runs/${run.id}`,
    });
    expect(row.deliveredAt).toBeInstanceOf(Date);
    expect(row.metadata.callbackDelivery).toMatchObject({ status: 'delivered', statusCode: 200, attempts: 1 });
  });

  it('a rejected approval ends the run cancelled, and that is posted too', async () => {
    const run = await newRun({ callbackUrl: N8N, status: AgentRunStatus.WAITING_APPROVAL });
    await writeRun(runs, { id: run.id, status: AgentRunStatus.WAITING_APPROVAL }, { status: AgentRunStatus.CANCELLED, error: 'approval rejected' });
    await settled(run.id);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({ runId: run.id, status: 'cancelled', output: null, error: 'approval rejected' });
  });

  it('a loopback callback URL that got onto a run is refused when sending: nothing goes out, and the run says so', async () => {
    const run = await newRun({ callbackUrl: 'http://127.0.0.1:5678/webhook-waiting/42' });
    await writeRun(runs, { id: run.id }, { status: AgentRunStatus.FAILED, error: 'boom' });
    const row = await settled(run.id);
    expect(post).not.toHaveBeenCalled();
    expect(row.metadata.callbackDelivery).toMatchObject({ status: 'blocked', attempts: 0 });
  });

  it('a run without a callback URL posts nothing and leaves its delivery claim for its schedule', async () => {
    const run = await newRun();
    await writeRun(runs, { id: run.id }, { status: AgentRunStatus.COMPLETED, output: 'done' });
    await quiet();
    expect(post).not.toHaveBeenCalled();
    expect((await runs.findOne({ where: { id: run.id } }))?.deliveredAt).toBeNull();
  });

  it('a workflow run is posted once, however many enders hand it on, and its metadata keeps what it had', async () => {
    const execution = await executions.save(
      executions.create({
        agentId,
        organizationId: orgId,
        userId: null as any,
        status: AgentExecutionStatus.COMPLETED,
        input: {},
        output: { message: 'Summarised.' },
        totalCost: 0.002,
        executionTime: 900,
        metadata: { triggerType: 'api' },
        callbackUrl: N8N,
      } as Partial<AgentExecution>),
    );
    await Promise.all([...workers, ...workers].map((w) => w.deliverExecution(execution.id)));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toMatchObject({ runId: execution.id, status: 'completed', output: 'Summarised.', cost: 0.002, durationMs: 900 });
    const row = await executions.findOne({ where: { id: execution.id } });
    expect(row).not.toHaveProperty('callbackUrl');
    expect(row?.callbackSentAt).toBeInstanceOf(Date);
    expect(row?.metadata).toMatchObject({ triggerType: 'api', callbackDelivery: { status: 'delivered', attempts: 1 } });
  });

  it('a workflow run still waiting for a person is not posted', async () => {
    const execution = await executions.save(
      executions.create({
        agentId,
        organizationId: orgId,
        status: AgentExecutionStatus.WAITING_APPROVAL,
        input: {},
        metadata: {},
        callbackUrl: N8N,
      } as Partial<AgentExecution>),
    );
    await workers[0].deliverExecution(execution.id);
    expect(post).not.toHaveBeenCalled();
    expect((await executions.findOne({ where: { id: execution.id } }))?.callbackSentAt).toBeNull();
  });
});
