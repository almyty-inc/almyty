/**
 * A panel's answers in the run view, and files in Try it.
 *
 * A staging run of the contract-review example kept each panelist's memo
 * cut to 200 characters, and "Show all" opened the same 200 characters.
 * The answers are now kept whole and shown whole, as the model wrote them,
 * and the judge's combined answer has its own place on the judge step.
 * Try it could not take the contract PDF at all; it now has the chat's
 * paperclip for autonomous agents.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@/test/setup'
import { agentsApi, filesApi } from '@/lib/api'
import { JudgedAnswer, StepBody, strategyAnswerText } from '../step-body'
import { OverviewTab } from '../overview-tab'
import { RunPanel } from '../run-panel'
import { RunsTab, costElsewhereNote } from '../runs-tab'
import type { Agent, AgentRun } from '@/types'

vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/lib/api', () => ({
  agentsApi: { invoke: vi.fn(), sendRunInput: vi.fn(), getRun: vi.fn() },
  filesApi: { upload: vi.fn() },
}))
vi.mock('../integration-snippets', () => ({ IntegrationSnippets: () => null }))
vi.mock('../agent-config-panel', () => ({ AgentConfigPanel: () => null }))
vi.mock('../route-trace-timeline', () => ({ RouteTraceTimeline: () => null }))
vi.mock('@/hooks/use-live-run', () => ({ useLiveRun: (_a: string, run: AgentRun) => ({ run, connection: 'idle' }) }))

const memo = ['# Risk memo', '', '## Must change before signing', '- Clause 4.1: lien without a cap.', ...Array.from({ length: 12 }, (_, i) => `- Point ${i + 1}.`), '- Clause 6.1: no data processing agreement.'].join('\n')

describe('a panel answer on its step', () => {
  it('is shown whole, folded until Show all', () => {
    render(<StepBody step={{ type: 'llm_call', output: { status: 'panel_answer', content: memo } }} index={2} />)
    const answer = screen.getByTestId('run-step-2-answer')
    expect(answer).toHaveTextContent('Clause 6.1: no data processing agreement.')
    expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
    expect(screen.queryByTestId('run-step-2-reply')).toBeNull()
  })

  it('says a step recorded before answers were kept whole was cut', () => {
    const cut = 'x'.repeat(200)
    expect(strategyAnswerText({ type: 'llm_call', output: { status: 'panel_answer', content: cut } })).toBe(`${cut}…`)
    expect(strategyAnswerText({ type: 'llm_call', output: { status: 'panel_answer', content: memo } })).toBe(memo)
    expect(strategyAnswerText({ type: 'llm_call', output: { status: 'candidate', content: 'c' } })).toBe('c')
    expect(strategyAnswerText({ type: 'llm_call', output: { status: 'completed', content: memo } })).toBe(memo)
    expect(strategyAnswerText({ type: 'llm_call', output: { status: 'escalated', content: 'c' } })).toBeNull()
  })
})

/**
 * The same run: the final Main step showed "*This memo consolidate…" (200
 * characters) above an Output holding the whole memo, the Output box
 * scrolled inside itself, and Main's own panel answer showed $0 with no
 * model although its call was charged on the final step.
 */
describe('the run view of a judged panel', () => {
  const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model' }
  const steps: any[] = [
    { type: 'llm_call', role: { key: 'p1', name: 'Dutch and EU law', purpose: 'panelist', kind: 'model' }, cost: 0.012, costs: { USD: 0.012 }, output: { status: 'panel_answer', content: memo, model: 'gpt-4.1' } },
    { type: 'llm_call', role: MAIN, cost: 0, output: { status: 'panel_answer', content: memo, model: 'gpt-4o-2024-08-06', costCountedIn: 'answer' } },
    { type: 'judge', role: { key: 'judge', name: 'Judge', purpose: 'judge', kind: 'model' }, cost: 0.08, output: { strategy: 'panel', answer: memo } },
    { type: 'llm_call', role: MAIN, cost: 0.01, costs: { USD: 0.01 }, output: { status: 'completed', content: memo, model: 'gpt-4o-2024-08-06' } },
  ]

  it('says where the main role\'s answer was charged, not $0', () => {
    expect(costElsewhereNote(steps, 1)).toBe('Cost in step 4')
    expect(costElsewhereNote(steps, 0)).toBeNull()
    expect(costElsewhereNote(steps, 3)).toBeNull()
    // Still running: the answer step is not there yet.
    expect(costElsewhereNote(steps.slice(0, 3), 1)).toBe('Cost counted on the answer step')
  })

  it('shows the note and the model on the step in the opened run', () => {
    const run = {
      id: 'r-panel', agentId: 'a-1', status: 'completed', input: 'Review it', output: memo, steps,
      totalCost: 0.1, totalTokens: 10, executionTime: 1000, currentStep: 1, maxSteps: 10, toolCallCount: 0,
      createdAt: '2026-12-28T16:00:00Z', updatedAt: '2026-12-28T16:00:01Z',
    } as unknown as AgentRun
    renderWithProviders(<RunsTab agentId="a-1" runs={[run]} openRunId={run.id} />)
    expect(screen.getByTestId('run-step-1-cost-elsewhere')).toHaveTextContent('Cost in step 4')
    expect(screen.getByTestId('run-step-1')).toHaveTextContent('gpt-4o-2024-08-06')
    expect(screen.getByTestId('run-step-1')).not.toHaveTextContent('$0')
    // The final step holds the whole memo, folded, as the Output does.
    expect(screen.getByTestId('run-step-3-answer')).toHaveTextContent('Clause 6.1: no data processing agreement.')
    // The Output never scrolls inside itself: a long one shows its first part,
    // and "Show all" lets it grow with the page.
    const output = screen.getByTestId('run-output')
    expect(output.className).not.toMatch(/overflow-(auto|y-auto|scroll)/)
    expect(output.className).toMatch(/max-h-\[24rem\] overflow-hidden/)
    fireEvent.click(within(output.parentElement!).getByRole('button', { name: 'Show all' }))
    expect(output.className).not.toMatch(/max-h-/)
    expect(output.className).not.toMatch(/overflow-(hidden|auto|y-auto|scroll)/)
  })
})

