import { AgentRuntimeEventsHelper } from '../agent-runtime-events.helper';
import { PARENT_ENDED_ERROR, cancelLiveChildren, childTag, forwardedEvent, runEndedBy } from '../child-runs';

/**
 * A run's children (child-runs.ts): never outliving their parent, and
 * their events on the parent's stream. Both found in a trial: explorers of
 * a failed parent ran on (one opened a pull request), and the ACP panel
 * and Try it showed nothing for a minute while explorers worked.
 */

const tag = childTag({ key: 'explorer_1', name: 'Explorer 1', purpose: 'explorer', model: 'deepseek-chat' }, 'child-1');

describe('childTag', () => {
  it('labels a role with its model', () => {
    expect(tag).toEqual({ runId: 'child-1', key: 'explorer_1', name: 'Explorer 1', purpose: 'explorer', label: 'Explorer 1 · deepseek-chat' });
    expect(childTag({ key: 'r', name: 'Reviewer', purpose: 'teammate' }, 'c').label).toBe('Reviewer');
  });
});

describe('forwardedEvent', () => {
  it('keeps tool events by name, with the child tag and a call id no other child shares', () => {
    expect(forwardedEvent('tool.started', { step: 0, toolCallId: 'call_0', tool: 'env.shop.shell.exec', arguments: { command: 'ls' } }, tag)).toEqual({
      type: 'tool.started',
      data: { step: 0, toolCallId: 'child-1:call_0', tool: 'env.shop.shell.exec', arguments: { command: 'ls' }, child: tag },
    });
    expect(forwardedEvent('tool.result', { toolCallId: 'call_0', success: true, result: 'a\nb' }, tag)?.data).toMatchObject({ toolCallId: 'child-1:call_0', result: 'a\nb', child: tag });
  });

  it("renames everything else child.<type>, so a child's end never ends the parent's stream", () => {
    expect(forwardedEvent('run.completed', { output: 'x' }, tag)).toEqual({ type: 'child.run.completed', data: { output: 'x', child: tag } });
    expect(forwardedEvent('step.completed', { step: 1, status: 'sleeping' }, tag)?.type).toBe('child.step.completed');
  });

  it("hands a child's editor tool call to the parent's client, with the run and call id to answer", () => {
    const out = forwardedEvent('client_tool.requested', { step: 1, toolCallId: 'toolu_1', tool: 'editor_read_file', arguments: { path: 'src/a.ts' } }, tag)!;
    expect(out).toEqual({
      type: 'client_tool.requested',
      data: { step: 1, toolCallId: 'child-1:toolu_1', runToolCallId: 'toolu_1', runId: 'child-1', tool: 'editor_read_file', arguments: { path: 'src/a.ts' }, child: tag },
    });
    // Its end, forwarded, carries the same id, so the client knows it already showed it.
    expect(forwardedEvent('tool.result', { toolCallId: 'toolu_1', ranIn: 'editor' }, tag)?.data.toolCallId).toBe(out.data.toolCallId);
    // From a grandchild: passed on as it came, still naming the run that waits.
    const inner = childTag({ key: 'k', name: 'Inner', purpose: 'teammate' }, 'grandchild');
    const up = forwardedEvent('client_tool.requested', { toolCallId: 'x', tool: 'editor_read_file' }, inner)!;
    expect(forwardedEvent(up.type, up.data, tag)).toEqual(up);
    expect(up.data.runId).toBe('grandchild');
  });

  it("drops a child's tokens", () => {
    expect(forwardedEvent('llm.chunk', { content: 'hi' }, tag)).toBeNull();
  });

  it('passes on what came up from a grandchild unchanged, innermost tag kept', () => {
    const inner = childTag({ key: 'k', name: 'Inner', purpose: 'teammate' }, 'grandchild');
    const fromGrandchild = forwardedEvent('tool.started', { toolCallId: 'c', tool: 't' }, inner)!;
    const again = forwardedEvent(fromGrandchild.type, fromGrandchild.data, tag)!;
    expect(again).toEqual(fromGrandchild);
    const ended = forwardedEvent('run.failed', {}, inner)!;
    expect(forwardedEvent(ended.type, ended.data, tag)).toEqual(ended);
  });
});

describe('runEndedBy', () => {
  it('is true only for the write that ends a run', () => {
    expect(runEndedBy({ before: { status: 'running' } as any, after: { status: 'failed' } as any })).toBe(true);
    expect(runEndedBy({ before: { status: 'sleeping' } as any, after: { status: 'cancelled' } as any })).toBe(true);
    expect(runEndedBy({ before: { status: 'failed' } as any, after: { status: 'failed' } as any })).toBe(false);
    expect(runEndedBy({ before: { status: 'running' } as any, after: { status: 'sleeping' } as any })).toBe(false);
    expect(runEndedBy({ before: { status: 'running' } as any, after: { status: 'completed' } as any, progress: true })).toBe(false);
  });
});

