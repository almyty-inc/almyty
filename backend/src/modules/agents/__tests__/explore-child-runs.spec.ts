import { AgentRunStatus } from '../../../entities/agent-run.entity';
import { AutonomousStrategyRunner, explorerBrief, whatChildAsked } from '../autonomous-strategy.runner';
import { PARENT_ENDED_ERROR } from '../child-runs';

/**
 * Explore, extract, patch drives its explorers inline (runChild). Found in
 * a trial on a hosted environment: a child whose machine was waking went to
 * sleep, processStep answered 'waiting', and the parent stopped looking and
 * failed with "No explorer came back with findings" four seconds in. The
 * parent now waits a sleeping child out, surfaces one that needs a person,
 * gives up at the child's time limit, and never leaves a child running.
 */

const BRIEF = JSON.stringify({ relevantFiles: ['src/cart.ts'], symbols: ['addItem'], callers: [], tests: [], notes: 'The bug is in addItem.' });
const limits: any = { maxSteps: 50, maxTokens: 0, maxCostCents: 500, currency: 'USD', maxDurationMs: 600_000, maxToolCalls: 100, maxRecursionDepth: 3 };
const explorer = (n: number) => ({ key: `explorer_${n}`, name: `Explorer ${n}`, purpose: 'explorer', kind: 'model', providerId: 'p', model: 'deepseek-chat' }) as any;
const summariser = { key: 'summariser', name: 'Summariser', purpose: 'summariser', kind: 'model', providerId: 'p', model: 'm' } as any;

interface FakeChild {
  /** What each processStep call does to the child, in order; the last repeats. */
  script: Array<(row: any) => 'continue' | 'done' | 'waiting' | 'held'>;
  calls: number;
}

