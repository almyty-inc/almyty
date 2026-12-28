/**
 * A run of a multi-model agent says which role acted on each step, on
 * which model, and what each role cost.
 *
 * Without this, a cascade run read as a list of llm_call steps with no way
 * to tell the cheap drafter from the main model, or to see where the money
 * went. Runs from before roles existed carry none of it and must still
 * render as they did.
 */
import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab } from '../runs-tab'
import type { AgentRun } from '@/types'

vi.mock('@/lib/api', () => ({ promotedSkillsApi: { promote: vi.fn() } }))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))

const role = (key: string, name: string, purpose: string, kind: 'model' | 'agent' = 'model') => ({ key, name, purpose, kind })

function run(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: 'run-1',
    agentId: 'agent-1',
    organizationId: 'org-1',
    mode: 'autonomous',
    status: 'running',
    thread: [],
    workingMemory: {},
    steps: [],
    currentStep: 4,
    maxSteps: 20,
    totalCost: 0.0231,
    totalTokens: 5400,
    executionTime: 4200,
    createdAt: '2026-09-24T10:00:00Z',
    updatedAt: '2026-09-24T10:00:05Z',
    ...overrides,
  }
}

const CASCADE_RUN = run({
  metadata: {
    strategy: 'cascade',
    roleCosts: {
      drafter: { name: 'Drafter', purpose: 'drafter', cost: 0.0012, tokens: 3000, calls: 2 },
      main: { name: 'Main', purpose: 'main', cost: 0.0204, tokens: { input: 1500, output: 400 }, calls: 1 },
      checker: { name: 'Checker', purpose: 'checker', cost: 0.0015, tokens: 500, calls: 1 },
    },
  },
  steps: [
    {
      type: 'llm_call',
      timestamp: '2026-09-24T10:00:01Z',
      role: role('drafter', 'Drafter', 'drafter'),
      cost: 0.0012,
      tokens: { input: 2500, output: 500 },
      duration: 900,
      output: { status: 'drafted', model: 'gpt-4o-mini', providerId: 'prov-openai' },
    },
    {
      type: 'verify',
      timestamp: '2026-09-24T10:00:02Z',
      role: role('checker', 'Checker', 'checker'),
      cost: 0.0015,
      output: { verdict: 'fail', failures: [{ rule: 'unsupported claim' }], model: 'claude-haiku' },
    },
    {
      type: 'llm_call',
      timestamp: '2026-09-24T10:00:03Z',
      role: role('main', 'Main', 'main'),
      cost: 0.0204,
      output: {
        status: 'escalated',
        routing: { modelId: 'card-1', modelVersionId: null, vendorModelId: 'gpt-4o', providerId: 'prov-openai', rationale: 'cheapest validated', attempt: 1, tried: [], rejected: [] },
      },
    },
    {
      type: 'judge',
      timestamp: '2026-09-24T10:00:04Z',
      role: role('checker', 'Checker', 'checker'),
      output: { strategy: 'best_of_n', picked: 2, candidates: 3 },
    },
    {
      type: 'teammate_call',
      timestamp: '2026-09-24T10:00:05Z',
      role: role('teammate_1', 'Critic', 'teammate', 'agent'),
      input: { teammate: 'teammate_1' },
      output: { preview: 'Two sources disagree on the date.' },
    },
  ],
})

function openRun(r: AgentRun) {
  renderWithProviders(<RunsTab runs={[r]} />)
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  // Cost by role sits closed under the steps: open it to read its table.
  const cost = screen.queryByTestId('role-costs-section')
  if (cost) fireEvent.click(within(cost).getByRole('button', { name: /Cost by role/ }))
}

