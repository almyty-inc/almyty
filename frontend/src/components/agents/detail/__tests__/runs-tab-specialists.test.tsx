/**
 * An opened run as a lead agent that hands work to specialists shows it:
 * the steps it lists counted in the header (it read "1/50" for three
 * steps), each specialist named with a link to its own run (the step read
 * "sub_agent_call"), a cost line per specialist so "Cost by role" adds up
 * to the run's cost, and what the run was asked, whole.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, fireEvent, within, waitFor } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab, runStepCount } from '../runs-tab'
import { specialistCosts } from '../run-roles'
import type { AgentRun } from '@/types'

const getRun = vi.fn()
vi.mock('@/lib/api', () => ({ agentsApi: { getRun: (...a: unknown[]) => getRun(...a) }, promotedSkillsApi: { promote: vi.fn() } }))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))
vi.mock('../route-trace-timeline', () => ({ RouteTraceTimeline: () => null }))
vi.mock('@/hooks/use-live-run', () => ({ useLiveRun: (_a: string, run: AgentRun) => ({ run, connection: 'idle' }) }))

function run(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: 'lead-1',
    agentId: 'agent-lead',
    organizationId: 'org-1',
    mode: 'autonomous',
    status: 'completed',
    thread: [],
    workingMemory: {},
    steps: [],
    currentStep: 2,
    maxSteps: 50,
    totalCost: 0.082,
    costs: { USD: 0.082 },
    totalTokens: 5400,
    executionTime: 4200,
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:05Z',
    ...overrides,
  }
}

const main = { key: 'main', name: 'Main', purpose: 'main', kind: 'model' as const }

const LEAD = run({
  input: { message: 'Is v2.4 ready to release?' },
  metadata: { roleCosts: { main: { name: 'Main', purpose: 'main', cost: 0.02, costs: { USD: 0.02 }, tokens: 4000, calls: 2 } } },
  steps: [
    { type: 'llm_call', timestamp: 't1', role: main, cost: 0.01, output: { model: 'claude-sonnet-5' } },
    {
      type: 'sub_agent_call',
      timestamp: 't2',
      input: { agentId: 'agent-deps', agentName: 'Dependency Check', childRunId: 'c73a3d90-child', input: 'check deps' },
      output: 'All dependencies current.',
      cost: 0.02,
      costs: { USD: 0.02 },
    },
    {
      type: 'sub_agent_call',
      timestamp: 't3',
      input: { agentId: 'agent-watch', agentName: 'Release Watcher', childRunId: 'f755e8c5-child', input: 'watch' },
      output: 'No open incidents.',
      cost: 0.042,
      costs: { USD: 0.042 },
    },
    { type: 'llm_call', timestamp: 't4', role: main, cost: 0.01, output: { model: 'claude-sonnet-5' } },
  ],
})

beforeEach(() => getRun.mockReset())

describe('an opened run of a lead agent', () => {
  it('counts the steps it lists, not the turn counter', () => {
    renderWithProviders(<RunsTab runs={[LEAD]} agentId="agent-lead" openRunId="lead-1" />)
    const facts = screen.getByTestId('opened-run-facts')
    const steps = within(facts).getByText('Steps').nextElementSibling as HTMLElement
    expect(steps.textContent).toBe('4')
    expect(steps.getAttribute('title')).toBe('2 of 50 turns used')
    expect(screen.getAllByTestId(/^run-step-\d+$/)).toHaveLength(4)
    expect(runStepCount({ steps: undefined as any, currentStep: 3 })).toBe(3)
  })

  it('the list row counts the same steps', () => {
    renderWithProviders(<RunsTab runs={[LEAD]} agentId="agent-lead" />)
    const row = screen.getByText('Is v2.4 ready to release?').closest('tr') as HTMLElement
    expect(within(row).getByText('4')).toBeTruthy()
    expect(within(row).queryByText('2/50')).toBeNull()
  })

  it('names each specialist and links its run', () => {
    renderWithProviders(<RunsTab runs={[LEAD]} agentId="agent-lead" openRunId="lead-1" />)
    const step = screen.getByTestId('run-step-1')
    expect(within(step).getByText('Specialist')).toBeTruthy()
    expect(within(step).queryByText('sub_agent_call')).toBeNull()
    expect(within(step).getByTestId('step-specialist').textContent).toContain('Handed work to Dependency Check')
    expect(within(step).getByTestId('step-specialist-run').getAttribute('href')).toBe('/agents/agent-deps/runs/c73a3d90-child')
    expect(within(screen.getByTestId('run-step-2')).getByTestId('step-specialist-run').getAttribute('href')).toBe('/agents/agent-watch/runs/f755e8c5-child')
  })

  it('gives each specialist a cost line, so the lines add up to the run', () => {
    renderWithProviders(<RunsTab runs={[LEAD]} agentId="agent-lead" openRunId="lead-1" />)
    const table = screen.getByTestId('role-costs')
    expect(within(table).getByTestId('role-cost-main').textContent).toContain('$0.02')
    const watch = within(table).getByTestId('role-cost-specialist:agent-watch')
    expect(watch.textContent).toContain('Release Watcher')
    expect(watch.textContent).toContain('Specialist')
    expect(watch.textContent).toContain('$0.04')
    expect(within(table).getByTestId('role-cost-specialist:agent-deps').textContent).toContain('Dependency Check')
  })

  it('a run whose specialist steps carry no spend gets one Specialists line: the rest of its cost', () => {
    const old = run({
      metadata: LEAD.metadata,
      steps: LEAD.steps.map((s) => (s.type === 'sub_agent_call' ? { ...s, cost: undefined, costs: undefined } : s)),
    })
    const lines = specialistCosts(old, old.metadata!.roleCosts)
    expect(Object.keys(lines)).toEqual(['specialists'])
    expect(lines.specialists).toMatchObject({ name: 'Specialists', calls: 2, costs: { USD: 0.062 } })
    // A run whose roles already account for all of it gets no line.
    expect(specialistCosts(run({ ...old, totalCost: 0.02, costs: { USD: 0.02 } }), old.metadata!.roleCosts)).toEqual({})
  })

  it('shows what the run was asked, whole, and folds a long input until Show all', () => {
    const long = `Check the release.\n${'Line of detail. '.repeat(40)}\nLast line.`
    renderWithProviders(<RunsTab runs={[run({ ...LEAD, input: { message: long } })]} agentId="agent-lead" openRunId="lead-1" />)
    const box = screen.getByTestId('run-input-text')
    expect(box.textContent).toBe(long.trim())
    expect(box.className).toContain('line-clamp-4')
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(screen.getByTestId('run-input-text').className).not.toContain('line-clamp-4')
    expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy()
  })

  it('a short input has nothing to expand, and a run asked nothing shows no input', () => {
    const { unmount } = renderWithProviders(<RunsTab runs={[LEAD]} agentId="agent-lead" openRunId="lead-1" />)
    expect(screen.getByTestId('run-input-text').textContent).toBe('Is v2.4 ready to release?')
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull()
    unmount()
    renderWithProviders(<RunsTab runs={[run({ input: undefined })]} agentId="agent-lead" openRunId="lead-1" />)
    expect(screen.queryByTestId('run-input')).toBeNull()
  })

  it("opens a linked run that is not on the pages read (a specialist's run)", async () => {
    const child = run({ id: 'c73a3d90-child', agentId: 'agent-deps', input: { message: 'check deps' }, parentRunId: 'lead-1' })
    getRun.mockResolvedValue(child)
    renderWithProviders(<RunsTab runs={[]} agentId="agent-deps" openRunId="c73a3d90-child" />)
    await waitFor(() => expect(screen.getByTestId('opened-run-c73a3d90-child')).toBeTruthy())
    expect(getRun).toHaveBeenCalledWith('agent-deps', 'c73a3d90-child')
    expect(screen.getByTestId('run-input-text').textContent).toBe('check deps')
  })
})
