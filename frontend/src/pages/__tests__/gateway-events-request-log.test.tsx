import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'

import { GatewayDetailPage } from '../gateway-detail'
import { analyticsApi, gatewaysApi, toolsApi } from '@/lib/api'
import { channelLinkApi } from '@/lib/agent-channels'

/**
 * The Events tab of an MCP, UTCP or Skills gateway listed channel events
 * only, which such a gateway never has: it was always empty. It now shows
 * the gateway's own request log; a channel's gateway keeps its channel
 * events.
 */
vi.mock('react-router-dom', async () => vi.importActual('react-router-dom'))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    getApiBaseUrl: () => 'https://api.example.com',
    gatewaysApi: {
      getAll: vi.fn(),
      getById: vi.fn(),
      getTools: vi.fn(),
      getAuthConfigs: vi.fn(),
      listApiKeys: vi.fn(),
      listEvents: vi.fn(),
      getEvents: vi.fn(),
      getCustomDomain: vi.fn(),
      getVisitorOAuth: vi.fn(),
      update: vi.fn(),
    },
    analyticsApi: { getRequestLogs: vi.fn() },
    toolsApi: { getAll: vi.fn() },
    organizationsApi: { getTeams: vi.fn().mockResolvedValue([]) },
  }
})

vi.mock('@/lib/agent-channels', async () => {
  const actual = await vi.importActual<typeof import('@/lib/agent-channels')>('@/lib/agent-channels')
  return { ...actual, channelLinkApi: { channelForGateway: vi.fn() } }
})

vi.mock('@/store/organization', () => {
  const ORG = { id: 'org-1', name: 'Acme Inc', slug: 'acme' }
  const useOrganizationStore: any = () => ({ currentOrganization: ORG })
  useOrganizationStore.getState = () => ({ currentOrganization: ORG })
  return { useOrganizationStore }
})
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }) }))
vi.mock('@/components/ui/visibility-field', () => ({ VisibilityField: () => null }))
// Cards above the tabs that fetch their own data; not under test here.
vi.mock('@/components/gateways/detail/gateway-access-section', () => ({ GatewayAccessSection: () => null }))
vi.mock('@/components/gateways/detail/gateway-exposure-card', () => ({ GatewayExposureCard: () => null }))

function renderAt(path: string) {
  const router = createMemoryRouter([{ path: '/gateways/:id', element: <GatewayDetailPage /> }], { initialEntries: [path] })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(gatewaysApi.getTools).mockResolvedValue([] as any)
  vi.mocked(gatewaysApi.getAuthConfigs).mockResolvedValue([] as any)
  vi.mocked(gatewaysApi.listApiKeys).mockResolvedValue([] as any)
  vi.mocked(gatewaysApi.listEvents).mockResolvedValue({ data: [] } as any)
  vi.mocked(gatewaysApi.getCustomDomain).mockResolvedValue(null as any)
  vi.mocked(gatewaysApi.getVisitorOAuth).mockResolvedValue({ provider: null, redirectUris: [] } as any)
  vi.mocked(toolsApi.getAll).mockResolvedValue({ tools: [] } as any)
  vi.mocked(channelLinkApi.channelForGateway).mockResolvedValue(null)
  vi.mocked(analyticsApi.getRequestLogs).mockResolvedValue({
    data: [
      {
        id: 'r1',
        method: 'POST',
        path: '/acme/package-checks',
        statusCode: 200,
        responseTime: 42,
        protocol: 'mcp',
        mcpMethod: 'tools/call',
        mcpTool: 'npm_get_package_latest',
        client: 'claude-ai 0.1.0',
        timestamp: '2026-12-22T10:00:00Z',
      },
    ],
    page: 1,
    pages: 1,
    total: 1,
  } as any)
})

describe("a gateway's Events tab", () => {
  it.each(['mcp', 'utcp', 'skills'])('shows a %s gateway its own requests, newest first', async (type) => {
    vi.mocked(gatewaysApi.getById).mockResolvedValue({
      id: 'gw-1',
      name: 'Package Checks',
      type,
      status: 'active',
      endpoint: '/package-checks',
      configuration: {},
    } as any)
    renderAt('/gateways/gw-1?tab=events')

    expect(await screen.findByText('npm_get_package_latest')).toBeInTheDocument()
    expect(screen.getByText('claude-ai 0.1.0')).toBeInTheDocument()
    expect(analyticsApi.getRequestLogs).toHaveBeenCalledWith(expect.objectContaining({ gatewayId: 'gw-1' }))
    expect(gatewaysApi.listEvents).not.toHaveBeenCalled()
    expect(screen.queryByText('Channel events')).toBeNull()
  })

  it("keeps a channel's gateway on its channel events", async () => {
    vi.mocked(gatewaysApi.getById).mockResolvedValue({
      id: 'gw-slack',
      name: 'Support (Slack)',
      type: 'slack',
      status: 'active',
      endpoint: '/support-slack',
      configuration: {},
    } as any)
    renderAt('/gateways/gw-slack?tab=events')

    expect(await screen.findByText('Channel events')).toBeInTheDocument()
    await waitFor(() => expect(gatewaysApi.listEvents).toHaveBeenCalledWith('gw-slack', 100))
    expect(analyticsApi.getRequestLogs).not.toHaveBeenCalled()
  })
})
