import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'

import { render } from '../../../test/setup'

/**
 * The request log could not say which MCP method or tool a request was:
 * every MCP row read "POST /org/gateway". It now shows the JSON-RPC method
 * and, for a tools/call, the tool.
 */
vi.mock('@/lib/api', () => ({
  api: { get: vi.fn() },
  apiGet: vi.fn(),
  analyticsApi: { getRequestLogs: vi.fn() },
}))
vi.mock('@/store/organization', () => ({
  useOrganizationStore: () => ({ currentOrganization: { id: 'org-1', name: 'Northwind AI' } }),
}))

import { analyticsApi } from '@/lib/api'
import { RequestLogTab } from '../request-log-tab'

const log = (id: string, extra: Record<string, unknown>) => ({
  id,
  method: 'POST',
  path: '/northwind-ai/package-checks',
  statusCode: 200,
  responseTime: 85,
  protocol: 'mcp',
  ipAddress: '203.0.113.9',
  timestamp: '2026-12-15T10:00:00Z',
  ...extra,
})

describe('the request log', () => {
  it('shows the MCP method and the tool of each request', async () => {
    ;(analyticsApi.getRequestLogs as any).mockResolvedValue({
      data: [
        log('1', { mcpMethod: 'tools/call', mcpTool: 'npm_get_package_latest' }),
        log('2', { mcpMethod: 'tools/list', mcpTool: null }),
        log('3', { protocol: 'utcp', mcpMethod: null, mcpTool: null }),
      ],
      page: 1,
      pages: 1,
      total: 3,
    })
    render(<RequestLogTab />)

    expect(await screen.findByRole('columnheader', { name: 'Call' })).toBeInTheDocument()
    const calls = screen.getAllByTestId('mcp-call')
    expect(calls[0]).toHaveTextContent('tools/callnpm_get_package_latest')
    expect(calls[1]).toHaveTextContent('tools/list')
    expect(calls[2]).toHaveTextContent('--')
    // The client address, as recorded.
    expect(screen.getAllByText('203.0.113.9')).toHaveLength(3)
  })
})
