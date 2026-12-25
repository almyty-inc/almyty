import { A2AServerService } from '../a2a-server.service';
import { A2AAgentCardService } from '../a2a-agent-card.service';
import { agentRunToTask, structuredDataOf } from '../a2a-task.mapper';
import { AgentRuntimeEventsHelper } from '../../agents/agent-runtime-events.helper';
import { fakeRedisStreams } from '../../../test/fake-redis-streams';

/**
 * What an external A2A caller sees of a task: the stream of a run that
 * steps on another pod, a provider-side approval, the history and the
 * metadata. Found filming an official a2a-sdk client asking an agent for a
 * quote whose discount needed a person's approval.
 */

const RUN_ID = '00000000-0000-0000-0000-0000000000bb';
const gateway: any = { id: 'gw-1', agentId: 'agent-1', organizationId: 'org-1', authConfigs: [], endpoint: '/a2a' };
const org: any = { id: 'org-1', name: 'Northwind', slug: 'northwind' };

const makeRun = (overrides: any = {}) => ({
  id: RUN_ID,
  agentId: 'agent-1',
  organizationId: 'org-1',
  conversationId: '00000000-0000-0000-0000-0000000000cc',
  status: 'running',
  output: null,
  error: null,
  metadata: {},
  totalCost: 0.05612,
  totalTokens: 4123,
  executionTime: 1234,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:05.000Z'),
  isDone() {
    return ['completed', 'failed', 'cancelled', 'timeout'].includes(this.status);
  },
  ...overrides,
});

const makeRes = () => {
  const writes: string[] = [];
  return {
    writes,
    json: jest.fn(),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => {
      writes.push(chunk);
      return true;
    }),
    end: jest.fn(function (this: any) {
      this.writableEnded = true;
    }),
    writableEnded: false,
    destroyed: false,
  };
};

const frames = (res: { writes: string[] }) =>
  res.writes.filter((w) => w.startsWith('data: ')).map((w) => JSON.parse(w.slice(6)).result);

/** One line per frame: what a client would log. */
const describeFrame = (f: any): string => {
  if (f.task) return `task ${f.task.status.state}`;
  if (f.artifactUpdate) return `artifact ${f.artifactUpdate.artifact.parts.map((p: any) => (p.data ? 'data' : 'text')).join('+')}`;
  const text = f.statusUpdate.status.message?.parts?.[0]?.text;
  return `status ${f.statusUpdate.status.state}${text ? ` "${text}"` : ''}`;
};

