import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { StepBody, modelCallReply } from '../step-body'
import { presentationForRun } from '@/lib/run-status'

/**
 * Editor tools (the ACP server): a call the run's caller made in the
 * user's editor reads as one, and a run waiting on the editor says so.
 */
describe('a tool call that ran in the editor', () => {
  it('is marked "Ran in your editor"', () => {
    const step = {
      type: 'tool_call',
      input: { tool: 'editor_read_file', parameters: { path: 'src/app.ts' }, ranIn: 'editor' },
      output: 'export const x = 1;',
      timestamp: '2026-12-22T10:00:00.000Z',
    }
    renderWithProviders(<StepBody step={step as any} index={3} />)
    expect(screen.getByTestId('run-step-3-ran-in-editor')).toHaveTextContent('Ran in your editor')
  })

  it('a server-side call is not', () => {
    const step = { type: 'tool_call', input: { tool: 'get_orders', parameters: {} }, output: [], timestamp: '2026-12-22T10:00:00.000Z' }
    renderWithProviders(<StepBody step={step as any} index={1} />)
    expect(screen.queryByTestId('run-step-1-ran-in-editor')).not.toBeInTheDocument()
  })

  it('a run waiting on the editor says so, on the run and on its step', () => {
    expect(presentationForRun('waiting_client_tool')).toMatchObject({ label: 'Waiting for your editor', terminal: false })
    const step = {
      type: 'llm_call',
      output: { status: 'waiting_client_tool', clientToolCalls: [{ tool: 'editor_run_command', toolCallId: 't1' }] },
      timestamp: '2026-12-22T10:00:00.000Z',
    }
    expect(modelCallReply(step as any)).toBe('Waiting for your editor to run editor_run_command')
  })
})