function harness(opts: { children: FakeChild[]; parentStatus?: () => string }) {
  const rows = new Map<string, any>();
  const children: string[] = [];
  const events: Array<{ runId: string; type: string; data: any }> = [];
  const ended: Array<{ id: string; reason: string }> = [];
  const forwards: Array<{ child: string; parent: string; tag: any; stopped: boolean }> = [];
  const started: any[] = [];
  rows.set('parent', { id: 'parent', status: 'running' });
  const s: any = {
    startRun: jest.fn(async (_agentId: string, _org: string, _user: string, input: string, options: any) => {
      const id = `child-${children.length + 1}`;
      children.push(id);
      started.push({ id, input, options });
      rows.set(id, { id, status: AgentRunStatus.RUNNING, steps: [], totalCost: 0, costs: {}, totalTokens: 0, output: null });
      return { id };
    }),
    processStep: jest.fn(async (id: string) => {
      const row = rows.get(id);
      if (['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return 'done';
      const child = opts.children[children.indexOf(id)];
      const step = child.script[Math.min(child.calls++, child.script.length - 1)];
      return step(row);
    }),
    runRepository: {
      findOne: jest.fn(async ({ where }: any) => {
        if (where.id === 'parent') return { id: 'parent', status: opts.parentStatus ? opts.parentStatus() : 'running' };
        const row = rows.get(where.id);
        return row ? { ...row } : null;
      }),
    },
    emitEvent: jest.fn((runId: string, type: string, data: any) => events.push({ runId, type, data })),
    forwardChildEvents: jest.fn((child: string, parent: string, tag: any) => {
      const entry = { child, parent, tag, stopped: false };
      forwards.push(entry);
      return () => (entry.stopped = true);
    }),
    endChildRun: jest.fn(async (id: string, reason: string) => {
      const row = rows.get(id);
      if (['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return false;
      row.status = 'cancelled';
      row.error = reason;
      ended.push({ id, reason });
      return true;
    }),
    llmProvidersService: {
      chatStream: jest.fn(async () => ({ message: { content: BRIEF }, cost: 0.001, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })),
    },
  };
  let clock = 0;
  const realNow = Date.now;
  const sleeps: number[] = [];
  const runner = new AutonomousStrategyRunner(s, {} as any, {
    pollMs: 2_000,
    // A fake clock: sleeping moves time on, so wake times and deadlines are reached without waiting.
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  jest.spyOn(Date, 'now').mockImplementation(() => realNow.call(Date) + clock);
  const run: any = { id: 'parent', organizationId: 'org-1', userId: 'u-1', input: 'Fix issue #7', steps: [], totalCost: 0, costs: {}, totalTokens: 0, metadata: {}, createdAt: new Date() };
  return { s, runner, run, rows, events, ended, forwards, started, sleeps, now: () => Date.now() };
}

const sleepFor = (ms: number) => (row: any) => {
  row.status = AgentRunStatus.SLEEPING;
  row.nextWakeAt = new Date(Date.now() + ms);
  return 'waiting' as const;
};
const complete = (output: string) => (row: any) => {
  row.status = AgentRunStatus.COMPLETED;
  row.output = output;
  row.totalCost = 0.01;
  row.costs = { USD: 0.01 };
  row.totalTokens = 100;
  return 'done' as const;
};
const notDue = () => 'held' as const;

afterEach(() => jest.restoreAllMocks());

describe('explorers that sleep while their machine wakes', () => {
  it('waits a sleeping explorer out and uses its findings', async () => {
    // Asleep for 20 s (the machine starting), not due when looked at early, then done.
    const h = harness({ children: [{ script: [sleepFor(20_000), notDue, notDue, notDue, notDue, notDue, notDue, notDue, notDue, notDue, notDue, complete('addItem drops the quantity')], calls: 0 }] });
    const brief = await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 'Fix issue #7 and open a pull request', limits });

    expect(brief.brief?.relevantFiles).toEqual(['src/cart.ts']);
    expect(h.ended).toEqual([]);
    // It slept in slices no longer than the poll interval, not one long block.
    expect(Math.max(...h.sleeps)).toBeLessThanOrEqual(2_000);
    const step = h.run.steps.find((s: any) => s.type === 'explore');
    expect(step.output.status).toBe('completed');
    expect(h.run.totalCost).toBeCloseTo(0.011);
  });

  it('goes on without a brief, with a note, when no explorer finds anything', async () => {
    const h = harness({ children: [{ script: [complete('')], calls: 0 }] });
    const out = await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 't', limits });
    expect(out.brief).toBeNull();
    expect(out.note).toMatch(/No explorer came back with findings .*The main model goes on without a brief/);
    // No summariser call is paid for over nothing.
    expect(h.s.llmProvidersService.chatStream).not.toHaveBeenCalled();
    expect(h.run.steps.find((s: any) => s.type === 'extract_context').output).toMatchObject({ skipped: 'no findings' });
  });

  it('gives up on a child past its time limit, cancels it, and goes on without a brief (run 58d1fd7f)', async () => {
    const h = harness({ children: [{ script: [sleepFor(3_600_000)], calls: 0 }, { script: [sleepFor(3_600_000)], calls: 0 }] });
    const out = await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1), explorer(2)], summariser, task: 't', limits: { ...limits, maxDurationMs: 60_000 } });
    expect(out.brief).toBeNull();
    expect(out.note).toMatch(/^Every explorer timed out \(Explorer 1 did not finish within \d+s\.; Explorer 2 did not finish within/);
    expect(h.ended.map((e) => e.id).sort()).toEqual(['child-1', 'child-2']);
    expect(h.rows.get('child-1').status).toBe('cancelled');
  });

  it('stops waiting, and cancels the child, when the parent run ends', async () => {
    let parent = 'running';
    const h = harness({
      children: [{ script: [sleepFor(30_000), notDue, notDue, () => ((parent = 'cancelled'), notDue())], calls: 0 }],
      parentStatus: () => parent,
    });
    const out = await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 't', limits });
    expect(out.note).toMatch(/ended first/);
    expect(h.ended).toEqual([{ id: 'child-1', reason: PARENT_ENDED_ERROR }]);
  });
});

describe('explorers of a run started from an editor (ACP)', () => {
  const tool = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } });

  it('start with only the editor tool that reads, and are waited on while the editor answers', async () => {
    const waitForEditor = (row: any) => {
      row.status = AgentRunStatus.WAITING_CLIENT_TOOL;
      return 'waiting' as const;
    };
    // Waits on the editor, is not claimable while it does, then (answered) finishes.
    const h = harness({ children: [{ script: [waitForEditor, notDue, notDue, complete('addItem drops the quantity')], calls: 0 }] });
    h.run.metadata = { clientTools: [tool('editor_read_file'), tool('editor_write_file'), tool('editor_run_command')] };

    const brief = await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 'Fix issue #7', limits });

    expect(brief.brief?.relevantFiles).toEqual(['src/cart.ts']);
    expect(h.started[0].options.clientTools.map((t: any) => t.name)).toEqual(['editor_read_file']);
    expect(h.started[0].options.metadata).toMatchObject({ readOnly: true });
    expect(h.ended).toEqual([]);
  });

  it('start with no client tools when the parent has none', async () => {
    const h = harness({ children: [{ script: [complete('found it')], calls: 0 }] });
    await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 't', limits });
    expect(h.started[0].options.clientTools).toBeUndefined();
  });
});

