/**
 * A run's callback on the run-callback queue (run-callback.queue.ts,
 * run-callback.processor.ts, RunCallbackService): what the job holds, how
 * it is retried, which answers end it, and the direct post when the queue
 * cannot take it. Surviving a worker restart against real Redis:
 * src/test/integration/run-callback-queue.integration.spec.ts.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import axios from 'axios';

import { AgentWebhookService, CALLBACK_RETRY_DELAYS_MS, CallbackTry } from '../agent-webhook.service';
import { CALLBACK_ENQUEUE_TIMEOUT_MS, RunCallbackService } from '../run-callback.service';
import { CallbackRetry, RunCallbackProcessor } from '../run-callback.processor';
import {
  RUN_CALLBACK_BACKOFF,
  RUN_CALLBACK_JOB,
  RUN_CALLBACK_QUEUE,
  runCallbackBackoff,
  runCallbackJobId,
  runCallbackJobOptions,
  runCallbackQueueOptions,
} from '../run-callback.queue';
import * as writer from '../run-event-writer';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const N8N = 'https://n8n.example.com/webhook-waiting/42?signature=tok';
const finished = { id: 'run-1', agentId: 'a-1', status: 'completed', output: 'Refunded.', error: null, totalCost: 0.01, executionTime: 900, callbackUrl: N8N };

describe('the run-callback queue', () => {
  it('one job per run: the id is the run, so a second enqueue of it is the same job', () => {
    expect(runCallbackJobId('run', 'run-1')).toBe('callback:run:run-1');
    expect(runCallbackJobId('run', 'run-1')).toBe(runCallbackJobId('run', 'run-1'));
    expect(runCallbackJobId('execution', 'run-1')).not.toBe(runCallbackJobId('run', 'run-1'));
  });

  it('the first attempt and one after each retry delay, on the queue backoff, kept bounded', () => {
    expect(runCallbackJobOptions('run', 'run-1')).toEqual({
      jobId: 'callback:run:run-1',
      attempts: CALLBACK_RETRY_DELAYS_MS.length + 1,
      backoff: { type: RUN_CALLBACK_BACKOFF },
      removeOnComplete: 100,
      removeOnFail: 100,
    });
    expect(CALLBACK_RETRY_DELAYS_MS).toEqual([5_000, 30_000, 120_000]);
  });

  it('waits 5s, 30s and 120s after the first, second and third failed attempt, then stops', () => {
    const backoff = runCallbackBackoff();
    expect([1, 2, 3].map(backoff)).toEqual([5_000, 30_000, 120_000]);
    expect(backoff(4)).toBe(-1);
    expect(backoff(0)).toBe(-1);
  });

  it('the backoff is registered on the queue, where Bull looks a custom one up', () => {
    const strategy = runCallbackQueueOptions().settings!.backoffStrategies![RUN_CALLBACK_BACKOFF];
    expect(strategy(2, new Error('409'))).toBe(30_000);
    const module = readFileSync(join(__dirname, '..', 'agents.module.ts'), 'utf8');
    expect(module).toMatch(/BullModule\.registerQueue\(\{ name: RUN_CALLBACK_QUEUE, \.\.\.runCallbackQueueOptions\(\) \}\)/);
    expect(module).toMatch(/^\s+RunCallbackProcessor,$/m);
    expect(RUN_CALLBACK_QUEUE).toBe('run-callback');
  });
});

describe('RunCallbackService: a claimed delivery goes onto the queue', () => {
  let claim: jest.SpyInstance;

  beforeEach(() => {
    claim = jest.spyOn(writer, 'claimDelivery').mockResolvedValue(true);
  });
  afterEach(() => jest.restoreAllMocks());

  const service = (queue: any, webhooks: any = { postCallback: jest.fn(), tryCallback: jest.fn() }) => {
    const runs = { findOne: jest.fn(async () => ({ ...finished })) };
    const svc = new RunCallbackService(webhooks, runs as any, {} as any, undefined, queue);
    const record = jest.spyOn(svc as any, 'record').mockResolvedValue(undefined);
    return { svc, runs, webhooks, record };
  };

  it('enqueues the run id and kind, never the URL, under the run job id, and posts nothing itself', async () => {
    const queue = { add: jest.fn(async () => ({ id: 'callback:run:run-1' })) };
    const { svc, webhooks, record } = service(queue);
    await svc.deliverRun('run-1');

    expect(claim).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(RUN_CALLBACK_JOB, { kind: 'run', id: 'run-1' }, runCallbackJobOptions('run', 'run-1'));
    expect(JSON.stringify((queue.add.mock.calls[0] as any[])[1])).not.toContain('signature');
    expect(webhooks.postCallback).not.toHaveBeenCalled();
    expect(webhooks.tryCallback).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('a run whose claim another worker won is not enqueued', async () => {
    claim.mockResolvedValue(false);
    const queue = { add: jest.fn() };
    await service(queue).svc.deliverRun('run-1');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('when the queue refuses (Redis down) it is posted directly, and the run says so', async () => {
    const queue = { add: jest.fn(async () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:6379'))) };
    const webhooks = { postCallback: jest.fn(async () => ({ status: 'delivered', statusCode: 200, attempts: 1, at: 'now' })) };
    const { svc, record } = service(queue, webhooks);
    await svc.deliverRun('run-1');

    expect(webhooks.postCallback).toHaveBeenCalledWith(N8N, expect.objectContaining({ runId: 'run-1', status: 'completed', output: 'Refunded.' }));
    // Marked before the post, so a job that reached the queue after all leaves it alone.
    expect(record.mock.calls[0]).toEqual(['run', 'run-1', expect.objectContaining({ status: 'pending', via: 'direct', queueError: 'connect ECONNREFUSED 127.0.0.1:6379' })]);
    expect(record.mock.calls[1]).toEqual([
      'run',
      'run-1',
      expect.objectContaining({ status: 'delivered', attempts: 1, via: 'direct', queueError: 'connect ECONNREFUSED 127.0.0.1:6379' }),
    ]);
  });

  it('when the queue does not answer in time it is posted directly too', async () => {
    jest.useFakeTimers();
    try {
      const queue = { add: jest.fn(() => new Promise(() => undefined)) };
      const webhooks = { postCallback: jest.fn(async () => ({ status: 'delivered', attempts: 1, at: 'now' })) };
      const { svc, record } = service(queue, webhooks);
      const done = svc.deliverRun('run-1');
      await jest.advanceTimersByTimeAsync(CALLBACK_ENQUEUE_TIMEOUT_MS + 1);
      await done;
      expect(webhooks.postCallback).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[1][2]).toMatchObject({ via: 'direct', queueError: expect.stringMatching(/did not answer/) });
    } finally {
      jest.useRealTimers();
    }
  });

  it('without a queue at all it is posted directly', async () => {
    const webhooks = { postCallback: jest.fn(async () => ({ status: 'failed', statusCode: 404, attempts: 1, at: 'now' })) };
    const { svc, record } = service(undefined, webhooks);
    await svc.deliverRun('run-1');
    expect(webhooks.postCallback).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[1][2]).toMatchObject({ status: 'failed', via: 'direct', queueError: expect.any(String) });
  });
});

describe('RunCallbackService.attemptQueued: one POST per job attempt', () => {
  const tried = (t: Partial<CallbackTry>): CallbackTry => ({ status: 'failed', posted: true, retryable: false, ...t });

  const service = (answer: CallbackTry, row: any = { ...finished, metadata: {} }) => {
    const webhooks = { tryCallback: jest.fn(async () => answer), postCallback: jest.fn() };
    const runs = { findOne: jest.fn(async () => row) };
    const svc = new RunCallbackService(webhooks as any, runs as any, {} as any);
    const record = jest.spyOn(svc as any, 'record').mockResolvedValue(undefined);
    return { svc, webhooks, runs, record };
  };

  it('reads the URL from the row, explicitly, since the run does not carry it by default', async () => {
    const { svc, runs, webhooks } = service(tried({ status: 'delivered', statusCode: 200 }));
    await svc.attemptQueued({ kind: 'run', id: 'run-1' }, 1, 4);
    expect((runs.findOne.mock.calls[0] as any)[0].select).toMatchObject({ callbackUrl: true, metadata: true });
    expect(webhooks.tryCallback).toHaveBeenCalledWith(N8N, expect.objectContaining({ runId: 'run-1' }));
    expect(webhooks.postCallback).not.toHaveBeenCalled();
  });

  it('a 409 with attempts left asks the queue for another, and says the delivery is pending', async () => {
    const { svc, record } = service(tried({ statusCode: 409, retryable: true, error: 'Request failed with status code 409' }));
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 1, 4)).resolves.toBe('retry');
    expect(record).toHaveBeenCalledWith('run', 'run-1', expect.objectContaining({ status: 'pending', statusCode: 409, attempts: 1, via: 'queue' }));
  });

  it('no answer, a 429 or a 5xx on the last attempt is final', async () => {
    const { svc, record } = service(tried({ statusCode: 503, retryable: true }));
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 4, 4)).resolves.toBe('done');
    expect(record).toHaveBeenCalledWith('run', 'run-1', expect.objectContaining({ status: 'failed', statusCode: 503, attempts: 4, via: 'queue' }));
  });

  it.each([404, 401, 400])('any other answer (%s) is final on the first attempt', async (statusCode) => {
    const { svc, record } = service(tried({ statusCode, retryable: false }));
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 1, 4)).resolves.toBe('done');
    expect(record).toHaveBeenCalledWith('run', 'run-1', expect.objectContaining({ status: 'failed', statusCode, attempts: 1 }));
  });

  it('a URL blocked by the SSRF gate is final, and nothing was sent', async () => {
    const { svc, record } = service(tried({ status: 'blocked', posted: false, error: 'Blocked' }));
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 1, 4)).resolves.toBe('done');
    expect(record).toHaveBeenCalledWith('run', 'run-1', expect.objectContaining({ status: 'blocked', attempts: 0 }));
  });

  it('a delivery that succeeds on the third attempt counts three', async () => {
    const { svc, record } = service(tried({ status: 'delivered', statusCode: 200 }));
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 3, 4)).resolves.toBe('done');
    expect(record).toHaveBeenCalledWith('run', 'run-1', expect.objectContaining({ status: 'delivered', attempts: 3, via: 'queue' }));
  });

  it.each([
    ['delivered by an earlier run of this job', { status: 'delivered', attempts: 1, via: 'queue' }],
    ['posted directly because the queue did not answer', { status: 'pending', attempts: 0, via: 'direct' }],
  ])('a delivery already settled (%s) is not posted again', async (_why, callbackDelivery) => {
    const { svc, webhooks } = service(tried({ status: 'delivered' }), { ...finished, metadata: { callbackDelivery } });
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 1, 4)).resolves.toBe('done');
    expect(webhooks.tryCallback).not.toHaveBeenCalled();
  });

  it('a failure to record after posting does not make the queue post it again', async () => {
    const { svc, record } = service(tried({ status: 'delivered', statusCode: 200 }));
    record.mockRejectedValue(new Error('connection lost'));
    await expect(svc.attemptQueued({ kind: 'run', id: 'run-1' }, 1, 4)).resolves.toBe('done');
  });

  it('a workflow run is read from the executions', async () => {
    const webhooks = { tryCallback: jest.fn(async () => tried({ status: 'delivered' })) };
    const executions = { findOne: jest.fn(async () => ({ ...finished, id: 'e-1', metadata: null })) };
    const svc = new RunCallbackService(webhooks as any, {} as any, executions as any);
    jest.spyOn(svc as any, 'record').mockResolvedValue(undefined);
    await expect(svc.attemptQueued({ kind: 'execution', id: 'e-1' }, 1, 4)).resolves.toBe('done');
    expect((executions.findOne.mock.calls[0] as any)[0].select.callbackUrl).toBe(true);
    expect(webhooks.tryCallback).toHaveBeenCalledWith(N8N, expect.objectContaining({ runId: 'e-1' }));
  });
});

describe('RunCallbackProcessor', () => {
  const job = (attemptsMade: number) => ({ data: { kind: 'run', id: 'run-1' }, attemptsMade, opts: { attempts: 4 } }) as any;

  it('fails the attempt when it is worth another, so the queue retries it after its backoff', async () => {
    const callbacks = { attemptQueued: jest.fn(async () => 'retry') };
    const error = await new RunCallbackProcessor(callbacks as any).deliver(job(1)).catch((e) => e);
    expect(error).toBeInstanceOf(CallbackRetry);
    expect(error.message).not.toContain('signature');
    expect(callbacks.attemptQueued).toHaveBeenCalledWith({ kind: 'run', id: 'run-1' }, 2, 4);
  });

  it('completes the job on a final answer, so the queue never tries it again', async () => {
    const callbacks = { attemptQueued: jest.fn(async () => 'done') };
    await expect(new RunCallbackProcessor(callbacks as any).deliver(job(0))).resolves.toBeUndefined();
  });
});

describe('AgentWebhookService.tryCallback', () => {
  const service = new AgentWebhookService();
  const answer = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
  beforeEach(() => mockedAxios.post.mockReset());

  it.each([
    [409, true],
    [429, true],
    [500, true],
    [503, true],
    [404, false],
    [401, false],
    [400, false],
  ])('a %s is retryable: %s', async (status, retryable) => {
    mockedAxios.post.mockRejectedValue(answer(status));
    await expect(service.tryCallback(N8N, {})).resolves.toMatchObject({ status: 'failed', statusCode: status, posted: true, retryable });
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  it('no answer at all is retryable; a private address at connect is blocked and is not', async () => {
    mockedAxios.post.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(service.tryCallback(N8N, {})).resolves.toMatchObject({ status: 'failed', retryable: true });
    mockedAxios.post.mockRejectedValueOnce(Object.assign(new Error('Blocked private address'), { code: 'ERR_SSRF_BLOCKED' }));
    await expect(service.tryCallback(N8N, {})).resolves.toMatchObject({ status: 'blocked', retryable: false });
  });

  it('posts once with redirects off; a loopback URL is not sent at all', async () => {
    mockedAxios.post.mockResolvedValue({ status: 200 });
    await expect(service.tryCallback(N8N, { a: 1 })).resolves.toMatchObject({ status: 'delivered', statusCode: 200, posted: true, retryable: false });
    expect((mockedAxios.post.mock.calls[0] as any[])[2]).toMatchObject({ maxRedirects: 0 });
    mockedAxios.post.mockClear();
    await expect(service.tryCallback('http://127.0.0.1:5678/webhook-waiting/42', {})).resolves.toMatchObject({ status: 'blocked', posted: false });
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });
});
