/**
 * A run's callback on the run-callback queue against real Postgres and
 * real Redis (run-callback.queue.ts, run-callback.processor.ts): the 409
 * n8n answers before its execution reaches the Wait node is retried by
 * the queue, from Redis, so a worker that stops between attempts does not
 * drop the rest. The first worker gets the 409 and is closed; a fresh
 * worker, a new queue connection, service and processor, as a restarted
 * pod would have, makes the next attempt and delivers it, once.
 *
 * Only the network is stubbed (AgentWebhookService.post): the URL check,
 * the claim, the job, its backoff and its retry are the real ones.
 *
 * Gated behind `RUN_DB_INTEGRATION=1`, like the other DB specs. Redis is
 * REDIS_HOST / REDIS_PORT (localhost:6379 by default).
 */
import Bull from 'bull';
import { DataSource, Repository } from 'typeorm';

import { Agent, AgentStatus } from '../../entities/agent.entity';
import { AgentRun, AgentMode, AgentRunStatus } from '../../entities/agent-run.entity';
import { AgentExecution } from '../../entities/agent-execution.entity';
import { Organization } from '../../entities/organization.entity';
import { AgentWebhookService } from '../../modules/agents/agent-webhook.service';
import { RunCallbackService } from '../../modules/agents/run-callback.service';
import { RunCallbackProcessor } from '../../modules/agents/run-callback.processor';
import {
  RUN_CALLBACK_JOB,
  RUN_CALLBACK_QUEUE,
  RunCallbackJobData,
  runCallbackJobId,
  runCallbackJobOptions,
  runCallbackQueueOptions,
} from '../../modules/agents/run-callback.queue';
import { writeRun } from '../../modules/agents/run-event-writer';

const SHOULD_RUN = process.env.RUN_DB_INTEGRATION === '1';
const describeIfDb = SHOULD_RUN ? describe : describe.skip;
const SCHEMA = 'run_callback_queue_test';
const N8N = 'https://n8n.example.com/webhook-waiting/42?signature=tok';
// The production waits are 5s/30s/120s; the queue here waits 1s, long
// enough for the first worker to be closed while the job waits in Redis.
const TEST_DELAYS = [1_000, 1_000, 1_000];

jest.setTimeout(60_000);

