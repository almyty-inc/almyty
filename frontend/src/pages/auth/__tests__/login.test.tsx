import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { LoginPage } from '../login'
import { authApi } from '@/lib/api'
import { useAuthStore } from '@/store/auth'

vi.mock('@/lib/api', () => ({
  authApi: { resendVerificationByEmail: vi.fn(), discoverSso: vi.fn(async () => ({ sso: false })) },
}))

const loginMock = vi.fn()
vi.mock('@/store/auth', () => ({
  useAuthStore: vi.fn(),
}))

const navigateMock = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<any>('react-router-dom')
  return { ...actual, useNavigate: () => navigateMock }
})

const successMock = vi.fn()
const errorMock = vi.fn()
vi.mock('@/store/app', () => ({
  useNotifications: () => ({ success: successMock, error: errorMock }),
}))

function makeVerifiedError() {
  return {
    response: { data: { error: { code: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email address before signing in.', email: 'unverified@example.com' } } },
  }
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(useAuthStore as any).mockReturnValue({ login: loginMock, isLoading: false })
  })

  it('keeps the active connection when a new user switches to sign-up', () => {
    const destination = '/cli-login?code=demo'
    const query = new URLSearchParams({ returnTo: destination })
    render(<MemoryRouter initialEntries={[`/auth/login?${query}`]}><LoginPage /></MemoryRouter>)
    expect(screen.getByRole('link', { name: /sign up/i })).toHaveAttribute('href', `/auth/register?${query}`)
  })

  it('renders the verify-required state and resends when login returns EMAIL_NOT_VERIFIED', async () => {
    loginMock.mockRejectedValue(makeVerifiedError())
    ;(authApi.resendVerificationByEmail as any).mockResolvedValue({ success: true })
    const user = userEvent.setup()

    render(<MemoryRouter><LoginPage /></MemoryRouter>)

    await user.type(screen.getByLabelText(/email/i), 'unverified@example.com')
    await user.type(screen.getByLabelText(/password/i), 'Password123!')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    // Verify-required UI replaces the form.
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: /confirm your email first/i })).toBeInTheDocument(),
    )
    expect(screen.getByText(/unverified@example.com/)).toBeInTheDocument()
    // No token was granted, so no navigation to the dashboard.
    expect(navigateMock).not.toHaveBeenCalled()

    // Resend wires to the unauthenticated resend endpoint.
    await user.click(screen.getByRole('button', { name: /send a new link/i }))
    await waitFor(() =>
      expect(authApi.resendVerificationByEmail).toHaveBeenCalledWith('unverified@example.com'),
    )
    // Neutral confirmation after resend.
    expect(screen.getByText(/a new link is on its way/i)).toBeInTheDocument()
  })

  it('logs in normally on success and does not show the verify prompt', async () => {
    loginMock.mockResolvedValue(undefined)
    const user = userEvent.setup()

    render(<MemoryRouter><LoginPage /></MemoryRouter>)

    await user.type(screen.getByLabelText(/email/i), 'ok@example.com')
    await user.type(screen.getByLabelText(/password/i), 'Password123!')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    await waitFor(() => expect(loginMock).toHaveBeenCalledWith('ok@example.com', 'Password123!'))
    expect(navigateMock).toHaveBeenCalledWith('/dashboard')
    expect(screen.queryByRole('heading', { name: /confirm your email first/i })).not.toBeInTheDocument()
  })

  // "Invalid credentials" is jargon, and it showed twice: inline and in a
  // toast. Now one plain sentence, next to the button.
  it('says a wrong email or password plainly, once, and not in a toast', async () => {
    loginMock.mockRejectedValue({
      response: { status: 401, data: { error: { code: 'UNAUTHORIZED', message: 'Invalid credentials' } } },
    })
    const user = userEvent.setup()

    render(<MemoryRouter><LoginPage /></MemoryRouter>)

    await user.type(screen.getByLabelText(/email/i), 'bad@example.com')
    await user.type(screen.getByLabelText(/password/i), 'WrongPass1!')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("That email and password don't match"))
    expect(screen.queryByText(/invalid credentials/i)).not.toBeInTheDocument()
    expect(errorMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: /confirm your email first/i })).not.toBeInTheDocument()
  })

  // The sign-in page had no way into single sign-on: a person had to be
  // handed the /sso/<org>/<protocol>/login URL.
  describe('single sign-on', () => {
    it('offers "Continue with single sign-on" for an address whose organization has it', async () => {
      ;(authApi.discoverSso as any).mockResolvedValue({ sso: true, protocol: 'oidc', loginUrl: 'https://api.example.com/sso/org-1/oidc/login' })
      const user = userEvent.setup()
      render(<MemoryRouter><LoginPage /></MemoryRouter>)

      await user.type(screen.getByLabelText(/email/i), 'dana@acme.example')

      const sso = await screen.findByTestId('sso-sign-in', {}, { timeout: 2000 })
      expect(authApi.discoverSso).toHaveBeenLastCalledWith('dana@acme.example')
      expect(sso).toHaveTextContent('Continue with single sign-on')
      // The password form stays: SSO is offered, not forced.
      expect(screen.getByLabelText(/password/i)).toBeInTheDocument()
    })

    it('shows no SSO button for an address without it', async () => {
      ;(authApi.discoverSso as any).mockResolvedValue({ sso: false })
      const user = userEvent.setup()
      render(<MemoryRouter><LoginPage /></MemoryRouter>)

      await user.type(screen.getByLabelText(/email/i), 'someone@gmail.com')
      await waitFor(() => expect(authApi.discoverSso).toHaveBeenCalledWith('someone@gmail.com'), { timeout: 2000 })
      expect(screen.queryByTestId('sso-sign-in')).not.toBeInTheDocument()
    })
  })
})
