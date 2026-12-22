/**
 * An agent's numbers come from the runs it still has (agent-run-stats.ts).
 * The SQL itself runs against Postgres in
 * test/integration/agent-run-stats.integration.spec.ts; here the two
 * per-table aggregates are stood in for by rows, to pin how they combine
 * and that removing runs brings every number down.
 */
import { loadAgentRunStats, withRunStats } from '../agent-run-stats';

type Row = { agentId: string; status: string; executionTime: number; totalCost: number; currency?: string; verdict?: string; unavailable?: boolean };

/** A manager whose query answers the two grouped aggregates over in-memory rows. */
function fakeManager(runs: Row[], executions: Row[]) {
  const aggregate = (rows: Row[], ids: string[], statuses: string[], withChecks: boolean) => {
    const by = new Map<string, any>();
    for (const r of rows) {
      if (!ids.includes(r.agentId) || !statuses.includes(r.status)) continue;
      const g = by.get(r.agentId) ?? { agentId: r.agentId, runs: 0, completed: 0, checked: 0, checksPassed: 0, time: 0, cost: 0 };
      g.runs++;
      if (r.status === 'completed') g.completed++;
      const checked = r.status === 'completed' && (r.verdict === 'pass' || r.verdict === 'fail') && !r.unavailable;
      if (checked) g.checked++;
      if (checked && r.verdict === 'pass') g.checksPassed++;
      g.time += r.executionTime;
      g.cost += r.totalCost;
      by.set(r.agentId, g);
    }
    // Postgres hands back numeric strings for some types; the loader copes.
    return [...by.values()].map((g) => ({ ...g, runs: String(g.runs), ...(withChecks ? {} : { checked: undefined, checksPassed: undefined }) }));
  };
  // What the runs cost, one row per agent and currency, as the costs query groups it.
  const costs = (rows: Row[], ids: string[], statuses: string[]) => {
    const by = new Map<string, any>();
    for (const r of rows) {
      if (!ids.includes(r.agentId) || !statuses.includes(r.status) || !r.totalCost) continue;
      const key = `${r.agentId}:${r.currency ?? 'USD'}`;
      const g = by.get(key) ?? { agentId: r.agentId, currency: r.currency ?? 'USD', amount: 0 };
      g.amount += r.totalCost;
      by.set(key, g);
    }
    return [...by.values()].map((g) => ({ ...g, amount: String(g.amount) }));
  };
  return {
    query: jest.fn(async (sql: string, [ids, statuses]: [string[], string[]]) => {
      const table = sql.includes('"agent_runs"') ? runs : executions;
      if (sql.includes('AS "active"')) {
        const by = new Map<string, number>();
        for (const r of table) if (ids.includes(r.agentId) && !statuses.includes(r.status)) by.set(r.agentId, (by.get(r.agentId) ?? 0) + 1);
        return [...by].map(([agentId, active]) => ({ agentId, active: String(active) }));
      }
      if (sql.includes('jsonb_each_text')) return costs(table, ids, statuses);
      return aggregate(table, ids, statuses, sql.includes('"agent_runs"'));
    }),
  };
}