const until = async (check: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

const QUOTE = 'Here is your quote.\n\n```json\n{"sku":"NW-100","quantity":500,"unitPrice":4.75,"discountPercent":5}\n```';

describe('A2A streams follow the run through Redis, across pods', () => {
  let redis: ReturnType<typeof fakeRedisStreams>;
  let podA: AgentRuntimeEventsHelper;
  let podB: AgentRuntimeEventsHelper;
  let current: any;

  /** The A2A server on pod B; the run steps on pod A. */
  const serverOnPodB = (startRun = jest.fn(async () => current)) => {
    const runtime: any = {
      startRun,
      getRun: jest.fn(async () => current),
      sendInput: jest.fn(),
      cancelRun: jest.fn(),
      getRunEmitter: (id: string) => podB.getRunEmitter(id),
      subscribeRunEvents: (...args: any[]) => (podB.subscribeRunEvents as any)(...args),
    };
    const runs: any = { findOne: jest.fn(async () => current) };
    const svc = new A2AServerService(runtime, new A2AAgentCardService(), runs, { findOne: jest.fn() } as any, {
      find: jest.fn(async () => []),
    } as any);
    return { svc, runtime };
  };

  beforeEach(() => {
    redis = fakeRedisStreams();
    podA = new AgentRuntimeEventsHelper({} as any, redis);
    podB = new AgentRuntimeEventsHelper({} as any, redis);
    current = makeRun();
  });

  it('delivers WORKING, the wait for approval, the artifact and COMPLETED in order, then ends', async () => {
    // The run's emitter lives on pod A only: pod B must read Redis.
    podA.ensureRunEmitter(RUN_ID);
    expect(podB.getRunEmitter(RUN_ID)).toBeNull();
    const { svc } = serverOnPodB();
    const res = makeRes();
    const done = svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SendStreamingMessage', id: 'q1', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Quote 500 NW-100, 10% off?' }] } } },
      res as any,
      { org, agent: {}, baseUrl: 'https://api.example.com', policy: null },
    );
    await until(() => frames(res).length >= 2);

    current = makeRun({ status: 'waiting_approval' });
    podA.emitEvent(RUN_ID, 'step.completed', { step: 2, status: 'waiting_approval' });
    await until(() => frames(res).length >= 3);

    current = makeRun({ status: 'running' });
    podA.emitEvent(RUN_ID, 'approval.decided', { status: 'approved' });
    await until(() => frames(res).length >= 4);

    current = makeRun({ status: 'completed', output: QUOTE });
    podA.emitEvent(RUN_ID, 'run.completed', {});
    await done;

    expect(frames(res).map(describeFrame)).toEqual([
      'task TASK_STATE_SUBMITTED',
      'status TASK_STATE_WORKING',
      'status TASK_STATE_WORKING "Waiting for approval from the Northwind team"',
      'status TASK_STATE_WORKING',
      'artifact text+data',
      `status TASK_STATE_COMPLETED "${QUOTE}"`,
    ]);
    expect(res.end).toHaveBeenCalledTimes(1);
    const endAt = (res.end as jest.Mock).mock.invocationCallOrder[0];
    for (const at of (res.write as jest.Mock).mock.invocationCallOrder) expect(at).toBeLessThan(endAt);
    const artifact = frames(res).find((f) => f.artifactUpdate).artifactUpdate;
    expect(artifact.lastChunk).toBe(true);
    expect(artifact.artifact.parts[1].data).toEqual({ sku: 'NW-100', quantity: 500, unitPrice: 4.75, discountPercent: 5 });
  });

  it('SubscribeToTask replays from the run event log and follows it to the end', async () => {
    // Everything so far happened on pod A before the caller re-attached.
    current = makeRun({ status: 'waiting_approval' });
    podA.emitEvent(RUN_ID, 'step.completed', { step: 1, status: 'waiting_approval' });
    const { svc } = serverOnPodB();
    const res = makeRes();
    const done = svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SubscribeToTask', id: 2, params: { id: RUN_ID } },
      res as any,
      { org, agent: {}, baseUrl: 'https://api.example.com', policy: null },
    );
    await until(() => frames(res).length >= 2);
    current = makeRun({ status: 'completed', output: 'Done.' });
    podA.emitEvent(RUN_ID, 'run.completed', {});
    await done;

    expect(frames(res).map(describeFrame)).toEqual([
      'task TASK_STATE_WORKING',
      'status TASK_STATE_WORKING "Waiting for approval from the Northwind team"',
      'artifact text',
      'status TASK_STATE_COMPLETED "Done."',
    ]);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('ends the stream at INPUT_REQUIRED, where the caller has to answer', async () => {
    const { svc } = serverOnPodB();
    const res = makeRes();
    const done = svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SendStreamingMessage', id: 3, params: { message: { parts: [{ text: 'quote?' }] } } },
      res as any,
    );
    await until(() => frames(res).length >= 2);
    current = makeRun({ status: 'waiting_input', output: 'How many units?' });
    podA.emitEvent(RUN_ID, 'step.completed', { step: 1, status: 'waiting_input' });
    await done;
    expect(frames(res).map(describeFrame).slice(-1)).toEqual(['status TASK_STATE_INPUT_REQUIRED "How many units?"']);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('a rejection that stops the run ends the stream REJECTED, without the approver note', async () => {
    const { svc } = serverOnPodB();
    const res = makeRes();
    const done = svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SendStreamingMessage', id: 4, params: { message: { parts: [{ text: 'Quote at 20% off?' }] } } },
      res as any,
      { org, agent: {}, baseUrl: 'https://api.example.com', policy: null },
    );
    await until(() => frames(res).length >= 2);
    current = makeRun({ status: 'waiting_approval' });
    podA.emitEvent(RUN_ID, 'step.completed', { step: 1, status: 'waiting_approval' });
    await until(() => frames(res).length >= 3);
    current = makeRun({ status: 'cancelled', error: 'approval rejected: never above 5% for a new account' });
    podA.emitEvent(RUN_ID, 'run.cancelled', { error: current.error, reasonCode: 'APPROVAL_REJECTED' });
    await done;

    expect(frames(res).map(describeFrame)).toEqual([
      'task TASK_STATE_SUBMITTED',
      'status TASK_STATE_WORKING',
      'status TASK_STATE_WORKING "Waiting for approval from the Northwind team"',
      'status TASK_STATE_REJECTED "Declined by the Northwind team."',
    ]);
    expect(res.writes.join('')).not.toContain('never above 5%');
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('GetTask while the run waits for approval, then after it is approved', async () => {
    current = makeRun({ status: 'waiting_approval', createdAt: new Date(Date.now() - 60_000) });
    const { svc } = serverOnPodB();
    const ctx = { org, agent: {}, baseUrl: 'https://api.example.com', policy: null };
    const get = async () => {
      const res = makeRes();
      await svc.handleJsonRpc(gateway, { on: jest.fn() } as any, { jsonrpc: '2.0', method: 'GetTask', id: 5, params: { id: RUN_ID } }, res as any, ctx);
      return (res.json as jest.Mock).mock.calls[0][0].result;
    };
    const waiting = await get();
    expect(waiting.status.state).toBe('TASK_STATE_WORKING');
    expect(waiting.status.message.parts).toEqual([{ text: 'Waiting for approval from the Northwind team' }]);

    current = makeRun({ status: 'running', createdAt: new Date(Date.now() - 60_000) });
    expect((await get()).status).toEqual({ state: 'TASK_STATE_WORKING', timestamp: expect.any(String) });

    current = makeRun({ status: 'completed', output: 'Quote NWQ-1.', createdAt: new Date(Date.now() - 60_000) });
    const completed = await get();
    expect(completed.status.state).toBe('TASK_STATE_COMPLETED');
    expect(completed.artifacts[0].parts).toEqual([{ text: 'Quote NWQ-1.' }]);
  });

  it('a stream reads the caller message.contextId and stamps it on the run, as SendMessage does', async () => {
    const startRun = jest.fn(async () => current);
    const { svc } = serverOnPodB(startRun);
    const res = makeRes();
    const done = svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SendStreamingMessage', id: 4, params: { message: { contextId: 'buyer-ctx-1', parts: [{ text: 'hi' }] } } },
      res as any,
    );
    await until(() => frames(res).length >= 2);
    current = makeRun({ status: 'completed', output: 'ok' });
    podA.emitEvent(RUN_ID, 'run.completed', {});
    await done;
    expect((startRun.mock.calls[0] as any[])[4]).toEqual(expect.objectContaining({ metadata: { a2aContextId: 'buyer-ctx-1' } }));
  });
});

