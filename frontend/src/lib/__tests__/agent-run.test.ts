import { readFileSync } from 'fs'
import { join } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({ agentsApi: { invoke: vi.fn(), getRun: vi.fn(), sendRunInput: vi.fn() } }))

import { agentsApi } from '@/lib/api'
import { answerAndSettle, invokeAndSettle, MAX_FAILED_POLLS, pendingQuestion, runOutcome, SETTLE_TIMEOUT_MS, SLOW_INTERVAL_MS } from '../agent-run'

const invoke = vi.mocked(agentsApi.invoke)
const getRun = vi.mocked(agentsApi.getRun)
const sendRunInput = vi.mocked(agentsApi.sendRunInput)
const noWait = () => Promise.resolve()

describe('invokeAndSettle', () => {
  beforeEach(() => {
    invoke.mockReset()
    getRun.mockReset()
    sendRunInput.mockReset()
  })
  // Staging 2026-12-22: the Runs tab said "No runs yet" and the header "Total runs 0" until the run had finished.
  it('says the run started before waiting for it, so what lists it is read again at once', async () => {
    invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
    const order: string[] = []
    getRun.mockImplementation(async () => {
      order.push('poll')
      return { id: 'run-1', mode: 'autonomous', status: 'completed', output: 'ok' }
    })
    await invokeAndSettle('agent-1', {}, { wait: noWait, onStarted: (run: any) => order.push(`started ${run.id}`) })
    expect(order).toEqual(['started run-1', 'poll'])
  })

  it('both places that start a run refetch the runs and the agent when it starts', () => {
    for (const file of ['../../components/agents/detail/run-panel.tsx', '../../components/agents/detail/overview-tab.tsx']) {
      const src = readFileSync(join(__dirname, file), 'utf8')
      expect(src).toMatch(/invokeAndSettle\(agent\.id, input, \{\s*\/\/[^\n]*\n\s*source: '\w+',\s*\/\/[^\n]*\n\s*onStarted: \(\) => \{\s*queryClient\.invalidateQueries\(\{ queryKey: \['agent-runs', agent\.id\] \}\)\s*queryClient\.invalidateQueries\(\{ queryKey: \['agent', agent\.id\] \}\)/)
    }
  })


  it('says where the run is started from: Try it, and the header\'s Run button', async () => {
    expect(readFileSync(join(__dirname, '../../components/agents/detail/overview-tab.tsx'), 'utf8')).toMatch(/invokeAndSettle\(agent\.id, input, \{[^}]*source: 'try_it'/)
    expect(readFileSync(join(__dirname, '../../components/agents/detail/run-panel.tsx'), 'utf8')).toMatch(/invokeAndSettle\(agent\.id, input, \{[^}]*source: 'manual'/)
    invoke.mockResolvedValue({ status: 'completed', output: 'ok' })
    await invokeAndSettle('agent-1', { message: 'hi' }, { source: 'try_it', wait: noWait })
    expect(invoke).toHaveBeenCalledWith('agent-1', { message: 'hi' }, undefined, { source: 'try_it' })
    invoke.mockClear()
    await invokeAndSettle('agent-1', { message: 'hi' }, { wait: noWait })
    expect(invoke).toHaveBeenCalledWith('agent-1', { message: 'hi' }, undefined, undefined)
  })

  it('waits for an autonomous run, which invoke answers while it is still running', async () => {
    invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
    getRun
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'completed', output: 'It is sunny in Lisbon.' })

    const run = await invokeAndSettle('agent-1', { message: 'weather?' }, { wait: noWait })

    expect(getRun).toHaveBeenCalledWith('agent-1', 'run-1')
    expect(run.status).toBe('completed')
    expect(runOutcome(run)).toEqual({ output: 'It is sunny in Lisbon.' })
  })

  it('keeps waiting for a run that takes longer than five minutes, polling less often after the first minute', async () => {
    // Real coding assistants on a runner: the answer came after six minutes.
    vi.useFakeTimers()
    try {
      invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
      let polls = 0
      getRun.mockImplementation(async () => {
        polls += 1
        return Date.now() - start >= 6 * 60_000
          ? { id: 'run-1', mode: 'autonomous', status: 'completed', output: 'Changed files: src/iban.js' }
          : { id: 'run-1', mode: 'autonomous', status: 'running', output: null }
      })
      const waits: number[] = []
      const start = Date.now()
      const advance = async (ms: number) => { waits.push(ms); vi.setSystemTime(Date.now() + ms) }

      const run = await invokeAndSettle('agent-1', {}, { wait: advance })

      expect(run.status).toBe('completed')
      expect(runOutcome(run)).toEqual({ output: 'Changed files: src/iban.js' })
      expect(waits.slice(0, 60).every((ms) => ms === 1000)).toBe(true)
      expect(waits.slice(60).every((ms) => ms === SLOW_INTERVAL_MS)).toBe(true)
      // 60 one-second polls, then five minutes at the slow pace: not a request a second.
      expect(polls).toBeLessThan(60 + (5 * 60_000) / SLOW_INTERVAL_MS + 2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits up to the operator ceiling on a run, an hour, by default', () => {
    expect(SETTLE_TIMEOUT_MS).toBe(60 * 60 * 1000)
  })

  it('rides out a failed poll of a long run, and gives up after several in a row', async () => {
    invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
    getRun
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'running' })
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'completed', output: 'done' })
    expect((await invokeAndSettle('agent-1', {}, { wait: noWait })).output).toBe('done')

    getRun.mockReset()
    getRun.mockRejectedValue(new Error('Request failed with status code 404'))
    await expect(invokeAndSettle('agent-1', {}, { wait: noWait })).rejects.toThrow(/404/)
    expect(getRun).toHaveBeenCalledTimes(MAX_FAILED_POLLS)
  })

  it('returns a workflow execution as invoke answered it', async () => {
    invoke.mockResolvedValue({ id: 'exec-1', status: 'completed', output: { answer: 42 } })
    const run = await invokeAndSettle('agent-1', {}, { wait: noWait })
    expect(getRun).not.toHaveBeenCalled()
    expect(run.output).toEqual({ answer: 42 })
  })

  it('stops at a run that waits for someone, and says so', async () => {
    invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running' })
    getRun.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'waiting_approval' })
    const run = await invokeAndSettle('agent-1', {}, { wait: noWait })
    expect(runOutcome(run).error).toBe('Waiting for your approval. Open Approvals to decide; the run carries on once you do.')
  })

  it('waits through the short sleeps of a run whose hosted machine is starting', async () => {
    // Staging, 2026-11-24: Try it said "The run did not finish." two seconds
    // in, while the run slept 3 s at a time for its machine and then answered.
    const soon = () => new Date(Date.now() + 3000).toISOString()
    invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
    getRun
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'sleeping', nextWakeAt: soon(), output: null })
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'running', output: null })
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'sleeping', nextWakeAt: soon(), output: null })
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'completed', output: 'hosted-check written' })

    const run = await invokeAndSettle('agent-1', {}, { wait: noWait })

    expect(getRun).toHaveBeenCalledTimes(4)
    expect(runOutcome(run)).toEqual({ output: 'hosted-check written' })
  })

  it('stops at a run that sleeps for long, and says it carries on by itself', async () => {
    invoke.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running' })
    getRun.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'sleeping', nextWakeAt: new Date(Date.now() + 3_600_000).toISOString() })

    const run = await invokeAndSettle('agent-1', {}, { wait: noWait })

    expect(getRun).toHaveBeenCalledTimes(1)
    expect(runOutcome(run).error).toBe('The run is sleeping and carries on by itself. Its answer will be on the Runs tab.')
  })

  it('a workflow run waiting for approval says how many changes, in plain words', () => {
    const outcome = runOutcome({ status: 'waiting_approval', error: 'Waiting for your approval: 3 changes.' })
    expect(outcome.error).toBe('Waiting for your approval: 3 changes. Open Approvals to decide; the run carries on once you do.')
    expect(outcome.error).not.toMatch(/run_code|approvalId/)
  })

  it('a run waiting for input hands back the question the model asked, not an error', () => {
    const run = {
      status: 'waiting_input',
      steps: [
        { type: 'llm_call', output: { content: 'Thinking.' } },
        { type: 'llm_call', output: { status: 'waiting_input', question: 'Which shop is this for?' } },
      ],
    }
    expect(runOutcome(run)).toEqual({ question: 'Which shop is this for?' })
    expect(pendingQuestion(run)).toBe('Which shop is this for?')
  })

  it('a run waiting for input with no recorded question still asks, in plain words', () => {
    expect(runOutcome({ status: 'waiting_input' })).toEqual({ question: 'The agent is waiting for your answer.' })
    expect(pendingQuestion({ status: 'completed', steps: [{ output: { status: 'waiting_input', question: 'old' } }] })).toBeNull()
  })

  it('answers a waiting run through the run input endpoint and waits for it to settle again', async () => {
    sendRunInput.mockResolvedValue({ id: 'run-1', mode: 'autonomous', status: 'running' })
    getRun
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'running' })
      .mockResolvedValueOnce({ id: 'run-1', mode: 'autonomous', status: 'completed', output: 'Booked for Tuesday.' })

    const run = await answerAndSettle('agent-1', 'run-1', 'Tuesday works', { wait: noWait })

    expect(sendRunInput).toHaveBeenCalledWith('agent-1', 'run-1', 'Tuesday works')
    expect(getRun).toHaveBeenCalledWith('agent-1', 'run-1')
    expect(runOutcome(run)).toEqual({ output: 'Booked for Tuesday.' })
  })

  it('gives a failed run its reason, not its JSON', () => {
    expect(runOutcome({ status: 'failed', error: 'Model not found' })).toEqual({ error: 'Model not found' })
  })

  it('is what the Try it box and the Run panel run an agent with', () => {
    for (const file of ['overview-tab.tsx', 'run-panel.tsx']) {
      const source = readFileSync(join(__dirname, '../../components/agents/detail', file), 'utf8')
      expect(source, file).toContain('invokeAndSettle(agent.id')
      expect(source, file).not.toMatch(/agentsApi\.invoke\(/)
    }
  })
})
