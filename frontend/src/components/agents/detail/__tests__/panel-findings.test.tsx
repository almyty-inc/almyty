/**
 * Who caught what, from run 11ea349e's panel: only the Dutch and EU law
 * reviewer said there is no data processing agreement; it and the
 * Northgate side both asked for control over sub-processors; Main said
 * nothing about clause 6.1. The run view leads with that comparison and
 * the combined answer, and the cost table sits closed under the steps.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { PanelFindings, onlyOneCaught, panelFindingsOf } from '../panel-findings'
import { RunsTab } from '../runs-tab'
import type { AgentRun } from '@/types'

vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))
vi.mock('../route-trace-timeline', () => ({ RouteTraceTimeline: () => null }))
vi.mock('@/hooks/use-live-run', () => ({ useLiveRun: (_a: string, run: AgentRun) => ({ run, connection: 'idle' }) }))

const reviewers = [
  { label: 'Main', roleKey: 'main', model: 'gpt-4o-2024-08-06' },
  { label: 'Northgate side', roleKey: 'panelist_1', model: 'claude-sonnet-4-6' },
  { label: 'Dutch and EU law', roleKey: 'panelist_2', model: 'gpt-4.1-2025-04-14' },
]
const findings = [
  { finding: 'No data processing agreement', source: 'Clause 6.1', raisedBy: ['Dutch and EU law'], exclusive: true as const },
  { finding: 'No control over sub-processors', source: 'Clause 6.1', raisedBy: ['Northgate side', 'Dutch and EU law'] },
  { finding: 'Lien over stored stock', source: 'Clause 5.3', raisedBy: ['Main', 'Northgate side', 'Dutch and EU law'] },
]
const memo = '**Do not sign as drafted.**\n\n## Must change before signing\n\nClause 6.1: no data processing agreement (only Dutch and EU law raised this).'
const judge = (output: Record<string, unknown>) => ({ type: 'judge', role: { key: 'judge', name: 'Judge', purpose: 'judge', kind: 'model' }, output: { strategy: 'panel', answer: memo, ...output } })

describe('reading who caught what', () => {
  it('takes the reviewers and findings off the panel judge', () => {
    expect(panelFindingsOf({ steps: [judge({ reviewers, findings })] as any })).toEqual({ reviewers, findings, memoNotes: [] })
  })

  it('shows nothing when the judge gave no list, or the list names nobody on the panel', () => {
    expect(panelFindingsOf({ steps: [judge({ reviewers })] as any })).toBeNull()
    expect(panelFindingsOf({ steps: [judge({ reviewers, findings: [{ finding: 'X', raisedBy: ['Somebody'] }] })] as any })).toBeNull()
    expect(panelFindingsOf({ steps: [judge({ findings })] as any })).toBeNull()
    expect(panelFindingsOf({ steps: [{ type: 'judge', output: { strategy: 'best_of_n', reviewers, findings } }] as any })).toBeNull()
  })

  it('drops a name that is not a reviewer and keeps the rest', () => {
    const read = panelFindingsOf({ steps: [judge({ reviewers, findings: [{ finding: 'A', raisedBy: ['Main', 'Ghost'] }] })] as any })
    expect(read?.findings).toEqual([{ finding: 'A', raisedBy: ['Main'] }])
  })

  it('calls out a finding only one reviewer raised, when every other answer was checked for it', () => {
    expect(onlyOneCaught(findings[0], 3)).toBe('Only Dutch and EU law caught this')
    expect(onlyOneCaught(findings[1], 3)).toBeNull()
  })

  it('run 8399e189: one mark without that check is no "only"', () => {
    // The DPA row said "Only Dutch and EU law caught this" while Northgate side had asked to add a DPA.
    const unchecked = { finding: 'No GDPR data processing agreement', source: '6.1', raisedBy: ['Dutch and EU law'] }
    expect(onlyOneCaught(unchecked, 3)).toBeNull()
    // A stray flag on a finding more than one raised is not read.
    const read = panelFindingsOf({ steps: [judge({ reviewers, findings: [{ ...findings[1], exclusive: true }] })] as any })
    expect(read?.findings[0]).not.toHaveProperty('exclusive')
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings: [unchecked] })] as any }} />)
    expect(screen.queryByTestId('panel-finding-0-only')).toBeNull()
    expect(within(screen.getByTestId('panel-findings-list')).getAllByRole('listitem')[0]).toHaveTextContent('Raised by Dutch and EU law')
  })
})

describe('the comparison', () => {
  it('a row per finding, a column per reviewer with its model, a mark where it raised it', () => {
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings })] as any }} />)
    const table = screen.getByTestId('panel-findings-table')
    const heads = within(table).getAllByTestId('panel-reviewer')
    expect(heads.map((h) => h.textContent)).toEqual(['Maingpt-4o-2024-08-06', 'Northgate sideclaude-sonnet-4-6', 'Dutch and EU lawgpt-4.1-2025-04-14'])
    const dpa = screen.getByTestId('panel-finding-0')
    expect(dpa).toHaveTextContent('No data processing agreement')
    expect(dpa).toHaveTextContent('Clause 6.1')
    expect(within(dpa).getByLabelText('Raised by Dutch and EU law')).toBeInTheDocument()
    expect(within(dpa).getByLabelText('Not raised by Main')).toBeInTheDocument()
    expect(within(dpa).getByLabelText('Not raised by Northgate side')).toBeInTheDocument()
    expect(screen.getByTestId('panel-finding-0-only')).toHaveTextContent('Only Dutch and EU law caught this')
    expect(dpa.className).toMatch(/bg-info-subtle/)
    const sub = screen.getByTestId('panel-finding-1')
    expect(within(sub).getByLabelText('Raised by Northgate side')).toBeInTheDocument()
    expect(within(sub).getByLabelText('Not raised by Main')).toBeInTheDocument()
    expect(screen.queryByTestId('panel-finding-1-only')).toBeNull()
  })

  it('on a phone, each finding says who raised it', () => {
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings })] as any }} />)
    const items = within(screen.getByTestId('panel-findings-list')).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Only Dutch and EU law caught this')
    expect(items[1]).toHaveTextContent('Raised by Northgate side, Dutch and EU law')
  })
})

describe('checked credits, from run e7ef9c4f', () => {
  const dpaQuote = 'This clause gives no data processing agreement (DPA), no limits on sub-processors'
  const checked = [
    { finding: 'Sub-processors at Northgate\'s discretion', source: '6.1', priority: 'high', raisedBy: ['Main', 'Northgate side', 'Dutch and EU law'], quotes: { Main: 'Provider can use data processors at its discretion', 'Northgate side': 'may pass buyer names to any carrier partner it chooses', 'Dutch and EU law': 'Northgate can use sub-processors as it likes' } },
    { finding: 'No data processing agreement (DPA)', source: '6.1', priority: 'high', raisedBy: ['Dutch and EU law'], quotes: { 'Dutch and EU law': dpaQuote }, exclusive: true },
    { finding: 'Liability cap of roughly EUR 17,100', source: '5.1', raisedBy: ['Northgate side'], quotes: { 'Northgate side': 'that cap is roughly EUR 17,100' } },
    { finding: 'Lien over all stock', source: '4.1', raisedBy: ['Main'], unconfirmed: ['Dutch and EU law'], quotes: { Main: 'Provider has a lien over our stock', 'Dutch and EU law': 'Northgate gets a lien over all our stock' } },
  ]

  it('opening a finding shows each reviewer\'s own words', () => {
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings: checked })] as any }} />)
    // One reviewer alone first, in the judge's order: the DPA, then the figure.
    expect(screen.getByTestId('panel-finding-0')).toHaveTextContent('No data processing agreement (DPA)')
    expect(screen.getByTestId('panel-finding-0-only')).toHaveTextContent('Only Dutch and EU law caught this')
    expect(screen.getByTestId('panel-finding-1')).toHaveTextContent('EUR 17,100')
    expect(screen.queryByTestId('panel-finding-0-quotes')).toBeNull()
    fireEvent.click(screen.getByTestId('panel-finding-0-toggle'))
    expect(screen.getByTestId('panel-finding-0-quotes')).toHaveTextContent(`Dutch and EU law: “${dpaQuote}”`)
    // Hovering the mark shows the same quote.
    expect(within(screen.getByTestId('panel-finding-0')).getByLabelText('Raised by Dutch and EU law').closest('span[title]')).toHaveAttribute('title', `Dutch and EU law: “${dpaQuote}”`)
  })

  it('an unconfirmed credit is a "?" and never makes a finding "only X"', () => {
    const lien = checked[3] as any
    expect(onlyOneCaught(lien, 3)).toBeNull()
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings: checked })] as any }} />)
    const row = screen.getByTestId('panel-finding-3')
    expect(within(row).getByLabelText('Quoted, not confirmed: Dutch and EU law')).toHaveTextContent('?')
    expect(screen.queryByTestId('panel-finding-3-only')).toBeNull()
  })

  it('shows the top findings, one reviewer alone and must-change first, and the rest on request', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ finding: `Point ${i + 1}`, raisedBy: ['Main', 'Northgate side'], quotes: {} }))
    many[10] = { finding: 'Point 11', raisedBy: ['Northgate side'], quotes: {} }
    many[11] = { ...many[11], priority: 'high' } as any
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings: many })] as any }} />)
    const table = screen.getByTestId('panel-findings-table')
    expect(within(table).getAllByRole('row')).toHaveLength(1 + 8)
    expect(screen.getByTestId('panel-finding-0')).toHaveTextContent('Point 11')
    expect(screen.getByTestId('panel-finding-1')).toHaveTextContent('Point 12')
    expect(screen.getByTestId('panel-finding-2')).toHaveTextContent('Point 1')
    fireEvent.click(screen.getByTestId('panel-findings-show-all'))
    expect(within(table).getAllByRole('row')).toHaveLength(1 + 12)
    expect(screen.getByTestId('panel-findings-show-all')).toHaveTextContent('Show the top 8')
  })

  it('lists the answer\'s sentences that go further than the quotes', () => {
    const memoNotes = [{ source: '4.2', said: '**Why it matters:** Dutch and EU law treated it as part of the same package.', backedBy: ['Main', 'Northgate side'] }]
    render(<PanelFindings run={{ steps: [judge({ reviewers, findings: checked, memoNotes })] as any }} />)
    const notes = screen.getByTestId('panel-memo-notes')
    expect(notes).toHaveTextContent('1 sentence in the answer goes further than the quotes')
    expect(notes).toHaveTextContent('Clause 4.2: “Why it matters: Dutch and EU law treated it as part of the same package.” The quotes back Main, Northgate side.')
  })
})

describe('the opened panel run leads with what it found', () => {
  const run = {
    id: '11ea349e-ca08-4975-a723-251aa5ad8c14', agentId: 'a-1', status: 'completed',
    input: 'Northgate sent their draft for the Venlo warehouse. Can you review it?', output: memo,
    totalCost: 0.154, totalTokens: 22004, executionTime: 171000, currentStep: 1, maxSteps: 10, toolCallCount: 0,
    createdAt: '2026-12-28T16:00:00Z', updatedAt: '2026-12-28T16:02:51Z',
    metadata: { strategy: 'panel', roleCosts: { judge: { name: 'Judge', purpose: 'judge', kind: 'model', cost: 0.082, tokens: 10090, calls: 1 }, main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.01, tokens: 2000, calls: 1 } } },
    steps: [
      { type: 'llm_call', role: { key: 'panelist_2', name: 'Dutch and EU law', purpose: 'panelist', kind: 'model' }, cost: 0.012, output: { status: 'panel_answer', content: 'Clause 6: no DPA.', model: 'gpt-4.1-2025-04-14' } },
      judge({ reviewers, findings }),
      { type: 'llm_call', role: { key: 'main', name: 'Main', purpose: 'main', kind: 'model' }, cost: 0.01, output: { status: 'completed', content: memo, model: 'gpt-4o-2024-08-06' } },
    ],
  } as unknown as AgentRun

  it('findings, then the answer, then the input, then the steps, then the cost, closed', () => {
    renderWithProviders(<RunsTab agentId="a-1" runs={[run]} openRunId={run.id} />)
    const order = ['panel-findings', 'run-output', 'run-input', 'run-step-0', 'role-costs-section'].map((id) => screen.getByTestId(id))
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    // The cost table is closed, its total beside its title.
    const cost = screen.getByTestId('role-costs-section')
    expect(within(cost).getByRole('button', { name: /Cost by role/ })).toHaveAttribute('aria-expanded', 'false')
    expect(cost).toHaveTextContent('$0.15 in all')
    expect(screen.getByTestId('role-costs').parentElement).toHaveAttribute('hidden')
    fireEvent.click(within(cost).getByRole('button', { name: /Cost by role/ }))
    expect(screen.getByTestId('role-costs').parentElement).not.toHaveAttribute('hidden')
  })
})