describe('an A2A stream whose run events cannot be read', () => {
  it('closes with the task as it stands instead of failing after the headers went out', async () => {
    const run = makeRun();
    const runtime: any = {
      startRun: jest.fn(async () => run),
      subscribeRunEvents: jest.fn(async () => {
        throw new Error('Connection is closed.');
      }),
    };
    const svc = new A2AServerService(runtime, new A2AAgentCardService(), { findOne: jest.fn(async () => run) } as any, { findOne: jest.fn() } as any, { find: jest.fn(async () => []) } as any);
    const res = makeRes();
    await svc.handleJsonRpc(gateway, { on: jest.fn() } as any, { jsonrpc: '2.0', method: 'SendStreamingMessage', id: 5, params: { message: { parts: [{ text: 'x' }] } } }, res as any);
    expect(frames(res).map(describeFrame)).toEqual(['task TASK_STATE_SUBMITTED', 'status TASK_STATE_WORKING']);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalledTimes(1);
  });
});

describe('A2A context ids the caller made up', () => {
  it('finds the run waiting for input by the caller contextId and hands it the message', async () => {
    const waiting = makeRun({ status: 'waiting_input', metadata: { a2aContextId: 'buyer-ctx-9' } });
    const qb: any = {
      where: jest.fn(() => qb),
      andWhere: jest.fn(() => qb),
      orderBy: jest.fn(() => qb),
      getOne: jest.fn(async () => waiting),
    };
    const runs: any = { findOne: jest.fn(async () => waiting), createQueryBuilder: jest.fn(() => qb) };
    const runtime: any = { startRun: jest.fn(), sendInput: jest.fn(), getRun: jest.fn(async () => waiting) };
    const svc = new A2AServerService(runtime, new A2AAgentCardService(), runs, { findOne: jest.fn() } as any, { find: jest.fn(async () => []) } as any);
    const res = makeRes();
    await svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SendMessage', id: 1, params: { message: { contextId: 'buyer-ctx-9', parts: [{ text: '500 units' }] }, configuration: { returnImmediately: true } } },
      res as any,
    );
    expect(runtime.sendInput).toHaveBeenCalledWith(RUN_ID, 'org-1', '500 units');
    expect(runtime.startRun).not.toHaveBeenCalled();
    expect(qb.andWhere).toHaveBeenCalledWith("run.metadata->>'a2aContextId' = :extCtx", { extCtx: 'buyer-ctx-9' });
  });

  it('returns a task it just created as SUBMITTED when the caller asked to return immediately', async () => {
    const run = makeRun();
    const runtime: any = { startRun: jest.fn(async () => run), getRun: jest.fn() };
    const svc = new A2AServerService(runtime, new A2AAgentCardService(), { findOne: jest.fn() } as any, { findOne: jest.fn() } as any, { find: jest.fn(async () => []) } as any);
    const res = makeRes();
    await svc.handleJsonRpc(
      gateway,
      { on: jest.fn() } as any,
      { jsonrpc: '2.0', method: 'SendMessage', id: 1, params: { message: { parts: [{ text: 'go' }] }, configuration: { returnImmediately: true } } },
      res as any,
    );
    expect((res.json as jest.Mock).mock.calls[0][0].result.task.status.state).toBe('TASK_STATE_SUBMITTED');
  });
});