describe('an autonomous run with several models', () => {
  it('shows which role and model acted on each step, and its cost', () => {
    openRun(CASCADE_RUN)

    const drafted = screen.getByTestId('run-step-0')
    expect(within(drafted).getByTestId('step-role')).toHaveTextContent('Drafter')
    expect(drafted).toHaveTextContent('gpt-4o-mini')
    expect(drafted).toHaveTextContent('Drafted an answer for the checker')
    expect(drafted).toHaveTextContent('$0.001')
    expect(drafted).toHaveTextContent('2,500 in / 500 out')

    const escalated = screen.getByTestId('run-step-2')
    expect(within(escalated).getByTestId('step-role')).toHaveTextContent('Main')
    expect(escalated).toHaveTextContent('The draft failed the check; the main role redoes this step')
    // A routed call names the card that answered.
    expect(within(escalated).getByTestId('routing-attribution')).toHaveTextContent('gpt-4o')
    expect(escalated).toHaveTextContent('$0.02')
    expect(escalated).not.toHaveTextContent('$0.0204')

    expect(screen.getByTestId('run-step-3')).toHaveTextContent('Picked candidate 2 of 3')
    const handed = screen.getByTestId('run-step-4')
    expect(handed).toHaveTextContent('Critic')
    // The name set on the page, never the role's key.
    expect(handed).toHaveTextContent('Handed work to Critic — Two sources disagree on the date.')
    expect(handed).not.toHaveTextContent('teammate_1')
    // Summarised steps do not repeat themselves as raw JSON.
    expect(handed).not.toHaveTextContent('Out:')
  })

  it('names teammates as set on the page and shows what the lead sent and what came back, folded', () => {
    const answer = `No injection found.\n${'The query builder escapes every value. '.repeat(20)}\nLast line of the review.`
    openRun(
      run({
        status: 'completed',
        metadata: {
          strategy: 'single',
          roleCosts: {
            main: { name: 'Lead', purpose: 'main', cost: 0.01, tokens: 100, calls: 2 },
            teammate_1: { name: 'Security reviewer (DeepSeek)', purpose: 'teammate', kind: 'model', cost: 0.002, tokens: 50, calls: 1 },
          },
        },
        steps: [
          {
            type: 'teammate_call',
            timestamp: '2026-09-24T10:00:01Z',
            role: role('teammate_1', 'Security reviewer (DeepSeek)', 'teammate'),
            input: { teammate: 'teammate_1', teammateName: 'Security reviewer (DeepSeek)', request: 'Review PR #1478 for SQL injection.' },
            output: { preview: answer.slice(0, 200), answer },
          },
          // A step recorded before calls carried their label: the run's cost lines name the teammate.
          { type: 'llm_call', timestamp: '2026-09-24T10:00:02Z', role: role('main', 'Lead', 'main'), output: { toolCalls: [{ name: 'ask_teammate_1', hasResult: true }] } },
          { type: 'llm_call', timestamp: '2026-09-24T10:00:03Z', role: role('main', 'Lead', 'main'), output: { toolCalls: [{ name: 'ask_teammate_1', label: 'Security reviewer (DeepSeek)', hasResult: true }] } },
        ],
      }),
    )
    const handed = screen.getByTestId('run-step-0')
    expect(handed).toHaveTextContent('Handed work to Security reviewer (DeepSeek)')
    expect(screen.getByTestId('run-step-0-teammate-request')).toHaveTextContent('Review PR #1478 for SQL injection.')
    const shown = screen.getByTestId('run-step-0-teammate-answer')
    expect(shown).toHaveTextContent('Last line of the review.')
    fireEvent.click(within(shown).getByRole('button', { name: 'Show all' }))
    expect(within(shown).getByRole('button', { name: 'Show less' })).toBeInTheDocument()
    expect(screen.getByTestId('run-step-1')).toHaveTextContent('Called Security reviewer (DeepSeek)')
    expect(screen.getByTestId('run-step-2')).toHaveTextContent('Called Security reviewer (DeepSeek)')
    expect(screen.getByTestId('run-step-1')).not.toHaveTextContent('Called ask_teammate_1')
    expect(within(screen.getByTestId('role-costs')).getByTestId('role-cost-teammate_1')).toHaveTextContent('Security reviewer (DeepSeek)')
  })

  it('stamps the checker on its verify step too', () => {
    openRun(CASCADE_RUN)
    const verify = screen.getAllByTestId('step-role').find((el) => el.textContent?.includes('claude-haiku'))
    expect(verify).toHaveTextContent('Checker')
  })

  it('puts a cost-by-role table under the steps, most expensive first', () => {
    openRun(CASCADE_RUN)
    const table = screen.getByTestId('role-costs')
    expect(table).toHaveTextContent('Cost by role')
    expect(within(table).getByTestId('run-strategy')).toHaveTextContent('Cascade')

    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(['role-cost-main', 'role-cost-checker', 'role-cost-drafter'])
    // The role is named once: "Main", not "Main | Main" (the purpose only when it says more),
    // and with no purpose saying more on any row there is no empty Purpose column at all.
    expect(within(table).queryByRole('columnheader', { name: 'Purpose' })).toBeNull()
    const cells = (id: string) => within(within(table).getByTestId(id)).getAllByRole('cell').map((c) => c.textContent)
    // Main names the model its steps ran on, as the checker rows do.
    expect(cells('role-cost-main')).toEqual(['Maingpt-4o', '1', '1,900', '$0.02'])
    expect(within(within(table).getByTestId('role-cost-main')).getByTestId('role-cost-model')).toHaveTextContent('gpt-4o')
    expect(cells('role-cost-drafter')).toEqual(['Draftergpt-4o-mini', '2', '3,000', '$0.001'])
    // The exact amount stays in the tooltip.
    expect(within(within(table).getByTestId('role-cost-main')).getByText('$0.02')).toHaveAttribute('title', '$0.0204')

    // Under the steps: the run view leads with what the run found.
    const steps = screen.getByRole('heading', { name: 'Steps' })
    expect(steps.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders an older run without roles as it always did', () => {
    openRun(
      run({
        steps: [{ type: 'llm_call', timestamp: '2026-09-24T10:00:01Z', cost: 0.002, output: { content: 'hello' } }],
      }),
    )
    expect(screen.queryByTestId('role-costs')).not.toBeInTheDocument()
    expect(screen.queryByTestId('step-role')).not.toBeInTheDocument()
    expect(screen.getByTestId('run-step-0-reply')).toHaveTextContent(/^hello$/)
    expect(screen.getByTestId('run-step-0')).not.toHaveTextContent('{"content"')
    expect(screen.getByTestId('run-step-0')).toHaveTextContent('$0.002')
  })
})

// Run 92f17cec: the answer check was $0.0453 of the run's $0.0623, and
// "Cost by role" showed only the main role's $0.0170.
describe('cost by role includes the answer check', () => {
  const main = { name: 'Main', purpose: 'main', kind: 'model', cost: 0.017, tokens: 38854, calls: 4 }

  it('shows the line the run recorded for it', () => {
    openRun(
      run({
        status: 'completed',
        metadata: { strategy: 'single', roleCosts: { main, answer_check: { name: 'Answer check', purpose: 'checker', kind: 'model', cost: 0.0453, tokens: 38000, calls: 3 } } },
        steps: [],
      }),
    )
    expect(screen.getByTestId('role-cost-answer_check')).toHaveTextContent(/Answer check\s*Checker\s*3\s*38,000\s*\$0\.045/)
  })

  it('adds it from the verify steps of a run that did not record it', () => {
    openRun(
      run({
        status: 'completed',
        metadata: { strategy: 'single', roleCosts: { main } },
        steps: [
          { type: 'verify', timestamp: '2026-11-12T00:00:01Z', cost: 0.0152, output: { verdict: 'fail', failures: [] } },
          { type: 'verify', timestamp: '2026-11-12T00:00:02Z', cost: 0.0149, output: { verdict: 'fail', failures: [] } },
          { type: 'verify', timestamp: '2026-11-12T00:00:03Z', cost: 0.0152, output: { verdict: 'fail', exhausted: true, failures: [] } },
        ],
      }),
    )
    expect(screen.getByTestId('role-cost-answer_check')).toHaveTextContent(/Answer check\s*Checker\s*3\s*0\s*\$0\.045/)
  })
})
