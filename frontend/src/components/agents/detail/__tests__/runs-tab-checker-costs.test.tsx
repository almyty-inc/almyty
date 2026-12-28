/**
 * An answer check by several checkers on different vendors gets a line per
 * checker in "Cost by role" and on its verify step.
 *
 * Staging (Ask Northwind, checkers on DeepSeek, Mistral and Anthropic):
 * "Cost by role" showed one "Answer check" line for all of them, so which
 * vendor's check cost what could not be read anywhere.
 */
import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab } from '../runs-tab'
import { checkerCosts } from '../run-roles'
import type { AgentRun } from '@/types'

vi.mock('@/lib/api', () => ({
  promotedSkillsApi: { promote: vi.fn() },
  llmProvidersApi: {
    getAll: vi.fn(async () => [
      { id: 'p-deepseek', type: 'deepseek', name: 'team key' },
      { id: 'p-mistral', type: 'mistral', name: 'Mistral (EU)' },
    ]),
  },
}))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))

const ANSWER_CHECK = { key: 'answer_check', name: 'Answer check', purpose: 'checker', kind: 'model' as const }
const main = { name: 'Main', purpose: 'main', kind: 'model', cost: 0.01, tokens: 4000, calls: 2 }

function run(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: 'run-1',
    agentId: 'agent-1',
    organizationId: 'org-1',
    mode: 'autonomous',
    status: 'completed',
    thread: [],
    workingMemory: {},
    steps: [],
    currentStep: 3,
    maxSteps: 20,
    totalCost: 0.0135,
    totalTokens: 22520,
    executionTime: 4200,
    createdAt: '2026-12-22T10:00:00Z',
    updatedAt: '2026-12-22T10:00:05Z',
    ...overrides,
  }
}

const verify = {
  type: 'verify',
  timestamp: '2026-12-22T10:00:03Z',
  role: ANSWER_CHECK,
  cost: 0.0035,
  costs: { USD: 0.0035 },
  tokens: { input: 18100, output: 420 },
  output: {
    verdict: 'pass',
    reportOnly: true,
    failures: [],
    checkers: [
      { checker: 'checker_1', verdict: 'pass', model: 'deepseek-chat', providerId: 'p-deepseek', cost: 0.0004, costs: { USD: 0.0004 }, tokens: { input: 9000, output: 120 } },
      { checker: 'checker_2', verdict: 'pass', model: 'mistral-large-4', providerId: 'p-mistral', cost: 0.0031, costs: { USD: 0.0031 }, tokens: { input: 9100, output: 300 } },
      { checker: 'code', verdict: 'pass' },
    ],
  },
}

const CHECKED = run({
  metadata: {
    strategy: 'single',
    roleCosts: { main, answer_check: { ...ANSWER_CHECK, cost: 0.0035, costs: { USD: 0.0035 }, tokens: 18520, calls: 1 } },
  },
  steps: [verify as any],
})

function openRun(r: AgentRun) {
  renderWithProviders(<RunsTab runs={[r]} />)
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  // Cost by role sits closed under the steps: open it to read its table.
  const cost = screen.queryByTestId('role-costs-section')
  if (cost) fireEvent.click(within(cost).getByRole('button', { name: /Cost by role/ }))
}

describe('the answer check, a line per checker', () => {
  it('names each checker by its vendor and model, with its own calls, tokens and cost', async () => {
    openRun(CHECKED)
    const table = screen.getByTestId('role-costs')
    const deepseekRow = within(table).getByTestId('role-cost-answer_check:p-deepseek:deepseek-chat')
    // The vendor's name once the providers are read.
    await within(deepseekRow).findByText(/Answer check · DeepSeek/)
    expect(deepseekRow).toHaveTextContent('deepseek-chat')
    expect(deepseekRow).toHaveTextContent(/Checker\s*1\s*9,120\s*<\$0\.001/)
    const mistralRow = within(table).getByTestId('role-cost-answer_check:p-mistral:mistral-large-4')
    expect(mistralRow).toHaveTextContent('Answer check · Mistral AI')
    expect(mistralRow).toHaveTextContent('mistral-large-4')
    expect(mistralRow).toHaveTextContent(/Checker\s*1\s*9,400/)
    // Its cost to the hundredth of a cent in the tooltip.
    expect(within(mistralRow).getByTitle('$0.0031')).toBeInTheDocument()
    // The single panel line is gone: the checkers account for all of it.
    expect(within(table).queryByTestId('role-cost-answer_check')).not.toBeInTheDocument()
    expect(within(table).getByTestId('role-cost-main')).toBeInTheDocument()
  })

  it('lists each checker with its tokens and cost on the verify step', async () => {
    openRun(CHECKED)
    const lines = await screen.findAllByTestId('verify-checker-spend-line')
    expect(lines).toHaveLength(2)
    await within(lines[0]).findByText('DeepSeek')
    expect(lines[0]).toHaveTextContent(/DeepSeek\s*deepseek-chat\s*9,000 in \/ 120 out/)
    expect(lines[1]).toHaveTextContent(/Mistral AI\s*mistral-large-4\s*9,100 in \/ 300 out/)
    // The step's own figures are still the panel's sums.
    expect(screen.getByTestId('verify-input-tokens')).toHaveTextContent('18,100 tokens read')
  })

  it('adds up to the panel line, and leaves what the checkers do not account for on it', () => {
    const older = { ...verify, timestamp: '2026-12-22T10:00:01Z', cost: 0.002, costs: { USD: 0.002 }, output: { verdict: 'fail', failures: [], checkers: [{ checker: 'DeepSeek', verdict: 'fail' }] } }
    const r = run({
      metadata: { roleCosts: { main, answer_check: { ...ANSWER_CHECK, cost: 0.0055, costs: { USD: 0.0055 }, tokens: 20000, calls: 2 } } },
      steps: [older as any, verify as any],
    })
    const split = checkerCosts(r, (id) => (id === 'p-deepseek' ? 'DeepSeek' : undefined))
    expect(Object.values(split.lines).map((l) => [l.name, l.model, l.calls, l.tokens, l.costs])).toEqual([
      ['Answer check · DeepSeek', 'deepseek-chat', 1, 9120, { USD: 0.0004 }],
      // No vendor known: the checker's own name.
      ['Answer check · checker_2', 'mistral-large-4', 1, 9400, { USD: 0.0031 }],
    ])
    expect(split.costs).toEqual({ USD: 0.0035 })

    openRun(r)
    // The older check carried no per-checker spend: its $0.002 stays on "Answer check".
    const rest = screen.getByTestId('role-cost-answer_check')
    expect(rest).toHaveTextContent(/Answer check\s*Checker\s*1/)
    expect(within(rest).getByTitle('$0.002')).toBeInTheDocument()
  })

  it('renders a run recorded before checkers carried their spend as before', () => {
    openRun(
      run({
        metadata: { roleCosts: { main, answer_check: { ...ANSWER_CHECK, cost: 0.0453, tokens: 38000, calls: 3 } } },
        steps: [{ ...verify, output: { verdict: 'pass', failures: [], checkers: [{ checker: 'c1', verdict: 'pass' }] } } as any],
      }),
    )
    expect(screen.getByTestId('role-cost-answer_check')).toHaveTextContent(/Answer check\s*Checker\s*3\s*38,000\s*\$0\.045/)
    expect(screen.queryByTestId('verify-checker-spend')).not.toBeInTheDocument()
  })
})