describe('a child that stops for a person', () => {
  it('is surfaced to the parent with its question, and cancelled', async () => {
    const h = harness({
      children: [
        {
          script: [
            (row) => {
              row.status = AgentRunStatus.WAITING_INPUT;
              row.steps = [{ type: 'llm_call', output: { status: 'waiting_input', question: 'Which branch should I use?' } }];
              return 'waiting';
            },
          ],
          calls: 0,
        },
      ],
    });
    const teammate = { key: 'reviewer', name: 'Reviewer', purpose: 'teammate', kind: 'agent', agentId: 'a-2' } as any;
    const out = await h.runner.askTeammate(h.run, teammate, 'Review the diff', limits);
    expect(out.error).toContain('Which branch should I use?');
    expect(out.error).toContain('Ask the person yourself');
    expect(h.events.find((e) => e.type === 'child.waiting')?.data).toMatchObject({ status: 'waiting_input', question: 'Which branch should I use?' });
    expect(h.rows.get('child-1').status).toBe('cancelled');
  });

  it('reads what the child asked from its steps', () => {
    expect(whatChildAsked({ steps: [{ output: { question: 'A?' } }] } as any)).toBe('A?');
    expect(whatChildAsked({ steps: [{ output: { status: 'waiting_approval', heldToolCalls: [{ tool: 'git.push' }] } }] } as any)).toBe('approval for git.push');
    expect(whatChildAsked({ steps: [] } as any)).toBeUndefined();
  });
});

describe('explorers are briefed and started read-only', () => {
  it('starts each explorer with the explorer brief, readOnly and its tool-call cap, never the bare task', async () => {
    const h = harness({ children: [{ script: [complete('found it')], calls: 0 }, { script: [complete('found more')], calls: 0 }] });
    await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1), explorer(2)], summariser, task: 'Fix issue #7 and open a pull request', limits });
    expect(h.started).toHaveLength(2);
    for (const s of h.started) {
      expect(s.options.metadata).toMatchObject({ readOnly: true, toolCallCap: 8 });
      expect(s.input).toBe(explorerBrief('Fix issue #7 and open a pull request', 8));
      expect(s.input).toMatch(/Do not carry it out/);
      expect(s.input).toMatch(/open pull requests/);
      expect(s.input).toMatch(/at most 8 tool calls/);
    }
  });

  it('passes a configured cap to every explorer', async () => {
    const h = harness({ children: [{ script: [complete('found it')], calls: 0 }] });
    await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 't', limits, toolCallCap: 3 });
    expect(h.started[0].options.metadata).toMatchObject({ toolCallCap: 3 });
    expect(h.started[0].input).toMatch(/at most 3 tool calls/);
  });
});

describe("a child's events reach the parent's stream", () => {
  it('forwards while the child runs, tagged with the role and model, and stops after', async () => {
    const h = harness({ children: [{ script: [complete('found it')], calls: 0 }] });
    await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 't', limits });
    expect(h.forwards).toHaveLength(1);
    expect(h.forwards[0]).toMatchObject({ child: 'child-1', parent: 'parent', stopped: true });
    expect(h.forwards[0].tag).toMatchObject({ runId: 'child-1', key: 'explorer_1', name: 'Explorer 1', label: 'Explorer 1 · deepseek-chat' });
    const types = h.events.filter((e) => e.runId === 'parent').map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['child.started', 'child.ended']));
  });

  it('cancels the child when anything goes wrong after it started', async () => {
    const h = harness({ children: [{ script: [complete('x')], calls: 0 }] });
    h.s.processStep.mockRejectedValueOnce(new Error('worker lost its lease'));
    const out = await h.runner.exploreAndExtract({ run: h.run, agentId: 'a-1', explorers: [explorer(1)], summariser, task: 't', limits });
    expect(out.brief).toBeNull();
    expect(out.note).toMatch(/worker lost its lease/);
    expect(h.ended).toEqual([{ id: 'child-1', reason: PARENT_ENDED_ERROR }]);
    expect(h.forwards[0].stopped).toBe(true);
  });
});

describe('a runtime without a stream', () => {
  it("still adds the child's spend: the stream is for watching, never a reason to fail the child", async () => {
    const h = harness({ children: [{ script: [complete('found it')], calls: 0 }] });
    delete h.s.emitEvent;
    delete h.s.forwardChildEvents;
    const result = await (h.runner as any).runChild(h.run, explorer(1), 'a-1', 'look', limits);
    expect(result).toMatchObject({ status: 'completed', output: 'found it', costs: { USD: 0.01 } });
    expect(h.run.costs).toEqual({ USD: 0.01 });
  });
});
