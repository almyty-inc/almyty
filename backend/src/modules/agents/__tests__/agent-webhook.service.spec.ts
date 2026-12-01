import axios from 'axios';
import { AgentWebhookService } from '../agent-webhook.service';
import { ssrfSafeHttpAgent, ssrfSafeHttpsAgent } from '../../../common/security/ssrf-safe-agent';

// Factory mock — axios is a default export with methods on the function
// itself; the bare jest.mock('axios') leaves axios.post undefined.
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: jest.fn(),
  },
}));

const mockedAxios = axios as unknown as { post: jest.Mock };

describe('AgentWebhookService', () => {
  let service: AgentWebhookService;
  let executions: { update: jest.Mock };

  beforeEach(() => {
    executions = { update: jest.fn().mockResolvedValue(undefined) };
    service = new AgentWebhookService(executions as any);
    mockedAxios.post.mockReset();
    mockedAxios.post.mockResolvedValue({ data: 'ok' });
  });

  function makeAgent(overrides: any = {}): any {
    return {
      id: 'agent-1',
      name: 'Test Agent',
      webhookUrl: 'https://example.com/hook',
      ...overrides,
    };
  }

  function makeExecution(overrides: any = {}): any {
    return {
      id: 'exec-1',
      status: 'completed',
      output: 'hello',
      executionTime: 1234,
      totalCost: 0.01,
      totalTokens: 50,
      error: null,
      ...overrides,
    };
  }

  // ── A scheduled run goes to the webhook only when it was chosen ──

  describe('a scheduled run', () => {
    const scheduled = makeExecution({ metadata: { triggerType: 'scheduled' } });

    it('is sent when its schedule sends the result to the webhook', async () => {
      await service.sendExecutionWebhook(makeAgent({ settings: { schedule: { enabled: true, deliverTo: { kind: 'webhook' } } } }), scheduled);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a channel', { kind: 'channel', channelId: 'ch-1', to: 'C1' }],
      ['nowhere but the run history', null],
    ])('is not sent when its schedule sends the result to %s', async (_label, deliverTo) => {
      await service.sendExecutionWebhook(makeAgent({ settings: { schedule: { enabled: true, deliverTo } } }), scheduled);
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('an autonomous run whose schedule chose the webhook is sent, and recorded where the caller says', async () => {
      const record = jest.fn(async () => undefined);
      await service.sendExecutionWebhook(makeAgent(), scheduled, { chosen: true, record });
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ status: 'delivered' }));
      expect(executions.update).not.toHaveBeenCalled();
    });

    it('any other run is sent as before', async () => {
      await service.sendExecutionWebhook(makeAgent({ settings: { schedule: { enabled: true, deliverTo: null } } }), makeExecution({ metadata: { triggerType: 'api' } }));
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });
  // ── No-op when unconfigured ─────────────────────────────────────────

  it('does nothing when webhookUrl is empty', async () => {
    await service.sendExecutionWebhook(makeAgent({ webhookUrl: '' }), makeExecution());
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  // ── SSRF protection ─────────────────────────────────────────────────

  describe('SSRF protection', () => {
    it.each([
      ['localhost',           'http://localhost:8080/hook'],
      ['127.0.0.1',           'http://127.0.0.1/hook'],
      ['private 10.x',        'http://10.0.0.1/hook'],
      ['private 192.168.x',   'http://192.168.1.1/hook'],
      ['link-local',          'http://169.254.169.254/latest/meta-data/'],
      ['IPv6 loopback',       'http://[::1]/hook'],
      ['file://',             'file:///etc/passwd'],
      ['gopher://',           'gopher://internal/'],
      ['embedded creds',      'http://user:pass@example.com/'],
    ])('blocks %s', async (_label, url) => {
      await service.sendExecutionWebhook(makeAgent({ webhookUrl: url }), makeExecution());
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('allows a normal public HTTPS URL', async () => {
      await service.sendExecutionWebhook(
        makeAgent({ webhookUrl: 'https://hooks.example.com/cb' }),
        makeExecution(),
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    // validateUrl judges the name as a string. A public webhook host whose
    // A record answers 169.254.169.254 passed it and was posted to; the
    // pinned agents re-check the resolved address at connect.
    it('pins DNS and refuses redirects on delivery', async () => {
      await service.sendExecutionWebhook(makeAgent(), makeExecution());
      const axiosOpts = mockedAxios.post.mock.calls[0][2];
      expect(axiosOpts.httpAgent).toBe(ssrfSafeHttpAgent);
      expect(axiosOpts.httpsAgent).toBe(ssrfSafeHttpsAgent);
      expect(axiosOpts.maxRedirects).toBe(0);
    });
  });

  // ── Payload size caps ───────────────────────────────────────────────

  describe('payload caps', () => {
    it('passes maxContentLength + maxBodyLength to axios', async () => {
      await service.sendExecutionWebhook(makeAgent(), makeExecution());

      const axiosOpts = mockedAxios.post.mock.calls[0][2];
      expect(axiosOpts).toMatchObject({
        timeout: 5000,
        maxContentLength: expect.any(Number),
        maxBodyLength: expect.any(Number),
      });
      expect(axiosOpts!.maxContentLength).toBeLessThanOrEqual(64 * 1024);
      expect(axiosOpts!.maxBodyLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    });
  });

  // ── Output / error truncation ──────────────────────────────────────

  describe('payload truncation', () => {
    it('truncates a giant string output', async () => {
      const huge = 'x'.repeat(500 * 1024); // 500KB
      await service.sendExecutionWebhook(makeAgent(), makeExecution({ output: huge }));

      const body = mockedAxios.post.mock.calls[0][1] as any;
      expect(body.execution.output.length).toBeLessThan(huge.length);
      expect(body.execution.output).toContain('truncated');
    });

    it('truncates a long error message', async () => {
      const longErr = 'stack trace '.repeat(500);
      await service.sendExecutionWebhook(makeAgent(), makeExecution({ error: longErr }));

      const body = mockedAxios.post.mock.calls[0][1] as any;
      expect(body.execution.error.length).toBeLessThan(longErr.length);
      expect(body.execution.error).toContain('truncated');
    });

    it('JSON-stringifies and truncates an oversized object output', async () => {
      const fatObject = { items: Array.from({ length: 100_000 }, (_, i) => ({ i })) };
      await service.sendExecutionWebhook(makeAgent(), makeExecution({ output: fatObject }));

      const body = mockedAxios.post.mock.calls[0][1] as any;
      expect(typeof body.execution.output).toBe('string');
      expect(body.execution.output).toContain('truncated');
    });

    it('leaves small outputs untouched', async () => {
      await service.sendExecutionWebhook(makeAgent(), makeExecution({ output: 'small' }));
      const body = mockedAxios.post.mock.calls[0][1] as any;
      expect(body.execution.output).toBe('small');
    });
  });

  // ── Failure swallowing ──────────────────────────────────────────────

  it('does not throw if axios rejects', async () => {
    mockedAxios.post.mockRejectedValue(new Error('boom'));
    await expect(
      service.sendExecutionWebhook(makeAgent(), makeExecution()),
    ).resolves.not.toThrow();
  });

  /**
   * A webhook that stops arriving.
   *
   * Refusing an invalid URL at save time covers the typo. It does
   * nothing for a receiver that starts returning 500s a week later:
   * every failure was a logger.warn and nothing else, so the agent kept
   * reporting "completed", the webhook kept reading as configured, and
   * zero deliveries landed with no trace anywhere a user can see.
   */
  describe('recording what became of the delivery', () => {
    it('stamps a success on the run', async () => {
      mockedAxios.post.mockResolvedValue({ status: 200, data: 'ok' });

      await service.sendExecutionWebhook(makeAgent(), makeExecution());

      expect(executions.update).toHaveBeenCalledWith(
        'exec-1',
        expect.objectContaining({
          metadata: expect.objectContaining({
            webhookDelivery: expect.objectContaining({ status: 'delivered', statusCode: 200 }),
          }),
        }),
      );
    });

    it('stamps the failure, with the reason, instead of only logging it', async () => {
      mockedAxios.post.mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED'), { response: { status: 500 } }),
      );

      await service.sendExecutionWebhook(makeAgent(), makeExecution());

      const delivery = executions.update.mock.calls[0][1].metadata.webhookDelivery;
      expect(delivery.status).toBe('failed');
      expect(delivery.statusCode).toBe(500);
      expect(delivery.error).toMatch(/ECONNREFUSED/);
    });

    it('stamps a blocked URL too, which the SSRF guard used to drop in silence', async () => {
      await service.sendExecutionWebhook(
        makeAgent({ webhookUrl: 'http://169.254.169.254/latest/meta-data' }),
        makeExecution(),
      );

      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(executions.update.mock.calls[0][1].metadata.webhookDelivery.status).toBe('blocked');
    });

    it('never lets recording the outcome fail the delivery path', async () => {
      executions.update.mockRejectedValue(new Error('db down'));
      mockedAxios.post.mockResolvedValue({ status: 200, data: 'ok' });

      await expect(
        service.sendExecutionWebhook(makeAgent(), makeExecution()),
      ).resolves.toBeUndefined();
    });
  });
});

// ── A run's callback URL (run-callback.service.ts) ──

describe('AgentWebhookService.postCallback', () => {
  const N8N = 'https://n8n.example.com/webhook-waiting/42?signature=tok';
  const body = { runId: 'run-1', status: 'completed', output: '42' };
  let service: AgentWebhookService;
  let sleep: jest.Mock;

  beforeEach(() => {
    service = new AgentWebhookService();
    sleep = jest.fn(async () => undefined);
    mockedAxios.post.mockReset();
  });

  const answer = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

  it('posts the body once, through the pinned agents with redirects off', async () => {
    mockedAxios.post.mockResolvedValue({ status: 200 });
    const outcome = await service.postCallback(N8N, body, { sleep });
    expect(outcome).toMatchObject({ status: 'delivered', statusCode: 200, attempts: 1 });
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    const [url, sent, config] = mockedAxios.post.mock.calls[0];
    expect(url).toBe(N8N);
    expect(sent).toEqual(body);
    expect(config).toMatchObject({ maxRedirects: 0, httpAgent: ssrfSafeHttpAgent, httpsAgent: ssrfSafeHttpsAgent });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('tries again while n8n says the execution has not reached its Wait node yet (409)', async () => {
    mockedAxios.post.mockRejectedValueOnce(answer(409)).mockRejectedValueOnce(answer(409)).mockResolvedValue({ status: 200 });
    const outcome = await service.postCallback(N8N, body, { sleep, retryDelaysMs: [5, 30, 120] });
    expect(outcome).toMatchObject({ status: 'delivered', attempts: 3 });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([5, 30]);
  });

  it('gives up after the last retry on no answer, a 429 or a 5xx', async () => {
    mockedAxios.post
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockRejectedValueOnce(answer(429))
      .mockRejectedValueOnce(answer(502))
      .mockRejectedValue(answer(503));
    const outcome = await service.postCallback(N8N, body, { sleep, retryDelaysMs: [1, 2, 3] });
    expect(outcome).toMatchObject({ status: 'failed', statusCode: 503, attempts: 4 });
    expect(mockedAxios.post).toHaveBeenCalledTimes(4);
  });

  it('a name that resolves to a private address is blocked at connect, and not tried again', async () => {
    mockedAxios.post.mockRejectedValue(Object.assign(new Error('Blocked private address 10.0.0.8'), { code: 'ERR_SSRF_BLOCKED' }));
    const outcome = await service.postCallback('https://n8n.internal-but-public-looking.example/webhook-waiting/42', body, { sleep });
    expect(outcome).toMatchObject({ status: 'blocked', attempts: 1 });
    expect(sleep).not.toHaveBeenCalled();
  });
  it('does not try again on any other answer (a 404: the execution is gone; a 401: wrong token)', async () => {
    for (const status of [404, 401, 400]) {
      mockedAxios.post.mockReset();
      mockedAxios.post.mockRejectedValue(answer(status));
      const outcome = await service.postCallback(N8N, body, { sleep });
      expect(outcome).toMatchObject({ status: 'failed', statusCode: status, attempts: 1 });
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    }
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1:5678/webhook-waiting/42',
    'http://localhost:5678/webhook-waiting/42',
    'http://10.0.0.8/webhook-waiting/42',
    'http://192.168.1.20:5678/webhook-waiting/42',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]:5678/webhook-waiting/42',
  ])('refuses a private or loopback URL without sending anything: %s', async (url) => {
    const outcome = await service.postCallback(url, body, { sleep });
    expect(outcome).toMatchObject({ status: 'blocked', attempts: 0 });
    expect(outcome.error).toMatch(/Blocked/);
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });
});
