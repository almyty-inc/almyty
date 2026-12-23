import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { gatewaysApi } from '@/lib/api'
import type { AgentChannel } from '@/lib/agent-channels'
import { A2aChannelSettings } from '../hosted-channels'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getApiBaseUrl: () => 'https://api.example.com',
  gatewaysApi: { getById: vi.fn() },
}))

vi.mock('@/components/gateways/detail/gateway-auth-section', () => ({
  GatewayAuthSection: () => <div data-testid="gateway-auth" />,
}))

const channel = (over: Partial<AgentChannel> = {}): AgentChannel =>
  ({
    id: 'ch-1',
    agentId: 'agent-1',
    type: 'a2a',
    status: 'draft',
    name: 'Other agents',
    slug: null,
    gatewayId: null,
    endpoint: '/channels/ch-1',
    branding: null,
    visitorRules: null,
    effective: {
      branding: { appName: 'Northwind Sales' },
      visitorRules: {
        authMode: 'public_link',
        limits: { perUserRateLimit: 120, perIpRateLimit: 240 },
        privacy: {} as any,
        caps: { dailyCents: 500, monthlyCents: 5000 },
        ownSpend: false,
      },
    },
    ...over,
  }) as AgentChannel

describe('the A2A channel page', () => {
  it('shows the limits callers run under and links to where they are set, before publishing too', () => {
    renderWithProviders(<A2aChannelSettings channel={channel()} orgSlug="northwind" />)
    const rules = screen.getByTestId('a2a-caller-rules')
    expect(rules).toHaveTextContent('Each caller key120 requests an hour')
    expect(rules).toHaveTextContent('Each address240 requests an hour')
    expect(rules).toHaveTextContent("Shares the agent's allowance")
    expect(screen.getByTestId('a2a-visitor-rules-link')).toHaveAttribute('href', '/agents/agent-1?tab=channels')
  })

  it('tells callers to send the key the way the agent card declares it, or as x-api-key', async () => {
    vi.mocked(gatewaysApi.getById).mockResolvedValue({ id: 'gw-1', name: 'Quotes (A2A)', endpoint: '/channels/ch-1' } as any)
    renderWithProviders(<A2aChannelSettings channel={channel({ gatewayId: 'gw-1', status: 'live' })} orgSlug="northwind" />)
    const signIn = await screen.findByText(/Authorization: Bearer/)
    expect(signIn.parentElement).toHaveTextContent('x-api-key')
    expect(screen.getByTestId('a2a-caller-rules')).toBeInTheDocument()
  })
})
