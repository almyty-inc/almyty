/**
 * The Runs tab said "No runs yet" for the whole of a running autonomous
 * run: the list was read once and read again only after the run finished.
 * The list is read again every few seconds while the tab is open and while
 * it holds a run still going.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

import { AGENT_STATS_ACTIVE_POLL_MS, AGENT_STATS_ALWAYS_ON_POLL_MS, RUNS_LIST_POLL_MS, agentStatsPollInterval, runStatsBehind, runsListPollInterval } from '@/lib/agent-run'

const source = readFileSync(join(__dirname, '..', 'agent-detail.tsx'), 'utf8')

describe('agent runs list: a running run is listed while it runs', () => {
  it('reads the list again while the Runs tab is open, even when it is empty', () => {
    expect(runsListPollInterval([], true)).toBe(RUNS_LIST_POLL_MS)
  })

  it('reads the list again while a run in it is going, on any tab', () => {
    expect(runsListPollInterval([{ status: 'running' }], false)).toBe(RUNS_LIST_POLL_MS)
    expect(runsListPollInterval([{ status: 'pending' }], false)).toBe(RUNS_LIST_POLL_MS)
  })

  it('stops reading once every run has settled and the tab is closed', () => {
    expect(runsListPollInterval([{ status: 'completed' }, { status: 'failed' }], false)).toBe(false)
  })

  it('the agent page polls its runs query with it', () => {
    const query = source.slice(source.indexOf("queryKey: ['agent-runs', id]"))
    const options = query.slice(0, query.indexOf('\n  })'))
    expect(options).toMatch(/refetchInterval: \(query\) => runsListPollInterval\(query\.state\.data\?\.items \?\? \[\], activeTab === 'runs'\)/)
  })
})

describe('agent header: a run nobody started from the page is counted while it goes', () => {
  it('reads the agent again while a run is going, and now and then for an always-on agent', () => {
    expect(agentStatsPollInterval({ runStats: { active: 1 } })).toBe(AGENT_STATS_ACTIVE_POLL_MS)
    expect(agentStatsPollInterval({ runStats: { active: 0 }, alwaysOn: { enabled: true } })).toBe(AGENT_STATS_ALWAYS_ON_POLL_MS)
    expect(agentStatsPollInterval({ runStats: { active: 0 }, alwaysOn: { enabled: false } })).toBe(false)
    expect(agentStatsPollInterval(undefined)).toBe(false)
  })

  it('a push-wake run waiting for approval that the header does not count makes the page read the agent again', () => {
    const header = { runStats: { runs: 0, active: 0 } }
    expect(runStatsBehind(header, [{ status: 'waiting_approval' }], 1)).toBe(true)
    expect(runStatsBehind(header, [{ status: 'sleeping' }], 1)).toBe(true)
    expect(runStatsBehind({ runStats: { runs: 0, active: 1 } }, [{ status: 'waiting_approval' }], 1)).toBe(false)
    expect(runStatsBehind({ runStats: { runs: 3, active: 0 } }, [{ status: 'completed' }], 3)).toBe(false)
    // A run that finished since the header was read: more runs in all than it counts.
    expect(runStatsBehind({ runStats: { runs: 3, active: 0 } }, [{ status: 'completed' }], 4)).toBe(true)
    expect(runStatsBehind(undefined, [{ status: 'running' }], 1)).toBe(false)
  })

  it('the agent page wires both into its agent query', () => {
    const query = source.slice(source.indexOf("queryKey: ['agent', id]"))
    expect(query.slice(0, query.indexOf('\n  })'))).toMatch(/refetchInterval: \(query\) => agentStatsPollInterval\(/)
    expect(source).toMatch(/const statsBehind = runStatsBehind\(agent, runs, /)
    expect(source).toMatch(/if \(statsBehind\) void refetchAgent\(\)/)
  })
})
