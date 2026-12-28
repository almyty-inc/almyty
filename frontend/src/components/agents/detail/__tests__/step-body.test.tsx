/**
 * A run's steps in plain words. Staging run 0e7e01c7 (agent a97d4e0a)
 * showed "memory_recall", "In: scope: agent · account: almyty-native",
 * "Out: {"found":2,"memories":[...", "Out: {"status":"completed","content":
 * ...", "Out: {"saved":0}" and "Main Main" on a marketing film.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab } from '../runs-tab'
import {
  memoryRecallSummary,
  memorySaveLeftOut,
  memorySaveSummary,
  modelCallContext,
  modelCallReply,
  outputText,
  toolCallOf,
} from '../step-body'
import type { AgentExecution, AgentRun } from '@/types'

vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))
vi.mock('../route-trace-timeline', () => ({ RouteTraceTimeline: () => null }))
vi.mock('@/hooks/use-live-run', () => ({ useLiveRun: (_a: string, run: AgentRun) => ({ run, connection: 'idle' }) }))

const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model' }
const REPLY =
  "I'll create a vegetarian dinner plan for you for the rest of this week (Wednesday through Sunday). Since you're training for a half marathon in April 2027, I'll focus on nutritious, protein-rich meals th"

const run = {
  id: '0e7e01c7-0000-4000-8000-000000000000', agentId: 'a97d4e0a', status: 'completed',
  input: { message: 'Plan my dinners for the rest of this week.' }, output: 'Dinner plan',
  totalCost: 0.0037, totalTokens: 2337, executionTime: 4000, currentStep: 1, maxSteps: 10, toolCallCount: 0,
  createdAt: '2026-12-16T17:45:00Z', updatedAt: '2026-12-16T17:45:04Z',
  steps: [
    {
      type: 'memory_recall', timestamp: 't0', duration: 300,
      input: { scope: 'agent', account: 'almyty-native' },
      output: {
        found: 2,
        memories: [
          { id: '01a27fbd', kind: 'long', text: 'User is vegetarian', savedAt: '2026-12-16T16:44:41.692Z', savedByRun: 'd29a8c1c-1111-4000-8000-000000000000' },
          { id: '02b38fce', kind: 'long', text: 'User is training for a half marathon in April 2027', savedAt: '2026-12-16T16:44:41.692Z', savedByRun: 'd29a8c1c-1111-4000-8000-000000000000' },
        ],
      },
    },
    {
      type: 'llm_call', timestamp: 't1', duration: 4000, cost: 0.003, role: MAIN,
      tokens: { input: 1352, output: 317 },
      // A companion agent: no tools of its own (the built-ins it is given are not counted).
      input: { messageCount: 2, toolCount: 0 },
      output: { status: 'completed', content: REPLY, model: 'claude-haiku-4-5-20251001' },
    },
    {
      type: 'tool_call', timestamp: 't2', duration: 120,
      input: { tool: 'open_meteo_forecast', toolId: '801a7c5b-c506-4afc-b064-d7d56931a544', parameters: { latitude: 52.52, forecast_days: 3 } },
      output: { daily: { temperature_2m_max: [4.1, 5.2, 3.9] } },
    },
    {
      type: 'memory_save', timestamp: 't3', duration: 900, cost: 0.0007, role: MAIN,
      input: { save: 'facts', scope: 'agent', account: 'almyty-native' },
      output: { saved: 0, duplicates: 2 },
    },
  ],
} as unknown as AgentRun

function open(r: AgentRun = run) {
  renderWithProviders(<RunsTab agentId="a97d4e0a" runs={[r]} openRunId={r.id} />)
}

describe('the run view says what each step did, in words', () => {
  it('a memory lookup: what it found, whose memory, each memory and the run that saved it', () => {
    open()
    const step = screen.getByTestId('run-step-0')
    expect(step).toHaveTextContent('Recalled from memory')
    expect(screen.getByTestId('run-step-0-summary')).toHaveTextContent("Found 2 memories (this agent's own)")
    const list = screen.getByTestId('run-step-0-memories')
    expect(list).toHaveTextContent('User is vegetarian')
    expect(list).toHaveTextContent('saved by run d29a8c1c · Dec 16')
    // The run that saved it opens on this agent's page.
    expect(within(list).getAllByRole('link', { name: 'd29a8c1c' })[0]).toHaveAttribute('href', '/agents/a97d4e0a/runs/d29a8c1c-1111-4000-8000-000000000000')
    for (const internal of ['memory_recall', 'almyty-native', '[long]', '{"found"']) expect(step).not.toHaveTextContent(internal)
  })

  it('a model call: model and tokens, what it was given, and its reply as prose', () => {
    open()
    const step = screen.getByTestId('run-step-1')
    expect(step).toHaveTextContent('Model call')
    expect(step).toHaveTextContent('claude-haiku-4-5-20251001')
    expect(step).toHaveTextContent('1,352 in / 317 out')
    // No tools of its own: the count is left out, not "0 tools" or the built-ins' "5 tools".
    expect(screen.getByTestId('run-step-1-context')).toHaveTextContent(/^2 messages$/)
    // The run's final answer, whole and folded like any other answer kept on a
    // step (a step recorded with 200 characters says so: panel-answers-and-attachments).
    expect(screen.getByTestId('run-step-1-answer')).toHaveTextContent(/^I'll create a vegetarian dinner plan/)
    expect(screen.getByTestId('run-step-1-answer')).toHaveTextContent(/protein-rich meals th$/)
    for (const internal of ['messageCount', 'toolCount', '{"status"']) expect(step).not.toHaveTextContent(internal)
  })

  it('shows the role once when its purpose says the same ("Main", not "Main Main")', () => {
    open()
    const role = within(screen.getByTestId('run-step-1')).getByTestId('step-role')
    expect(role.textContent?.match(/Main/g)).toHaveLength(1)
  })

  it('a tool call: the tool, its inputs as label and value, and its answer', () => {
    open()
    expect(screen.getByTestId('run-step-2')).toHaveTextContent('Tool call')
    expect(screen.getByTestId('run-step-2-tool')).toHaveTextContent('open_meteo_forecast')
    expect(screen.getByTestId('run-step-2-params')).toHaveTextContent(/latitude\s*52\.52\s*forecast days\s*3/)
    // Data, pretty-printed and folded.
    expect(screen.getByTestId('run-step-2-output').textContent).toContain('"temperature_2m_max": [')
    expect(screen.getByTestId('run-step-2')).not.toHaveTextContent('801a7c5b')
  })

  it('a memory save: what it saved, and how many it already knew', () => {
    open()
    const step = screen.getByTestId('run-step-3')
    expect(step).toHaveTextContent('Saved to memory')
    expect(screen.getByTestId('run-step-3-summary')).toHaveTextContent('Nothing new to save (2 already known)')
    for (const internal of ['memory_save', '{"saved"', 'Main Main']) expect(step).not.toHaveTextContent(internal)
  })

  it('keeps the raw data behind a toggle, closed until asked', () => {
    open()
    expect(screen.queryByTestId('run-step-0-raw')).toBeNull()
    fireEvent.click(screen.getByTestId('run-step-0-raw-toggle'))
    const raw = screen.getByTestId('run-step-0-raw')
    expect(raw.textContent).toContain('"found": 2')
    expect(raw.textContent).toContain('"account": "almyty-native"')
  })

  it('folds a long reply until "Show all"', () => {
    const long = { ...run, steps: [{ type: 'llm_call', timestamp: 't', input: {}, output: { content: 'word '.repeat(80) } }] } as unknown as AgentRun
    open(long)
    const button = within(screen.getByTestId('run-step-0-reply')).getByRole('button', { name: 'Show all' })
    fireEvent.click(button)
    expect(button).toHaveTextContent('Show less')
  })

  it('a workflow run step shows its output as text, not JSON', () => {
    const exec = {
      id: 'e-1', agentId: 'a-1', status: 'completed', input: { message: 'hi' }, createdAt: '2026-12-16T10:00:00Z',
      totalCost: 0, totalTokens: 0, executionTime: 10,
      nodeResults: { llm_1: { nodeType: 'llm_call', output: { content: 'Hello there' } } },
    } as unknown as AgentExecution
    renderWithProviders(<RunsTab agentId="a-1" runs={[]} executions={[exec]} openRunId="e-1" />)
    expect(screen.getByTestId('execution-step-0-output')).toHaveTextContent(/^Hello there$/)
    expect(screen.getByTestId('execution-step-0')).not.toHaveTextContent('{"content"')
  })
})

describe('step sentences', () => {
  const recall = (output: any, scope = 'agent') => ({ type: 'memory_recall', input: { scope }, output })
  const save = (output: any, mode = 'facts') => ({ type: 'memory_save', input: { save: mode }, output })

  it('words a memory lookup', () => {
    expect(memoryRecallSummary(recall({ found: 1, memories: [{ id: 'm' }] }))).toBe("Found 1 memory (this agent's own)")
    expect(memoryRecallSummary(recall({ found: 0 }, 'user'))).toBe("No memories found (this person's)")
    expect(memoryRecallSummary(recall({ found: 0 }, 'workspace'))).toBe('No memories found (shared across the workspace)')
    expect(memoryRecallSummary(recall({ found: 0, skipped: 'nothing to search with' }))).toBe('Nothing to look up in memory')
  })

  it('words a memory save', () => {
    expect(memorySaveSummary(save({ saved: 2 }))).toBe('Saved 2 new facts')
    expect(memorySaveSummary(save({ saved: 1, duplicates: 3 }))).toBe('Saved 1 new fact (3 already known)')
    expect(memorySaveSummary(save({ saved: 0 }))).toBe('Nothing new to save')
    expect(memorySaveSummary(save({ saved: 0, duplicates: 2 }))).toBe('Nothing new to save (2 already known)')
    expect(memorySaveSummary(save({ saved: 2 }, 'store_memory'))).toBe('Saved 2 new memories')
    expect(memorySaveSummary(save({ saved: 1 }, 'conversation'))).toBe('Saved the conversation')
    expect(memorySaveSummary(save({ saved: 0, skipped: 'the answer did not pass verification' }))).toBe('Nothing saved: the answer did not pass verification')
    expect(memorySaveLeftOut(save({ saved: 0, dropped: 'never-save rules' }))).toBe('Some of it was left out by the never-save rules')
    expect(memorySaveLeftOut(save({ saved: 0 }))).toBeNull()
  })

  it('lists the facts a save wrote', () => {
    const r = { ...run, steps: [{ type: 'memory_save', timestamp: 't', input: { save: 'facts', scope: 'agent' }, output: { saved: 2, texts: ['User is vegetarian', 'User runs on Sundays'] } }] } as unknown as AgentRun
    open(r)
    expect(screen.getByTestId('run-step-0-summary')).toHaveTextContent('Saved 2 new facts')
    expect(screen.getByTestId('run-step-0-saved')).toHaveTextContent('User is vegetarianUser runs on Sundays')
  })

  it('words a model call', () => {
    const call = (input: any, output: any) => ({ type: 'llm_call', input, output })
    expect(modelCallContext(call({ messageCount: 1, toolCount: 1 }, {}))).toBe('1 message · 1 tool available')
    expect(modelCallContext(call({ messageCount: 3, toolCount: 0 }, {}))).toBe('3 messages')
    expect(modelCallContext(call({}, {}))).toBeNull()
    expect(modelCallReply(call({}, { content: '## Plan\n**Monday**: pasta' }))).toBe('Plan\nMonday: pasta')
    expect(modelCallReply(call({}, { toolCalls: [{ name: 'search' }, { name: 'fetch' }] }))).toBe('Called search, fetch')
    expect(modelCallReply(call({}, { status: 'waiting_input', question: 'Which city?' }))).toBe('Asked: Which city?')
    expect(modelCallReply(call({}, { status: 'waiting_approval', heldToolCalls: [{ tool: 'send_email' }] }))).toBe('Waiting for approval of send_email')
    expect(modelCallReply(call({}, { model: 'x' }))).toBeNull()
    // A hosted workspace another run is using is not "starting".
    expect(modelCallReply(call({}, { status: 'sleeping', reason: 'Waiting for the workspace (another run is using it)', waitingFor: 'workspace' }))).toBe(
      'Waiting for the workspace (another run is using it)',
    )
    expect(modelCallReply(call({}, { status: 'sleeping', reason: 'the hosted workspace is starting', waitingFor: 'machine' }))).toBe('Waiting: the hosted workspace is starting')
    expect(modelCallReply(call({}, { status: 'waiting_for_workspace' }))).toBe('Waiting for the workspace (another run is using it)')
  })

  it('reads a tool call and an output', () => {
    expect(toolCallOf({ type: 'tool_call', input: { tool: 't', parameters: { startDate: '2026-12-16', empty: '' } }, output: null })).toEqual({ tool: 't', params: [['start date', '2026-12-16']] })
    expect(toolCallOf({ type: 'tool_call', input: {}, output: null })).toBeNull()
    expect(outputText('sunny')).toBe('sunny')
    expect(outputText({ result: 'done' })).toBe('done')
    expect(outputText({ rows: [1] })).toBeNull()
  })
})
