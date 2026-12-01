import { describe, it, expect, vi } from 'vitest'
import { screen, within } from '@testing-library/react'
import { renderWithProviders } from '@/test/setup'
import { CapabilitiesSection } from '../capabilities-section'
vi.mock('@/store/organization', () => ({ useOrganizationStore: (select: any) => select({ currentOrganization: { id: 'o1' } }) }))
vi.mock('@/lib/api', () => ({
  apisApi: { getAll: vi.fn().mockResolvedValue([]) },
  runnersApi: { getAll: vi.fn().mockResolvedValue([]) },
  environmentsApi: { list: vi.fn().mockResolvedValue({ success: true, enabled: true, data: [] }) },
}))

// The agent stops using a tool once it is turned off or deleted; its page
// keeps listing it, marked inactive, so nothing disappears unnoticed.
describe('an attached tool that is turned off or deleted', () => {
  const tools = [
    { id: 't-on', name: 'ledger_open', description: 'Opens the ledger', status: 'active' },
    { id: 't-off', name: 'ledger_close', description: 'Closes the ledger', status: 'inactive' },
  ]
  const render = (toolIds: string[], list: any[] = tools) =>
    renderWithProviders(<CapabilitiesSection toolIds={toolIds} onToolIdsChange={vi.fn()} tools={list} agentConfig={{}} onAgentConfigChange={vi.fn()} availableAgents={[]} />)

  it('marks a turned-off and a deleted tool inactive, and leaves an active one alone', () => {
    render(['t-on', 't-off', 't-gone'])
    const chosen = screen.getByTestId('capability-tools-chosen')
    const chip = (text: string) => within(chosen).getByText(text, { exact: false }).closest('div')!
    expect(within(chip('Opens the ledger')).queryByText('Inactive')).toBeNull()
    const off = within(chip('Closes the ledger')).getByText('Inactive')
    expect(off).toHaveAttribute('title', expect.stringMatching(/does not use it/))
    expect(within(chip('t-gone')).getByText('Inactive')).toHaveAttribute('title', expect.stringMatching(/^Deleted/))
    // Still listed, still removable.
    expect(within(chosen).getByRole('button', { name: 'Remove Closes the ledger' })).toBeInTheDocument()
  })

  it('does not call a tool deleted before the tool list has loaded', () => {
    render(['t-gone'], [])
    expect(within(screen.getByTestId('capability-tools-chosen')).queryByText('Inactive')).toBeNull()
  })
})
