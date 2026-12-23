/**
 * "Cost by role" named the model of every row but "Context summaries"
 * (purpose summariser): compaction's calls have no step of their own, so
 * no step said which model wrote the summary. The run's line carries it now.
 */
import { describe, it, expect } from 'vitest'
import { screen, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RoleCostTable } from '../run-roles'

describe('"Cost by role": Context summaries', () => {
  it('shows the model the compaction used', () => {
    const run: any = {
      totalCost: 0.03,
      costs: { USD: 0.03 },
      steps: [{ type: 'llm_call', role: { key: 'main', name: 'Main', purpose: 'main', kind: 'model' }, output: { model: 'kimi-k3.1-pro' } }],
      metadata: {
        roleCosts: {
          main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.02, costs: { USD: 0.02 }, tokens: 900, calls: 1 },
          context_summary: { name: 'Context summaries', purpose: 'summariser', kind: 'model', cost: 0.01, costs: { USD: 0.01 }, tokens: 400, calls: 1, model: 'gpt-oss:20b' },
        },
      },
    }
    renderWithProviders(<RoleCostTable run={run} />)
    expect(within(screen.getByTestId('role-cost-context_summary')).getByTestId('role-cost-model')).toHaveTextContent('gpt-oss:20b')
    expect(within(screen.getByTestId('role-cost-main')).getByTestId('role-cost-model')).toHaveTextContent('kimi-k3.1-pro')
  })
})
