/**
 * Settings, Agent defaults: the default per-run limit in each currency
 * other than the organization's (agentDefaults.maxCostPerRunByCurrency),
 * the same values the connect page asks for, editable later.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'

import { render } from '../../test/setup'
import { useOrganizationStore } from '@/store/organization'
import { organizationsApi } from '@/lib/api'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    useLocation: () => ({ pathname: '/settings/organization', search: '', hash: '', state: null }),
  }
})

const { stub } = vi.hoisted(() => ({
  stub: (name: string) => () => React.createElement('div', { 'data-testid': 'page-' + name }),
}))
vi.mock('@/components/MembersAndTeamsTab', () => ({ MembersAndTeamsTab: stub('members') }))
vi.mock('@/components/SecurityTab', () => ({ SecurityTab: stub('security') }))
vi.mock('@/components/settings/sso-settings', () => ({ SsoSettings: stub('sso') }))
vi.mock('@/components/settings/rbac-settings', () => ({ RbacSettings: stub('rbac') }))
vi.mock('@/components/settings/approval-policies-settings', () => ({ ApprovalPoliciesSettings: stub('approvals') }))
vi.mock('@/components/settings/compliance-settings', () => ({ ComplianceSettings: stub('compliance') }))
vi.mock('@/components/settings/audit-streams-settings', () => ({ AuditStreamsSettings: stub('audit-streams') }))
vi.mock('@/components/settings/kms-settings', () => ({ KmsSettings: stub('encryption') }))
vi.mock('@/components/settings/referrals-tab', () => ({ ReferralsTab: stub('referrals') }))
vi.mock('@/components/settings/notification-preferences', () => ({ NotificationPreferences: stub('notifications') }))
vi.mock('@/components/settings/personal-keys-card', () => ({ PersonalKeysCard: stub('personal-keys') }))
vi.mock('@/components/settings/data-retention-card', () => ({ DataRetentionCard: stub('retention') }))
vi.mock('@/components/connections-governance/governance-section', () => ({ ConnectionsGovernanceSection: stub('governance') }))
vi.mock('@/components/BillingTab', () => ({ BillingTab: stub('billing') }))
vi.mock('@/components/settings/api-keys-settings', () => ({ ApiKeysSettings: stub('api-keys') }))
vi.mock('@/components/plan-indicator', () => ({ PlanBadge: () => null, PlanLine: () => null }))
vi.mock('@/lib/api', () => ({
  authApi: { getProfile: vi.fn().mockResolvedValue({}) },
  organizationsApi: { getById: vi.fn(), update: vi.fn() },
}))

import { SettingsPage } from '../settings'

const ORG = {
  id: 'org-1',
  name: 'Acme',
  settings: { currency: 'USD' },
  agentDefaults: { maxCostPerRun: 2, maxStepsPerRun: 40, maxCostPerRunByCurrency: { EUR: 1.5 } },
} as any

describe('Settings, limits in other currencies', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(organizationsApi.getById).mockResolvedValue(ORG)
    vi.mocked(organizationsApi.update).mockResolvedValue(ORG)
    useOrganizationStore.setState({ organizations: [ORG], currentOrganization: ORG })
  })

  it('lists the stored limits and saves an edit, a removal and an addition with the other defaults', async () => {
    render(<SettingsPage />)
    const field = await screen.findByTestId('currency-limits')
    const eur = await within(field).findByLabelText('Max cost per run (EUR)')
    expect(eur).toHaveValue('1.5')

    fireEvent.change(eur, { target: { value: '3' } })
    fireEvent.click(within(field).getByRole('button', { name: '+ CHF' }))
    expect(within(field).getByLabelText('Max cost per run (CHF)')).toHaveValue('1.00')
    // The organization's own currency is not offered: its limit is the field above.
    expect(within(field).queryByRole('button', { name: '+ USD' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save agent defaults' }))
    await waitFor(() => expect(organizationsApi.update).toHaveBeenCalled())
    expect(vi.mocked(organizationsApi.update).mock.calls[0][1]).toEqual({
      agentDefaults: expect.objectContaining({ maxCostPerRun: 2, maxStepsPerRun: 40, maxCostPerRunByCurrency: { EUR: 3, CHF: 1 } }),
      settings: { currency: 'USD' },
    })

    fireEvent.click(within(field).getByRole('button', { name: 'Remove the EUR limit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save agent defaults' }))
    await waitFor(() => expect(organizationsApi.update).toHaveBeenCalledTimes(2))
    expect(vi.mocked(organizationsApi.update).mock.calls[1][1].agentDefaults.maxCostPerRunByCurrency).toEqual({ CHF: 1 })
  })

  it('adds a typed currency code and refuses one that is not a code', async () => {
    render(<SettingsPage />)
    const field = await screen.findByTestId('currency-limits')
    await within(field).findByLabelText('Max cost per run (EUR)')
    const code = within(field).getByLabelText('Currency to add')
    fireEvent.change(code, { target: { value: 'eu' } })
    fireEvent.click(within(field).getByRole('button', { name: 'Add currency' }))
    expect(within(field).getByRole('alert')).toHaveTextContent('three-letter currency code')
    fireEvent.change(code, { target: { value: 'sek' } })
    fireEvent.click(within(field).getByRole('button', { name: 'Add currency' }))
    expect(within(field).getByLabelText('Max cost per run (SEK)')).toHaveValue('1.00')
  })

  it('does not save a limit left empty', async () => {
    render(<SettingsPage />)
    const field = await screen.findByTestId('currency-limits')
    fireEvent.change(await within(field).findByLabelText('Max cost per run (EUR)'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save agent defaults' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(organizationsApi.update).not.toHaveBeenCalled()
  })
})