describeIfDb('run callback queue survives a worker restart (real Postgres + Redis)', () => {
  let ds: DataSource;
  let runs: Repository<AgentRun>;
  let executions: Repository<AgentExecution>;
  let orgId: string;
  let agentId: string;
  const prefix = `cbq-test-${Date.now()}`;
  const queues: Bull.Queue[] = [];
  const services: RunCallbackService[] = [];

  const connection = {
    type: 'postgres' as const,
    host: process.env.DATABASE_HOST || '127.0.0.1',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USERNAME || 'postgres',
    password: process.env.DATABASE_PASSWORD || 'postgres',
    database: process.env.DATABASE_NAME || 'almyty_test',
  };

  /** A worker as a pod boots one: its own Redis connection, service and processor. */
  const worker = (post: jest.Mock) => {
    const queue = new Bull(RUN_CALLBACK_QUEUE, {
      prefix,
      redis: { host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT || 6379) },
      ...runCallbackQueueOptions(TEST_DELAYS),
    });
    queues.push(queue);
    const webhooks = new AgentWebhookService();
    jest.spyOn(webhooks as any, 'post').mockImplementation(post as any);
    const service = new RunCallbackService(webhooks, runs, executions, undefined, queue);
    services.push(service);
    const processor = new RunCallbackProcessor(service);
    void queue.process(RUN_CALLBACK_JOB, (job: Bull.Job<RunCallbackJobData>) => processor.deliver(job));
    return { queue, service };
  };

  const until = async <T>(what: string, check: () => Promise<T | undefined | null | false>, ms = 15_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  beforeAll(async () => {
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

    const org = await ds.getRepository(Organization).save({ name: 'run-callback-queue', slug: `run-callback-queue-${Date.now()}`, plan: 'free', isActive: true } as any);
    orgId = org.id;
    const agent = await ds.getRepository(Agent).save({
      name: 'run-callback-queue-agent',
      organizationId: orgId,
      status: AgentStatus.ACTIVE,
      pipeline: { nodes: [], edges: [] },
    } as any);
    agentId = agent.id;
  });

  // Each test's workers stop with it, and the queue's keys go with them.
  afterEach(async () => {
    for (const service of services.splice(0)) service.onModuleDestroy();
    const open = queues.splice(0);
    await open[open.length - 1]?.obliterate({ force: true }).catch(() => undefined);
    for (const queue of open) await queue.close().catch(() => undefined);
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('a delivery whose first attempt got a 409 is completed by a fresh worker after the first one is closed, posted once', async () => {
    const run = await runs.save(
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
        callbackUrl: N8N,
      } as unknown as Partial<AgentRun>),
    );
    const jobId = runCallbackJobId('run', run.id);

    // The first worker: n8n has not reached its Wait node yet.
    const notYet = jest.fn(async () => {
      throw Object.assign(new Error('Request failed with status code 409'), { response: { status: 409 } });
    });
    const first = worker(notYet);
    first.service.onModuleInit();
    await writeRun(runs, { id: run.id }, { status: AgentRunStatus.COMPLETED, output: { text: 'Refunded.' }, totalCost: 0.0123, executionTime: 4200 });

    // The 409 is in, and the job waits in Redis for its next attempt.
    await until('the first attempt', async () => notYet.mock.calls.length === 1 && (await first.queue.getJob(jobId))?.getState().then((s) => s === 'delayed'));
    const pending = await until('the pending outcome', async () => (await runs.findOne({ where: { id: run.id } }))?.metadata?.callbackDelivery);
    expect(pending).toMatchObject({ status: 'pending', statusCode: 409, attempts: 1, via: 'queue' });

    // The job holds the run, not the URL with its token.
    const job = await first.queue.getJob(jobId);
    expect(job!.data).toEqual({ kind: 'run', id: run.id });
    expect(JSON.stringify(job!.data)).not.toContain('signature');

    // Enqueueing the same run again is a no-op: still the one job.
    await first.queue.add(RUN_CALLBACK_JOB, { kind: 'run', id: run.id }, runCallbackJobOptions('run', run.id));
    const counts = await first.queue.getJobCounts();
    expect(counts).toMatchObject({ waiting: 0, active: 0, delayed: 1 });

    // The worker stops (a deploy, an OOM kill): its queue connection closes.
    first.service.onModuleDestroy();
    await first.queue.close();

    // A fresh worker comes up; n8n is waiting now.
    const answered = jest.fn(async () => ({ status: 200 }));
    const second = worker(answered);
    const delivered = await until('the delivery', async () => {
      const outcome = (await runs.findOne({ where: { id: run.id } }))?.metadata?.callbackDelivery;
      return outcome?.status === 'delivered' ? outcome : undefined;
    });
    expect(delivered).toMatchObject({ status: 'delivered', statusCode: 200, attempts: 2, via: 'queue' });
    expect(answered).toHaveBeenCalledTimes(1);
    expect(answered).toHaveBeenCalledWith(N8N, {
      runId: run.id,
      agentId,
      status: 'completed',
      output: 'Refunded.',
      cost: 0.0123,
      durationMs: 4200,
      error: null,
      runUrl: null,
    });
    await until('the job to complete', async () => (await second.queue.getJob(jobId))?.getState().then((s) => s === 'completed'));

    // Nothing more goes out: the job is done and the claim holds.
    await second.service.deliverRun(run.id);
    await new Promise((r) => setTimeout(r, TEST_DELAYS[0] + 500));
    expect(notYet).toHaveBeenCalledTimes(1);
    expect(answered).toHaveBeenCalledTimes(1);
  });

  it('a final answer is not retried by the queue: one POST, the job completes', async () => {
    const run = await runs.save(
      runs.create({
        agentId,
        organizationId: orgId,
        mode: AgentMode.AUTONOMOUS,
        status: AgentRunStatus.COMPLETED,
        input: 'x',
        steps: [],
        currentStep: 0,
        workingMemory: {},
        metadata: {},
        output: 'done',
        callbackUrl: N8N,
      } as unknown as Partial<AgentRun>),
    );
    const gone = jest.fn(async () => {
      throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } });
    });
    const only = worker(gone);
    await only.service.deliverRun(run.id);
    const outcome = await until('the outcome', async () => {
      const o = (await runs.findOne({ where: { id: run.id } }))?.metadata?.callbackDelivery;
      return o?.status === 'failed' ? o : undefined;
    });
    expect(outcome).toMatchObject({ status: 'failed', statusCode: 404, attempts: 1, via: 'queue' });
    const job = await only.queue.getJob(runCallbackJobId('run', run.id));
    await until('the job to complete', async () => job?.getState().then((s) => s === 'completed'));
    await new Promise((r) => setTimeout(r, TEST_DELAYS[0] + 500));
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