describe('cancelLiveChildren', () => {
  /** A run tree, and a cancel that ends a run the way a run write would: its own children follow. */
  function tree(rows: Array<{ id: string; parentRunId: string | null; status: string }>) {
    const runs = {
      find: jest.fn(async ({ where }: any) =>
        rows.filter((r) => r.parentRunId === where.parentRunId && !['completed', 'failed', 'cancelled', 'timeout'].includes(r.status)).map((r) => ({ id: r.id })),
      ),
    };
    const cancel = async (id: string): Promise<boolean> => {
      const row = rows.find((r) => r.id === id)!;
      if (['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return false;
      row.status = 'cancelled';
      // The run write listener: this run ended, so its children are cancelled too.
      await cancelLiveChildren(runs, id, cancel);
      return true;
    };
    return { rows, runs, cancel };
  }

  it('cancels every child still going, recursively, and leaves finished ones as they ended', async () => {
    const t = tree([
      { id: 'parent', parentRunId: null, status: 'failed' },
      { id: 'explorer-1', parentRunId: 'parent', status: 'sleeping' },
      { id: 'explorer-2', parentRunId: 'parent', status: 'running' },
      { id: 'done', parentRunId: 'parent', status: 'completed' },
      { id: 'grandchild', parentRunId: 'explorer-2', status: 'waiting_input' },
      { id: 'other', parentRunId: null, status: 'running' },
    ]);
    const cancelled = await cancelLiveChildren(t.runs, 'parent', t.cancel);
    expect(cancelled.sort()).toEqual(['explorer-1', 'explorer-2']);
    const status = Object.fromEntries(t.rows.map((r) => [r.id, r.status]));
    expect(status).toEqual({ parent: 'failed', 'explorer-1': 'cancelled', 'explorer-2': 'cancelled', done: 'completed', grandchild: 'cancelled', other: 'running' });
  });

  it('says why', () => {
    expect(PARENT_ENDED_ERROR).toMatch(/ended first/);
  });
});

describe('AgentRuntimeEventsHelper forwards child events', () => {
  function helper() {
    const redis = { xadd: jest.fn(async () => '1-0'), expire: jest.fn(async () => 1) };
    const h = new AgentRuntimeEventsHelper({} as any, redis as any);
    const seen: Record<string, any[]> = { parent: [], child: [], grandparent: [] };
    for (const id of Object.keys(seen)) h.ensureRunEmitter(id).on('event', (e) => seen[id].push(e));
    return { h, redis, seen };
  }

  it("puts a child's tool calls on the parent's stream, tagged, until forwarding stops", () => {
    const { h, redis, seen } = helper();
    const stop = h.forwardChildEvents('child', 'parent', tag);
    h.emitEvent('child', 'tool.started', { toolCallId: 'c1', tool: 'env.shop.shell.exec', arguments: { command: 'git log' } });
    h.emitEvent('child', 'llm.chunk', { content: 'tok' });
    h.emitEvent('child', 'run.completed', { output: 'done' });
    expect(seen.child.map((e) => e.type)).toEqual(['tool.started', 'llm.chunk', 'run.completed']);
    expect(seen.parent.map((e) => e.type)).toEqual(['tool.started', 'child.run.completed']);
    expect(seen.parent[0].data).toMatchObject({ toolCallId: 'child-1:c1', child: tag, arguments: { command: 'git log' } });
    // Cross-pod: the parent's Redis stream gets them too.
    expect(redis.xadd.mock.calls.some((c: any[]) => c[0] === 'run:parent:events')).toBe(true);
    stop();
    h.emitEvent('child', 'tool.started', { toolCallId: 'c2', tool: 't' });
    expect(seen.parent).toHaveLength(2);
  });

  it('goes up more than one level, and a cycle stops', () => {
    const { h, seen } = helper();
    h.forwardChildEvents('child', 'parent', tag);
    h.forwardChildEvents('parent', 'grandparent', childTag({ key: 'p', name: 'Specialist', purpose: 'teammate' }, 'parent'));
    h.emitEvent('child', 'tool.result', { toolCallId: 'c1', success: true });
    expect(seen.grandparent).toHaveLength(1);
    expect(seen.grandparent[0].data.child).toEqual(tag);
    h.forwardChildEvents('grandparent', 'child', tag);
    expect(() => h.emitEvent('child', 'step.completed', {})).not.toThrow();
  });
});
