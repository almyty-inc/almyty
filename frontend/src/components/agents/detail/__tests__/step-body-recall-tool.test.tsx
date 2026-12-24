/**
 * A recall_memory call the model made. Film run on staging (2026-12-22)
 * showed "[long] (score: 0.38) ..." lines and a store_memory call's tags
 * as a raw array, `tags ["pottery-shop","next-step"]`.
 */
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { StepBody, memoryLookupResult, memoryStoreSummary, recalledByTool, toolCallOf } from '../step-body'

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

  it('says what the lookup found, not the sentence written for the model', () => {
    const step = recall('No other memories: the relevant ones are already in your context (Relevant Memories). There is no need to search memory again for them.')
    expect(recalledByTool(step as any)).toBeNull()
    renderWithProviders(<StepBody step={step as any} index={1} />)
    expect(screen.getByTestId('run-step-1-result')).toHaveTextContent('No new memories found (already in context)')
    expect(screen.queryByTestId('run-step-1-output')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Relevant Memories|in your context|no need to search/i)
  })

  it('counts the memories already in context from the tool’s structured answer, and hides its note (film 2026-12-23)', () => {
    const step = {
      type: 'tool_call',
      input: { tool: 'recall_memory', parameters: { query: 'Lisbon trip January 2027 details duration, flight, hotel, purpose' } },
      output: {
        memories: [],
        alreadyInContext: 4,
        note: 'No other memories: the relevant ones are already in your context (Relevant Memories). There is no need to search memory again for them.',
      },
    }
    renderWithProviders(<StepBody step={step as any} index={4} />)
    expect(screen.getByTestId('run-step-4-summary')).toHaveTextContent('Looked up in memory: Lisbon trip January 2027')
    expect(screen.getByTestId('run-step-4-result')).toHaveTextContent('No new memories found (4 already in context)')
    expect(screen.queryByTestId('run-step-4-output')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Relevant Memories|in your context|no need to search/i)
    expect(memoryLookupResult({ ...step, output: { memories: [], alreadyInContext: 0 } } as any)).toBe('No memories found')
  })

  it('counts the memories a lookup found, and says when it found none', () => {
    expect(memoryLookupResult(recall('- The shop opens on Saturdays.\n- Next step: order clay.') as any)).toBe('Found 2 memories')
    expect(memoryLookupResult(recall('No relevant memories found.') as any)).toBe('No memories found')
    expect(memoryLookupResult(recall('Something else entirely') as any)).toBeNull()
  })

  it('shows a store_memory save as what was saved, not the tool’s answer to the model', () => {
    const step = {
      type: 'tool_call',
      input: { tool: 'store_memory', parameters: { content: 'The class is on Saturday.', tags: ['pottery'] } },
      output: 'Saved. It is kept once this run finishes with its answer; there is no need to save it again.',
    }
    renderWithProviders(<StepBody step={step as any} index={2} />)
    expect(screen.getByTestId('run-step-2-summary')).toHaveTextContent('Saved 1 new memory, kept when the run finishes')
    expect(screen.getByTestId('run-step-2-saved')).toHaveTextContent('The class is on Saturday.')
    expect(document.body.textContent).not.toMatch(/no need to save it again/)
  })

  it('names a repeat or refused save in words', () => {
    const store = (output: unknown) => ({ type: 'tool_call', input: { tool: 'store_memory', parameters: { content: 'x' } }, output })
    expect(memoryStoreSummary(store('Already in memory: it is not saved again.') as any)).toBe('Already in memory: not saved again')
    expect(memoryStoreSummary(store('Not saved: the agent is told never to save that.') as any)).toBe('Not saved: the never-save rules cover it')
    expect(memoryStoreSummary(store({ result: 'Saved. It is kept once this run finishes.' }) as any)).toBe('Saved 1 new memory, kept when the run finishes')
    expect(memoryStoreSummary(store(null) as any)).toBeNull()
  })

  it('names a save’s tags as words, not a JSON array', () => {
    const call = toolCallOf({ type: 'tool_call', input: { tool: 'store_memory', parameters: { content: 'x', tags: ['pottery-shop', 'next-step'] } } } as any)
    expect(call?.params).toContainEqual(['tags', 'pottery-shop, next-step'])
  })
})