describe('a reviewer named in the panel is named by that name', () => {
  // Staging 2026-12-22: rows read "Answer check · Ollama" with kimi beside it, not the "Moonshot" set in the panel.
  const named = {
    ...verify,
    output: {
      ...verify.output,
      checkers: [
        { checker: 'Moonshot', verdict: 'pass', model: 'kimi-k2', providerId: 'p-deepseek', cost: 0.0004, costs: { USD: 0.0004 }, tokens: { input: 9000, output: 120 } },
        { checker: 'DeepSeek', verdict: 'pass', model: 'kimi-k2', providerId: 'p-deepseek', cost: 0.0031, costs: { USD: 0.0031 }, tokens: { input: 9100, output: 300 } },
      ],
    },
  }

  it('uses the reviewer name, the model beside it, a line each even on one model', () => {
    const r = run({ metadata: { roleCosts: { main, answer_check: { ...ANSWER_CHECK, cost: 0.0035, costs: { USD: 0.0035 }, tokens: 18520, calls: 1 } } }, steps: [named as any] })
    const split = checkerCosts(r, () => 'Ollama')
    expect(Object.values(split.lines).map((l) => [l.name, l.model])).toEqual([
      ['Answer check · Moonshot', 'kimi-k2'],
      ['Answer check · DeepSeek', 'kimi-k2'],
    ])
  })

  it('on the verify step too', async () => {
    openRun(run({ metadata: { roleCosts: { main, answer_check: { ...ANSWER_CHECK, cost: 0.0035, costs: { USD: 0.0035 }, tokens: 18520, calls: 1 } } }, steps: [named as any] }))
    const lines = await screen.findAllByTestId('verify-checker-spend-line')
    expect(lines[0]).toHaveTextContent(/^Moonshot\s*kimi-k2/)
    expect(lines[1]).toHaveTextContent(/^DeepSeek\s*kimi-k2/)
  })
})

describe('Cost by role on a phone', () => {
  it('scrolls its columns under a pinned role column, so Cost is never cut off', () => {
    openRun(CHECKED)
    const scroll = screen.getByTestId('role-costs-scroll')
    expect(scroll.className).toMatch(/overflow-x-auto/)
    expect(screen.getByTestId('role-costs').className).toMatch(/min-w-0/)
    const roleHeader = within(scroll).getByRole('columnheader', { name: 'Role' })
    expect(roleHeader.className).toMatch(/sticky left-0/)
    // The figures keep to one line; only the role wraps.
    expect(within(scroll).getByRole('columnheader', { name: 'Cost' }).className).toMatch(/whitespace-nowrap/)
    for (const cell of within(screen.getByTestId('role-cost-main')).getAllByRole('cell').slice(1)) expect(cell.className).toMatch(/whitespace-nowrap/)
    expect(within(screen.getByTestId('role-cost-main')).getAllByRole('cell')[0].className).toMatch(/sticky left-0/)
  })
})

describe('the Runs tab while its runs are read', () => {
  it('shows loading, never "No runs yet"', () => {
    renderWithProviders(<RunsTab runs={[]} loading />)
    expect(screen.getByTestId('runs-loading')).toBeInTheDocument()
    expect(screen.queryByText('No runs yet')).not.toBeInTheDocument()
  })
})
