import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'

import { render } from '../../test/setup'
import { AgentPublicSettingsPage } from '../agent-public-settings'
import type { PublicSettings } from '@/lib/agent-channels'

vi.mock('@/components/channels/channel-page-loader', async () => {
  const actual = await vi.importActual<typeof import('@/components/channels/channel-page-loader')>(
    '@/components/channels/channel-page-loader',
  )
  return { ...actual, WithAgent: ({ children }: any) => children({ id: 'agent-1', name: 'Support' }) }
})
vi.mock('@/components/channels/spend-notice', () => ({ SpendNotice: () => null }))
vi.mock('@/hooks/use-entitlement', () => ({ useEntitlements: () => ({ has: () => false }) }))
vi.mock('@/store/organization', () => ({
  useOrganizationStore: (selector?: (s: any) => any) => {
    const state = { currentOrganization: { id: 'org-1', slug: 'acme', name: 'Acme' } }
    return selector ? selector(state) : state
  },
}))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))

const settings: PublicSettings = {
  branding: null,
  visitorRules: null,
  effective: {
    branding: { appName: 'Acme help', primaryColor: '#1469EC', greeting: 'Hi', theme: 'auto', suggestedPrompts: ['Start a return'], aiDisclosure: null, whiteLabel: false },
    visitorRules: {
      authMode: 'public_link',
      limits: { costCapCents: null, perUserRateLimit: null, perIpRateLimit: null },
      caps: { dailyCents: null, monthlyCents: null },
      privacy: { retentionDays: null, visitorCanDelete: true, visitorCanExport: true, visitorMemory: false },
    },
  },
} as any

vi.mock('@/lib/agent-channels', async () => {
  const actual = await vi.importActual<typeof import('@/lib/agent-channels')>('@/lib/agent-channels')
  return {
    ...actual,
    agentChannelsApi: {
      publicSettings: vi.fn(),
      updatePublicSettings: vi.fn(),
    },
  }
})

import { agentChannelsApi } from '@/lib/agent-channels'

/** Branding and visitor rules: a suggested prompt typed and saved without pressing Enter is kept. */
describe('Branding and visitor rules', () => {
  it('saves a suggested prompt that was typed but not added', async () => {
    vi.mocked(agentChannelsApi.publicSettings).mockResolvedValue(settings)
    vi.mocked(agentChannelsApi.updatePublicSettings).mockResolvedValue(settings)
    render(<AgentPublicSettingsPage />)

    const input = await screen.findByPlaceholderText('Track my order')
    fireEvent.change(input, { target: { value: '  Track my order  ' } })
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeEnabled()
    fireEvent.click(save)

    await waitFor(() => expect(agentChannelsApi.updatePublicSettings).toHaveBeenCalled())
    const body = vi.mocked(agentChannelsApi.updatePublicSettings).mock.calls[0][1]
    expect(body.branding?.suggestedPrompts).toEqual(['Start a return', 'Track my order'])
  })
})