describe('the judge step', () => {
  it('shows the answer the judge wrote', async () => {
    render(<JudgedAnswer step={{ type: 'judge', output: { strategy: 'panel', agreement: 1, answer: memo } }} index={3} />)
    expect(screen.getByText('Combined answer')).toBeInTheDocument()
    expect(screen.getByTestId('run-step-3-judged-answer')).toHaveTextContent('Clause 6.1')
  })

  it('shows nothing for a judge that wrote nothing (it fell back to the main answer)', () => {
    const { container } = render(<JudgedAnswer step={{ type: 'judge', output: { strategy: 'panel', fallback: 'main answer' } }} index={3} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('Try it with a file', () => {
  beforeEach(() => vi.clearAllMocks())
  const render = (mode: 'autonomous' | 'workflow') =>
    renderWithProviders(
      <OverviewTab agent={{ id: 'a-1', name: 'Contract review', mode, status: 'active', pipeline: { nodes: [], edges: [] } } as unknown as Agent}
        executions={[]} executionsError={null} versions={[]} entityVersions={[]} auditLog={[]} webhookUrl="" setWebhookUrl={vi.fn()} />,
    )

  it('uploads the picked file for this agent and sends its id with the message', async () => {
    vi.mocked(filesApi.upload).mockResolvedValue({ id: 'file-1', name: 'northgate.pdf', mimeType: 'application/pdf', size: 1000 } as any)
    vi.mocked(agentsApi.invoke).mockResolvedValue({ status: 'completed', output: 'Memo.' } as any)
    render('autonomous')
    const pdf = new File(['%PDF-1.4'], 'northgate.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByTestId('attachment-input'), { target: { files: [pdf] } })
    expect(filesApi.upload).toHaveBeenCalledWith(pdf, 'a-1')
    expect(await screen.findByText('northgate.pdf', {}, { timeout: 5000 })).toBeInTheDocument()

    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Review this draft' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run test' })).not.toBeDisabled(), { timeout: 5000 })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByText('Memo.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(agentsApi.invoke).toHaveBeenCalledWith('a-1', { message: 'Review this draft' }, undefined, { source: 'try_it' }, ['file-1'])
    expect(screen.getByTestId('try-it-question')).toHaveTextContent('[Attachment: northgate.pdf]')
    // Sent with that run: the next message starts with none.
    expect(screen.queryByText('northgate.pdf')).toBeNull()
  })

  it('has no paperclip for a workflow agent', () => {
    render('workflow')
    expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull()
  })
})

describe('the Run panel with a file', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sends the uploaded file with the JSON input of an autonomous run', async () => {
    vi.mocked(filesApi.upload).mockResolvedValue({ id: 'file-2', name: 'terms.pdf', mimeType: 'application/pdf', size: 10 } as any)
    vi.mocked(agentsApi.invoke).mockResolvedValue({ status: 'completed', output: 'Read it.' } as any)
    const agent = { id: 'a-2', name: 'Contract review', mode: 'autonomous', status: 'active', pipeline: { nodes: [], edges: [] } } as unknown as Agent
    renderWithProviders(<RunPanel agent={agent} onClose={vi.fn()} />)
    const pdf = new File(['%PDF-1.4'], 'terms.pdf', { type: 'application/pdf' })
    fireEvent.change(screen.getByTestId('attachment-input'), { target: { files: [pdf] } })
    expect(filesApi.upload).toHaveBeenCalledWith(pdf, 'a-2')
    expect(await screen.findByText('terms.pdf', {}, { timeout: 5000 })).toBeInTheDocument()
    const run = screen.getByRole('button', { name: 'Run agent' })
    await waitFor(() => expect(run).not.toBeDisabled(), { timeout: 5000 })
    fireEvent.click(run)
    await waitFor(() => expect(agentsApi.invoke).toHaveBeenCalled(), { timeout: 5000 })
    expect(vi.mocked(agentsApi.invoke).mock.calls[0][4]).toEqual(['file-2'])
  })

  it('has no file control for a workflow agent', () => {
    const agent = { id: 'a-3', name: 'Flow', mode: 'workflow', status: 'active', pipeline: { nodes: [], edges: [] } } as unknown as Agent
    renderWithProviders(<RunPanel agent={agent} onClose={vi.fn()} />)
    expect(screen.queryByTestId('run-panel-files')).toBeNull()
  })
})
