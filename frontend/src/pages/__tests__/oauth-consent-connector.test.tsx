import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'

import { render } from '../../test/setup'
import { OAuthConsentPage } from '../oauth/consent'
import { apiGet, apiPost } from '@/lib/api'
import { ORG_STORE_KEY } from '@/store/organization-selection'

vi.mock('@/lib/api', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))

// A connector request: the one MCP URL for every organization, so the
// query string names no org and no gateway.
const QUERY = new URLSearchParams({
  client_id: 'client-1',
  redirect_uri: 'https://claude.example/callback',
  scope: 'mcp:*',
  state: 'xyz',
  response_type: 'code',
  code_challenge: 'chal',
  code_challenge_method: 'S256',
  resource: 'https://api.example/mcp',
})

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return { ...actual, useSearchParams: () => [QUERY, vi.fn()] }
})

const WAIT = { timeout: 10000 }

function consentInfo(organizations: { id: string; name: string }[]) {
  return {
    clientName: 'Claude',
    gatewayName: 'almyty',
    scopes: ['mcp:*'],
    issuer: 'https://api.example',
    organizations,
  }
}

describe('the consent screen for the connector', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: '', pathname: '/oauth/consent', search: '' },
    })
  })

  it('asks the connector endpoints, not a gateway', async () => {
    ;(apiGet as any).mockResolvedValue(consentInfo([{ id: 'org-a', name: 'Acme' }]))
    render(<OAuthConsentPage />)
    await screen.findByRole('button', { name: 'Approve' }, WAIT)
    expect((apiGet as any).mock.calls[0][0]).toBe('/oauth/consent-info')
  })

  it('preselects the only organization and sends it with the approval', async () => {
    ;(apiGet as any).mockResolvedValue(consentInfo([{ id: 'org-a', name: 'Acme' }]))
    ;(apiPost as any).mockResolvedValue({ code: 'auth-code' })
    render(<OAuthConsentPage />)

    const approve = await screen.findByRole('button', { name: 'Approve' }, WAIT)
    expect(approve).toBeEnabled()
    fireEvent.click(approve)

    await waitFor(() => expect(apiPost).toHaveBeenCalled(), WAIT)
    expect((apiPost as any).mock.calls[0][0]).toBe('/oauth/authorize')
    expect((apiPost as any).mock.calls[0][1]).toMatchObject({ organization_id: 'org-a', client_id: 'client-1' })
    await waitFor(
      () =>
        expect(window.location.href).toBe(
          'https://claude.example/callback?code=auth-code&state=xyz&iss=https%3A%2F%2Fapi.example',
        ),
      WAIT,
    )
  })

  it('makes the user pick when there are several organizations, inline on the page', async () => {
    ;(apiGet as any).mockResolvedValue(
      consentInfo([
        { id: 'org-a', name: 'Acme' },
        { id: 'org-b', name: 'Beta' },
      ]),
    )
    ;(apiPost as any).mockResolvedValue({ code: 'auth-code' })
    render(<OAuthConsentPage />)

    const approve = await screen.findByRole('button', { name: 'Approve' }, WAIT)
    expect(approve).toBeDisabled()
    expect(screen.getByTestId('consent-org-picker')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByTestId('consent-org-org-b'))
    expect(approve).toBeEnabled()
    fireEvent.click(approve)

    await waitFor(() => expect(apiPost).toHaveBeenCalled(), WAIT)
    expect((apiPost as any).mock.calls[0][1]).toMatchObject({ organization_id: 'org-b' })
  })

  it('says so when the user has no organization, and cannot approve', async () => {
    ;(apiGet as any).mockResolvedValue(consentInfo([]))
    render(<OAuthConsentPage />)
    expect(await screen.findByText('You are not a member of any organization yet.', {}, WAIT)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
  })

  describe('with several organizations', () => {
    const SIX = ['Acme', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'].map((name) => ({
      id: `org-${name.toLowerCase()}`,
      name,
    }))
    const selectInDashboard = (id: string) =>
      localStorage.setItem(ORG_STORE_KEY, JSON.stringify({ state: { currentOrganization: { id } }, version: 0 }))

    it('starts on the current organization and keeps the others behind a control', async () => {
      selectInDashboard('org-delta')
      ;(apiGet as any).mockResolvedValue(consentInfo(SIX))
      ;(apiPost as any).mockResolvedValue({ code: 'auth-code' })
      render(<OAuthConsentPage />)

      const approve = await screen.findByRole('button', { name: 'Approve' }, WAIT)
      expect(approve).toBeEnabled()
      expect(screen.getByTestId('consent-org-chosen')).toHaveTextContent('Delta')
      // The other five are not listed until asked for.
      for (const other of ['Acme', 'Beta', 'Gamma', 'Epsilon', 'Zeta']) {
        expect(screen.queryByText(other)).toBeNull()
      }

      fireEvent.click(approve)
      await waitFor(() => expect(apiPost).toHaveBeenCalled(), WAIT)
      expect((apiPost as any).mock.calls[0][1]).toMatchObject({ organization_id: 'org-delta' })
    })

    it('lists the others inline on "Choose another organization" and collapses on a pick', async () => {
      selectInDashboard('org-delta')
      ;(apiGet as any).mockResolvedValue(consentInfo(SIX))
      ;(apiPost as any).mockResolvedValue({ code: 'auth-code' })
      render(<OAuthConsentPage />)

      fireEvent.click(await screen.findByRole('button', { name: 'Choose another organization' }, WAIT))
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.click(screen.getByTestId('consent-org-org-zeta'))
      expect(screen.getByTestId('consent-org-chosen')).toHaveTextContent('Zeta')
      expect(screen.queryByText('Acme')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
      await waitFor(() => expect(apiPost).toHaveBeenCalled(), WAIT)
      expect((apiPost as any).mock.calls[0][1]).toMatchObject({ organization_id: 'org-zeta' })
    })

    it('ignores a current organization the user is not offered', async () => {
      selectInDashboard('org-elsewhere')
      ;(apiGet as any).mockResolvedValue(consentInfo(SIX))
      render(<OAuthConsentPage />)
      const approve = await screen.findByRole('button', { name: 'Approve' }, WAIT)
      expect(approve).toBeDisabled()
      expect(screen.getByTestId('consent-org-org-acme')).toBeInTheDocument()
    })
  })

  it('keeps Approve and Deny in a bar pinned to the bottom of the screen', async () => {
    ;(apiGet as any).mockResolvedValue(consentInfo([{ id: 'org-a', name: 'Acme' }]))
    render(<OAuthConsentPage />)
    await screen.findByRole('button', { name: 'Approve' }, WAIT)
    const bar = screen.getByTestId('consent-actions')
    expect(bar.className).toMatch(/\bsticky\b/)
    expect(bar.className).toMatch(/\bbottom-0\b/)
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Deny' }))
  })
})
