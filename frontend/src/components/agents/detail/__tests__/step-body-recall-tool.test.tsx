/**
 * A recall_memory call the model made. Film run on staging (2026-12-22)
 * showed "[long] (score: 0.38) ..." lines and a store_memory call's tags
 * as a raw array, `tags ["pottery-shop","next-step"]`.
 */
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { StepBody, recalledByTool, toolCallOf } from '../step-body'

const recall = (output: unknown) => ({
  type: 'tool_call',
  input: { tool: 'recall_memory', parameters: { query: 'pottery shop next step' } },
  output,
})

describe('a recall_memory step', () => {
  it('reads like the run’s own memory lookup: the query and the memories as plain text', () => {
    const step = recall('1. [long] (score: 0.38) The pottery shop opens on Saturdays.\n2. [document] (score: 0.21) Next step: order clay.')
    renderWithProviders(<StepBody step={step as any} index={3} />)
    expect(screen.getByTestId('run-step-3-summary')).toHaveTextContent('Looked up in memory: pottery shop next step')
    const list = screen.getByTestId('run-step-3-memories')
    expect(list).toHaveTextContent('The pottery shop opens on Saturdays.')
    expect(list).toHaveTextContent('Next step: order clay.')
    expect(list.textContent).not.toMatch(/\[long\]|score|\[document\]/)
  })

  it('reads the plain list the tool answers with now, and a memory over two lines as one', () => {
    expect(recalledByTool(recall('- The shop opens on Saturdays.\n- Next step:\n  order clay.') as any)).toEqual([
      'The shop opens on Saturdays.',
      'Next step: order clay.',
    ])
  })

  it('shows an answer that is not a list as its sentence', () => {
    const step = recall('No other memories: the relevant ones are already in your context (Relevant Memories).')
    expect(recalledByTool(step as any)).toBeNull()
    renderWithProviders(<StepBody step={step as any} index={1} />)
    expect(screen.getByTestId('run-step-1-output')).toHaveTextContent('No other memories')
  })

  it('names a save’s tags as words, not a JSON array', () => {
    const call = toolCallOf({ type: 'tool_call', input: { tool: 'store_memory', parameters: { content: 'x', tags: ['pottery-shop', 'next-step'] } } } as any)
    expect(call?.params).toContainEqual(['tags', 'pottery-shop, next-step'])
  })
})
