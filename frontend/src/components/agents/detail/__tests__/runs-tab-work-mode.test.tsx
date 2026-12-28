/**
 * An opened run says which work mode it ran in, in its header facts. The
 * mode was shown only beside "Cost by role"; once that table moved into a
 * closed section under the steps, the mode was out of sight and the
 * staging check (J10) could no longer tell a Cascade run from a Panel run.
 */
import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab, workModeFact } from '../runs-tab'
import type { AgentRun } from '@/types'

vi.mock('@/lib/api', () => ({ promotedSkillsApi: { promote: vi.fn() } }))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('../route-trace-timeline', () => ({ RouteTraceTimeline: () => null }))
vi.mock('@/hooks/use-live-run', () => ({ useLiveRun: (_a: string, run: AgentRun) => ({ run, connection: 'idle' }) }))

function run(metadata: Record<string, unknown> | undefined): AgentRun {
  return {
    id: 'run-1',
    agentId: 'agent-1',
    organizationId: 'org-1',
    mode: 'autonomous',
    status: 'completed',
    thread: [],
    workingMemory: {},
    input: { message: 'Weather in Berlin?' } as any,
    output: 'It is 4 degrees.',
    steps: [{ type: 'llm_call', timestamp: '2026-12-20T10:00:01Z', cost: 0.001, output: { status: 'completed', content: 'It is 4 degrees.' } }],
    currentStep: 1,
    maxSteps: 20,
    totalCost: 0.001,
    totalTokens: 100,
    executionTime: 1000,
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-20T10:00:05Z',
    metadata,
  } as AgentRun
}

const ROLE_COSTS = { main: { name: 'Main', purpose: 'main', cost: 0.001, tokens: 100, calls: 1 } }

describe('an opened run names its work mode', () => {
  it.each([
    ['cascade', 'Cascade'],
    ['best_of_n', 'Best of N'],
    ['panel', 'Panel'],
    ['explore_extract_patch', 'Explore, extract, patch'],
    ['single', 'Single'],
  ])('%s reads "Work mode %s" in the header, visible while Cost by role is closed', (strategy, label) => {
    renderWithProviders(<RunsTab agentId="agent-1" runs={[run({ strategy, roleCosts: ROLE_COSTS })]} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const facts = screen.getByTestId('opened-run-facts')
    expect(facts).toHaveTextContent(`Work mode${label}`)
    expect(facts).toBeVisible()
    // The cost table is closed: its heading is hidden, the header still says the mode.
    expect(screen.getByTestId('role-costs')).not.toBeVisible()
  })

  it('says nothing for a run that records no work mode', () => {
    renderWithProviders(<RunsTab agentId="agent-1" runs={[run(undefined)]} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getByTestId('opened-run-facts')).not.toHaveTextContent('Work mode')
  })

  it('shows an unknown mode by its key rather than hiding it', () => {
    expect(workModeFact({ metadata: { strategy: 'new_mode' } } as any)).toEqual([['Work mode', 'new_mode']])
    expect(workModeFact({ metadata: null } as any)).toEqual([])
  })
})
