/**
 * The Runs tab said "No runs yet" for the whole of a running autonomous
 * run: the list was read once and read again only after the run finished.
 * The list is read again every few seconds while the tab is open and while
 * it holds a run still going.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

import { RUNS_LIST_POLL_MS, runsListPollInterval } from '@/lib/agent-run'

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
