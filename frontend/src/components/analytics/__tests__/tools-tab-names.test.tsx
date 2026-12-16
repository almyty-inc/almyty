import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, within } from '@testing-library/react'

import { render } from '../../../test/setup'

/**
 * Analytics -> Tools listed some tools by a bare 8-character id: names
 * were looked up in the first page of GET /tools only, so any tool past
 * that page, and every deleted one, showed as an id. The backend now joins
 * the name in; a tool that is gone reads "Deleted tool" and its id. On a
 * phone the table scrolls sideways, and the name column stays pinned.
 */
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn() },
  apiGet: vi.fn(),
  analyticsApi: {
    getToolUsage: vi.fn(),
    getScriptUsage: vi.fn().mockResolvedValue({ scripts: 0, failed: 0, withChanges: 0, cpuMs: 0, calls: 0 }),
  },
}))
vi.mock('@/store/organization', () => ({
  useOrganizationStore: () => ({ currentOrganization: { id: 'org-1', name: 'Northwind AI' } }),
}))
// The first page of GET /tools knows one tool only.
vi.mock('@/lib/list-queries', () => ({
  toolsQuery: () => ({
    queryKey: ['tools'],
    queryFn: async () => ({ items: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'From the tools list' }] }),
  }),
}))

import { analyticsApi } from '@/lib/api'
import { ToolsTab } from '../tools-tab'

const row = (toolId: string, toolName: string | null) => ({
  toolId,
  toolName,
  totalExecutions: 3,
  successCount: 3,
  successRate: 100,
  avgExecutionTime: 120,
  lastUsed: '2026-12-15T10:00:00Z',
})

describe('tool names on the Analytics Tools tab', () => {
  beforeEach(() => {
    ;(analyticsApi.getToolUsage as any).mockResolvedValue([
      row('aaaaaaaa-0000-4000-8000-000000000001', 'From the tools list'),
      row('a99ce37b-0000-4000-8000-000000000002', 'npm_get_package_latest'),
      row('deadbeef-0000-4000-8000-000000000003', null),
    ])
  })

  it('names a tool that is not on the first page of the tools list', async () => {
    render(<ToolsTab />)
    const link = await screen.findByRole('link', { name: 'npm_get_package_latest' })
    expect(link).toHaveAttribute('href', '/tools/a99ce37b-0000-4000-8000-000000000002')
    expect(screen.queryByText('a99ce37b')).not.toBeInTheDocument()
  })

  it('shows "Deleted tool" and the id for a tool that is gone, with no link', async () => {
    render(<ToolsTab />)
    const cell = (await screen.findByText(/Deleted tool/)).closest('td')!
    expect(cell).toHaveTextContent('Deleted tool deadbeef')
    expect(within(cell).queryByRole('link')).not.toBeInTheDocument()
  })

  it('keeps the name column pinned while the table scrolls sideways', async () => {
    render(<ToolsTab />)
    await screen.findByRole('link', { name: 'npm_get_package_latest' })
    expect(screen.getByTestId('tool-usage-table')).toHaveClass('overflow-x-auto')
    const header = screen.getByRole('columnheader', { name: 'Tool' })
    expect(header).toHaveClass('sticky', 'left-0', 'bg-muted')
    const nameCell = screen.getByRole('link', { name: 'npm_get_package_latest' }).closest('td')!
    // Sticky with an opaque background, so scrolled cells pass under it.
    expect(nameCell).toHaveClass('sticky', 'left-0', 'bg-card')
    // Long names wrap rather than being cut off.
    expect(screen.getByRole('link', { name: 'npm_get_package_latest' })).toHaveClass('break-words')
  })
})