describe('loadAgentRunStats', () => {
  it('works the numbers out from the existing runs and drops them as runs are removed', async () => {
    const runs: Row[] = [
      { agentId: 'a', status: 'completed', executionTime: 1000, totalCost: 0.01, verdict: 'pass' },
      { agentId: 'a', status: 'completed', executionTime: 3000, totalCost: 0.03, verdict: 'fail' },
      { agentId: 'a', status: 'failed', executionTime: 2000, totalCost: 0.02 },
      { agentId: 'a', status: 'completed', executionTime: 6000, totalCost: 0.04, verdict: 'fail', unavailable: true },
      { agentId: 'a', status: 'running', executionTime: 500, totalCost: 0.5 },
    ];
    const manager = fakeManager(runs, []);

    expect((await loadAgentRunStats(manager, ['a'])).get('a')).toMatchObject({
      runs: 4,
      completed: 3,
      checked: 2,
      checksPassed: 1,
      averageRunTimeMs: 3000,
      totalCost: expect.closeTo(0.1, 6),
    });

    // Delete run / erasure / retention: the first and the failed run go.
    runs.splice(2, 1);
    runs.splice(0, 1);
    expect((await loadAgentRunStats(manager, ['a'])).get('a')).toMatchObject({
      runs: 2,
      completed: 2,
      checked: 1,
      checksPassed: 0,
      averageRunTimeMs: 4500,
      totalCost: expect.closeTo(0.07, 6),
    });

    runs.length = 0;
    expect((await loadAgentRunStats(manager, ['a'])).get('a')).toMatchObject({
      runs: 0, completed: 0, checked: 0, checksPassed: 0, averageRunTimeMs: 0, totalCost: 0,
    });
  });

  it('adds an agent’s workflow executions to its runs and keeps agents apart', async () => {
    const manager = fakeManager(
      [{ agentId: 'a', status: 'completed', executionTime: 1000, totalCost: 0.1 }],
      [
        { agentId: 'a', status: 'failed', executionTime: 3000, totalCost: 0.2 },
        { agentId: 'b', status: 'completed', executionTime: 500, totalCost: 0.05 },
      ],
    );
    const stats = await loadAgentRunStats(manager, ['a', 'b', 'a', 'c']);
    expect(stats.get('a')).toMatchObject({ runs: 2, completed: 1, checked: 0, checksPassed: 0, averageRunTimeMs: 2000, totalCost: expect.closeTo(0.3, 6) });
    expect(stats.get('b')).toMatchObject({ runs: 1, completed: 1, checked: 0, checksPassed: 0, averageRunTimeMs: 500, totalCost: 0.05 });
    expect(stats.get('c')?.runs).toBe(0);
    // One grouped query per table for the whole page, ids de-duplicated,
    // one per table for what the runs cost in other currencies, and one
    // per table for the runs still going.
    expect(manager.query).toHaveBeenCalledTimes(6);
    expect(manager.query.mock.calls[0][1][0]).toEqual(['a', 'b', 'c']);
  });

  it('keeps what the runs cost per currency, never adding EUR to the dollars', async () => {
    const manager = fakeManager(
      [
        { agentId: 'a', status: 'completed', executionTime: 1000, totalCost: 0.1 },
        { agentId: 'a', status: 'completed', executionTime: 1000, totalCost: 0.4, currency: 'EUR' },
      ],
      [{ agentId: 'a', status: 'completed', executionTime: 1000, totalCost: 0.2, currency: 'EUR' }],
    );
    const stats = (await loadAgentRunStats(manager, ['a'])).get('a')!;
    expect(stats.totalCost).toBeCloseTo(0.1, 6);
    expect(stats.costs).toEqual({ USD: 0.1, EUR: 0.6 });
  });

  it('asks nothing for no agents', async () => {
    const manager = fakeManager([], []);
    expect((await loadAgentRunStats(manager, [])).size).toBe(0);
    expect(manager.query).not.toHaveBeenCalled();
  });
});

describe('withRunStats', () => {
  it('serves the numbers in runStats and the old counter fields, leaving the entity alone', () => {
    const agent = { id: 'a', name: 'x', totalExecutions: 142, successfulExecutions: 140, averageExecutionTime: 1600, totalCost: 3 };
    const out = withRunStats(agent, { runs: 2, completed: 1, checked: 1, checksPassed: 0, averageRunTimeMs: 9500, totalCost: 0.02 });
    expect(out).toMatchObject({
      id: 'a',
      runStats: { runs: 2, completed: 1, checked: 1, checksPassed: 0, averageRunTimeMs: 9500, totalCost: 0.02 },
      totalExecutions: 2,
      successfulExecutions: 1,
      checkedExecutions: 1,
      passedCheckExecutions: 0,
      averageExecutionTime: 9500,
      totalCost: 0.02,
    });
    expect(agent.totalExecutions).toBe(142);
    expect(withRunStats(agent, undefined).totalExecutions).toBe(0);
  });
});

describe('runs still going', () => {
  // Staging 2026-12-22: the header read "Total runs 0" while a run was running and another waited for approval.
  it('are counted apart, as active, and never in the finished numbers', async () => {
    const runs: Row[] = [
      { agentId: 'a', status: 'running', executionTime: 0, totalCost: 0 },
      { agentId: 'a', status: 'waiting', executionTime: 0, totalCost: 0 },
      { agentId: 'b', status: 'completed', executionTime: 1000, totalCost: 0.01 },
    ];
    const stats = await loadAgentRunStats(fakeManager(runs, [{ agentId: 'b', status: 'running', executionTime: 0, totalCost: 0 }]) as any, ['a', 'b', 'c']);
    expect(stats.get('a')).toMatchObject({ runs: 0, active: 2 });
    expect(stats.get('b')).toMatchObject({ runs: 1, active: 1 });
    expect(stats.get('c')).not.toHaveProperty('active');
  });
});