describe('what a task shows an external caller', () => {
  const messages: any[] = [
    { id: 'm1', role: 'user', type: 'text', content: 'Quote 500 NW-100 at 10% off?' },
    { id: 'm2', role: 'assistant', type: 'text', content: 'Let me check the terms.', toolCalls: [{ id: 't1', name: 'get_terms', parameters: {} }] },
    { id: 'm3', role: 'tool', type: 'tool_result', content: '{"tradeTerms":"managers usually agree up to 5%"}', toolCallId: 't1' },
    { id: 'm4', role: 'system', type: 'text', content: 'You are Northwind sales.' },
    { id: 'm5', role: 'assistant', type: 'text', content: '' },
    { id: 'm6', role: 'assistant', type: 'text', content: 'draft', metadata: { internal: true } },
    { id: 'm7', role: 'assistant', type: 'text', content: 'We can offer 5% off.' },
  ];

  it('history holds only the caller messages and the agent visible replies', () => {
    const task = agentRunToTask(makeRun({ status: 'completed', output: 'We can offer 5% off.' }) as any, messages);
    expect(task.history!.map((m) => [m.role, m.parts[0].text])).toEqual([
      ['ROLE_USER', 'Quote 500 NW-100 at 10% off?'],
      ['ROLE_AGENT', 'We can offer 5% off.'],
    ]);
    expect(JSON.stringify(task)).not.toContain('managers usually agree');
    expect(JSON.stringify(task)).not.toContain('You are Northwind sales');
  });

  it('metadata carries no cost, tokens, model, agent or run internals', () => {
    const task = agentRunToTask(makeRun({ status: 'completed', output: 'x', metadata: { a2aContextId: 'c', model: 'gpt-x' } }) as any, []);
    expect(task.metadata).toEqual({ createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:05.000Z' });
    const wire = JSON.stringify(task);
    for (const leak of ['0.05612', 'totalCost', 'agent-1', 'executionTime', '4123', 'gpt-x']) expect(wire).not.toContain(leak);
    expect(task.id).toBe(RUN_ID);
    expect(task.contextId).toBe('c');
  });

  it('a run waiting for approval is WORKING with a message naming who approves, never INPUT_REQUIRED', () => {
    const task = agentRunToTask(makeRun({ status: 'waiting_approval', output: 'internal draft' }) as any, [], { providerName: 'Northwind' });
    expect(task.status.state).toBe('TASK_STATE_WORKING');
    expect(task.status.message!.parts).toEqual([{ text: 'Waiting for approval from the Northwind team' }]);
  });

  it('adds a DataPart beside the text when the answer carries a JSON object', () => {
    const task = agentRunToTask(makeRun({ status: 'completed', output: QUOTE }) as any, []);
    expect(task.artifacts![0].parts).toEqual([
      { text: QUOTE },
      { data: { sku: 'NW-100', quantity: 500, unitPrice: 4.75, discountPercent: 5 } },
    ]);
    expect(agentRunToTask(makeRun({ status: 'completed', output: 'Plain answer.' }) as any, []).artifacts![0].parts).toEqual([
      { text: 'Plain answer.' },
    ]);
  });

  it('reads structured data from a whole-JSON answer, a bare fence, and skips arrays and broken JSON', () => {
    expect(structuredDataOf('{"a":1}')).toEqual({ a: 1 });
    expect(structuredDataOf('x\n```\n{"b":2}\n```')).toEqual({ b: 2 });
    expect(structuredDataOf('```json\n[1,2]\n```\n```json\n{"c":3}\n```')).toEqual({ c: 3 });
    expect(structuredDataOf('```json\n{broken\n```')).toBeNull();
    expect(structuredDataOf('no fences here')).toBeNull();
  });
});
