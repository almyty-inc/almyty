/**
 * Found filming the always-on "PR review panel" (run bb646519, 2026-12-23):
 * - it posted its review, then reached its token budget, and the run read a
 *   bare "Failed";
 * - its "Cost by role" rows summed to $0.89 of the $1.82 in its header;
 * - its teammates' answers showed raw markdown ("## Findings", "**");
 * - the runs list cut "Woken by GitHub: pull request ..." off at 1200 px, and
 *   on a phone showed only Status and Input.
 */
import { describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab } from '../runs-tab'
import { RoleCostTable, unaccountedCost } from '../run-roles'
import { TeammateExchange } from '../step-body'
import { stoppedOn } from '@/lib/run-stopped'
import type { AgentRun } from '@/types'

vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))
vi.mock('../route-trace-timeline', () => ({ RouteTraceTimeline: () => null }))
vi.mock('@/hooks/use-live-run', () => ({ useLiveRun: (_a: string, run: AgentRun) => ({ run, connection: 'idle' }) }))

const role = (name: string, purpose: string, cost: number) => ({ name, purpose, kind: 'model', cost, costs: { USD: cost }, tokens: 1000, calls: 1 })

const filmed = {
  id: 'bb646519', agentId: 'a-1', status: 'failed', steps: [],
  input: 'Woken by GitHub: pull request opened or updated on northwind-shop-demo, the payload naming pull request #28 and its new commits',
  output: null,
  error: 'TOKEN_LIMIT_EXCEEDED: The run reached its token budget.',
  totalCost: 1.8178011, costs: { USD: 1.8178011 }, totalTokens: 519761, executionTime: 329317, currentStep: 9, maxSteps: 50, toolCallCount: 20,
  createdAt: '2026-12-23T08:02:57.000Z', updatedAt: '2026-12-23T08:14:30.000Z',
  metadata: {
    triggerType: 'always_on',
    limitTrip: { code: 'TOKEN_LIMIT_EXCEEDED', message: 'The run reached its token budget.' },
    actionsTaken: [{ tool: 'github_issues_pulls_create_review', at: '2026-12-23T08:13:19.000Z' }],
    roleCosts: {
      main: role('Main', 'main', 0.788074),
      teammate_1: role('Security reviewer (DeepSeek)', 'teammate', 0.0037764),
      teammate_2: role('Correctness reviewer (Moonshot)', 'teammate', 0.067184),
      teammate_3: role('Tests reviewer (Amazon)', 'teammate', 0.0248149),
      teammate_4: role('Second opinion (Mistral)', 'teammate', 0.0063868),
    },
  },
} as unknown as AgentRun

describe('a run that stopped on a limit after acting', () => {
  it('reads "Stopped: token limit" with what it did, not a bare Failed', async () => {
    renderWithProviders(<RunsTab agentId="a-1" runs={[filmed]} openRunId="bb646519" />)
    const card = await screen.findByTestId('opened-run-bb646519')
    expect(within(card).getAllByText('Stopped: token limit').length).toBeGreaterThan(0)
    expect(within(card).queryByText('Failed')).toBeNull()
    const note = within(card).getByTestId('run-stopped')
    expect(note).toHaveTextContent('Done before it stopped:')
    expect(within(note).getByTestId('run-stopped-actions').querySelectorAll('li')).toHaveLength(1)
  })

  it('maps every limit to words, and leaves other failures alone', () => {
    expect(stoppedOn({ status: 'failed', metadata: { limitTrip: { code: 'MAX_STEPS_EXCEEDED' } } })?.label).toBe('Stopped: step limit')
    expect(stoppedOn({ status: 'failed', metadata: { limitTrip: { code: 'BUDGET_EXCEEDED' } } })?.label).toBe('Stopped: cost cap')
    expect(stoppedOn({ status: 'failed', metadata: {} })).toBeNull()
    expect(stoppedOn({ status: 'completed', metadata: { limitTrip: { code: 'TIMEOUT' } } })).toBeNull()
  })

  it('shows the stopped label in the list too', () => {
    renderWithProviders(<RunsTab agentId="a-1" runs={[filmed]} />)
    expect(screen.getByText('Stopped: token limit')).toBeInTheDocument()
  })
})

describe('Cost by role adds up to the run header', () => {
  it('adds the spend no role accounts for as its own line', () => {
    renderWithProviders(<RoleCostTable run={filmed} />)
    const other = screen.getByTestId('role-cost-other')
    expect(other).toHaveTextContent('Other (context summaries, retries)')
    const line = unaccountedCost(filmed, (filmed.metadata as any).roleCosts)!
    const rows = Object.values((filmed.metadata as any).roleCosts as Record<string, { cost: number }>).reduce((s, r) => s + r.cost, 0) + line.cost
    expect(rows).toBeCloseTo(filmed.totalCost, 6)
  })

  it('adds no line when the rows already add up', () => {
    const roleCosts = { main: role('Main', 'main', 1), context_summary: role('Context summaries', 'summariser', 0.5) }
    expect(unaccountedCost({ totalCost: 1.5, costs: { USD: 1.5 } }, roleCosts)).toBeNull()
    renderWithProviders(<RoleCostTable run={{ ...filmed, totalCost: 1.5, costs: { USD: 1.5 }, metadata: { roleCosts } } as unknown as AgentRun} />)
    expect(screen.queryByTestId('role-cost-other')).toBeNull()
    expect(screen.getByTestId('role-cost-context_summary')).toHaveTextContent('Context summaries')
  })
})

describe('a teammate answer', () => {
  it('is rendered from its markdown', async () => {
    const step = { type: 'teammate_call', input: { request: 'Review this patch.' }, output: { answer: '## Findings\n\n**F1** `src/giftcard.ts:36` uses `Math.max`' } }
    renderWithProviders(<TeammateExchange step={step as any} index={13} />)
    const answer = screen.getByTestId('run-step-13-teammate-answer')
    // The renderer is loaded off the first paint (assistant-markdown.tsx).
    await waitFor(() => expect(answer.querySelector('strong')).not.toBeNull(), { timeout: 15000 })
    expect(answer.querySelector('h2')?.textContent).toBe('Findings')
    expect(answer.textContent).not.toContain('**')
    expect(answer.textContent).not.toContain('##')
  })
})

describe('the runs list', () => {
  it('gives Input the rest of the row, two lines at most, the whole line on hover', () => {
    renderWithProviders(<RunsTab agentId="a-1" runs={[filmed]} />)
    const cell = screen.getByTestId('run-row-input-bb646519')
    expect(cell.className).toContain('w-full')
    expect(cell.className).not.toContain('max-w-[200px]')
    const line = cell.firstElementChild as HTMLElement
    expect(line.className).toContain('line-clamp-2')
    expect(line.className).not.toContain('truncate')
    expect(line.getAttribute('title')).toContain('Woken by GitHub')
  })

  it('keeps Status, Input and Cost on a phone and hides the rest below sm', () => {
    renderWithProviders(<RunsTab agentId="a-1" runs={[filmed]} />)
    const heads = screen.getAllByRole('columnheader')
    const shown = heads.filter((h) => !h.className.split(' ').includes('hidden')).map((h) => h.textContent)
    expect(shown).toEqual(['Status', 'Input', 'Cost'])
  })
})
