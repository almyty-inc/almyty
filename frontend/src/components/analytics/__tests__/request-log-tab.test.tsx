import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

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
  gatewaysApi: { getAll: vi.fn() },
  toolsApi: { getAll: vi.fn() },
  agentsApi: { getAll: vi.fn() },
}))
vi.mock('@/store/organization', () => ({
  useOrganizationStore: () => ({ currentOrganization: { id: 'org-1', name: 'Northwind AI' } }),
}))
const role = vi.hoisted(() => ({ canManage: false }))
vi.mock('@/hooks/use-organization-role', () => ({ useOrganizationRole: () => ({ role: null, canManage: role.canManage, isOwner: false }) }))

import { analyticsApi, gatewaysApi } from '@/lib/api'
import { RequestLogTab } from '../request-log-tab'
import { maskIp } from '../format'

beforeEach(() => {
  vi.clearAllMocks()
  // Radix Select reads pointer capture, which jsdom lacks.
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false) as any
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = vi.fn() as any
  ;(gatewaysApi.getAll as any).mockResolvedValue({
    gateways: [
      { id: 'gw-1', name: 'Package Checks' },
      { id: 'gw-2', name: 'Order Desk' },
    ],
    total: 2,
  })
})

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
    // The client address, its host part hidden.
    expect(screen.getAllByText('203.0.x.x')).toHaveLength(3)
  })
})

/**
 * A gateway page's Events tab was empty for MCP, UTCP and Skills gateways:
 * it listed channel events only. It now shows the gateway's own requests,
 * through this same component with the gateway fixed.
 */
describe('the request log, for one gateway', () => {
  const page = (data: unknown[]) => ({ data, page: 1, pages: 1, total: data.length })

  it('asks for that gateway only and shows who called', async () => {
    ;(analyticsApi.getRequestLogs as any).mockResolvedValue(
      page([
        log('1', { mcpMethod: 'tools/call', mcpTool: 'npm_get_package_latest', client: 'claude-ai 0.1.0' }),
        log('2', { method: 'GET', statusCode: 405, mcpMethod: 'GET (no stream)', client: null }),
      ]),
    )
    render(<RequestLogTab gatewayId="gw-1" />)

    expect(await screen.findByText('npm_get_package_latest')).toBeInTheDocument()
    expect(analyticsApi.getRequestLogs).toHaveBeenCalledWith({ page: '1', limit: '25', gatewayId: 'gw-1' })
    const clients = screen.getAllByTestId('request-client')
    expect(clients[0]).toHaveTextContent('claude-ai 0.1.0')
    expect(clients[1]).toHaveTextContent('--')
    expect(screen.getByText('GET (no stream)')).toBeInTheDocument()
    // Path and protocol are the same on every row of one gateway.
    expect(screen.queryByRole('columnheader', { name: 'Path' })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Protocol' })).not.toBeInTheDocument()
    // The gateway is fixed: no gateway picker, and no gateway list fetched.
    expect(screen.queryByRole('combobox', { name: 'Gateway' })).not.toBeInTheDocument()
    expect(gatewaysApi.getAll).not.toHaveBeenCalled()
  })

  it('says no requests reached this gateway yet when there are none', async () => {
    ;(analyticsApi.getRequestLogs as any).mockResolvedValue(page([]))
    render(<RequestLogTab gatewayId="gw-1" />)

    expect(await screen.findByText('No requests to this gateway yet')).toBeInTheDocument()
  })
})

describe('the request log gateway filter', () => {
  it('filters the whole log by the gateway picked', async () => {
    const user = userEvent.setup()
    ;(analyticsApi.getRequestLogs as any).mockResolvedValue({ data: [log('1', {})], page: 1, pages: 1, total: 1 })
    render(<RequestLogTab />)

    await screen.findByRole('columnheader', { name: 'Path' })
    expect(analyticsApi.getRequestLogs).toHaveBeenLastCalledWith({ page: '1', limit: '25' })

    await user.click(screen.getByRole('combobox', { name: 'Gateway' }))
    await user.click(await screen.findByRole('option', { name: 'Order Desk' }))

    await waitFor(() =>
      expect(analyticsApi.getRequestLogs).toHaveBeenLastCalledWith({ page: '1', limit: '25', gatewayId: 'gw-2' }),
    )

    await user.click(screen.getByRole('combobox', { name: 'Gateway' }))
    await user.click(await screen.findByRole('option', { name: 'All gateways' }))
    await waitFor(() => expect(analyticsApi.getRequestLogs).toHaveBeenLastCalledWith({ page: '1', limit: '25' }))
  })
})

describe('the caller address', () => {
  it('is masked to its network part; a member never sees the whole of it', async () => {
    role.canManage = false
    ;(analyticsApi.getRequestLogs as any).mockResolvedValue({ data: [log('1', { ipAddress: '95.91.12.34' })], page: 1, pages: 1, total: 1 })
    render(<RequestLogTab gatewayId="gw-1" />)
    const cell = await screen.findByTestId('request-ip')
    expect(cell).toHaveTextContent('95.91.x.x')
    expect(cell).not.toHaveAttribute('title')
    expect(screen.queryByText('95.91.12.34')).not.toBeInTheDocument()
  })

  it('shows an admin the whole address on hover', async () => {
    role.canManage = true
    ;(analyticsApi.getRequestLogs as any).mockResolvedValue({ data: [log('1', { ipAddress: '95.91.12.34' })], page: 1, pages: 1, total: 1 })
    render(<RequestLogTab gatewayId="gw-1" />)
    const cell = await screen.findByTestId('request-ip')
    expect(cell).toHaveTextContent('95.91.x.x')
    expect(cell).toHaveAttribute('title', '95.91.12.34')
  })
})

describe('maskIp', () => {
  it('hides the host part of IPv4, IPv4-mapped and IPv6 addresses', () => {
    expect(maskIp('95.91.12.34')).toBe('95.91.x.x')
    expect(maskIp('::ffff:95.91.12.34')).toBe('95.91.x.x')
    expect(maskIp('2a02:8108:1:2:3:4:5:6')).toBe('2a02:8108:…')
    expect(maskIp('')).toBe('')
    expect(maskIp(null)).toBe('')
  })
})
