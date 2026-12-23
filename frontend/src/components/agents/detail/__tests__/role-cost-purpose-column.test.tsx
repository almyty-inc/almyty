import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RoleCostTable } from '../run-roles'

const runWith = (roleCosts: Record<string, any>): any => ({ totalCost: 0.1, costs: { USD: 0.1 }, steps: [], metadata: { roleCosts } })

describe('"Cost by role" Purpose column', () => {
  it('is left out when no row has a purpose of its own to show', () => {
    renderWithProviders(
      <RoleCostTable run={runWith({ main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.1, costs: { USD: 0.1 }, tokens: 10, calls: 1 } })} />,
    )
    expect(screen.queryByRole('columnheader', { name: 'Purpose' })).toBeNull()
    expect(screen.getAllByRole('columnheader')).toHaveLength(4)
  })

  it('is shown when a row has one', () => {
    renderWithProviders(
      <RoleCostTable
        run={runWith({
          main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.05, costs: { USD: 0.05 }, tokens: 10, calls: 1 },
          'machine:Claude Code': { name: 'Machine: Claude Code', purpose: 'machine', kind: 'model', cost: 0.05, costs: { USD: 0.05 }, tokens: 10, calls: 1 },
        })}
      />,
    )
    expect(screen.getByRole('columnheader', { name: 'Purpose' })).toBeInTheDocument()
    expect(screen.getByTestId('role-cost-machine:Claude Code')).toHaveTextContent('Hosted machine')
  })
})
