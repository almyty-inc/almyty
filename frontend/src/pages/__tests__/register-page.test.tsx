import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { render } from '../../test/setup'
import { RegisterPage, TERMS_URL, PRIVACY_URL } from '../auth/register'
import { authApi } from '@/lib/api'

const ctl = vi.hoisted(() => ({
  search: '',
  navigate: vi.fn(),
  register: vi.fn(),
  captcha: false,
}))

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: () => ctl.navigate,
    useSearchParams: () => [new URLSearchParams(ctl.search), vi.fn()],
  }
})
vi.mock('@/store/auth', () => ({
  useAuthStore: () => ({ register: ctl.register, isLoading: false }),
}))
vi.mock('@/store/app', () => ({
  useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}))
vi.mock('@/lib/api', () => ({
  apiPost: vi.fn(),
  authApi: { resendVerificationByEmail: vi.fn() },
  referralsApi: { attribute: vi.fn().mockResolvedValue({}) },
}))
vi.mock('@/components/auth/captcha-widget', () => ({
  CaptchaWidget: () => <div>Verify you are human</div>,
  isCaptchaEnabled: () => ctl.captcha,
}))

async function fillValidForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('First name'), 'Dana')
  await user.type(screen.getByLabelText('Last name'), 'Lind')
  await user.type(screen.getByLabelText('Email address'), 'dana@example.com')
  await user.type(screen.getByLabelText('Organization name'), 'Lind Labs')
  await user.type(screen.getByLabelText('Password'), 'Secret123')
  await user.type(screen.getByLabelText('Confirm password'), 'Secret123')
  await user.click(screen.getByLabelText(/I agree to the/))
}

describe('RegisterPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ctl.search = ''
    ctl.captcha = false
    ctl.register.mockResolvedValue({ email: 'dana@example.com', verificationRequired: true })
  })

  it('keeps the gateway authorization request through registration and the email check', async () => {
    vi.stubEnv('ALMYTY_API_BASE_URL', 'https://api.example.test')
    try {
      const returnTo = 'https://api.example.test/acme/almyty/authorize?client_id=client&state=state-1'
      ctl.search = new URLSearchParams({ returnTo }).toString()
      const signIn = `/auth/login?${ctl.search}`
      const user = userEvent.setup()
      render(<RegisterPage />)
      expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', signIn)
      await fillValidForm(user)
      await user.click(screen.getByRole('button', { name: /create account/i }))
      expect(await screen.findByText(/come back to this tab/i)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', signIn)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  // Accepting them is required, so they have to be readable: they were
  // plain text with nowhere to go.
  it('links Terms of Service and Privacy Policy to the website, in a new tab', () => {
    render(<RegisterPage />)

    const terms = screen.getByRole('link', { name: 'Terms of Service' })
    const privacy = screen.getByRole('link', { name: 'Privacy Policy' })
    expect(TERMS_URL).toBe('https://almyty.com/terms')
    expect(PRIVACY_URL).toBe('https://almyty.com/privacy')
    expect(terms).toHaveAttribute('href', TERMS_URL)
    expect(privacy).toHaveAttribute('href', PRIVACY_URL)
    for (const link of [terms, privacy]) {
      expect(link).toHaveAttribute('target', '_blank')
      expect(link.getAttribute('rel')).toMatch(/noopener/)
    }
    expect(document.querySelector('a[href="#"]')).toBeNull()
  })

  it('still requires the consent checkbox, and names the same documents when it is missing', async () => {
    const user = userEvent.setup()
    render(<RegisterPage />)
    expect(screen.getByLabelText(/I agree to the/)).toBeInstanceOf(HTMLInputElement)

    await user.click(screen.getByRole('button', { name: 'Create account' }))
    expect(await screen.findByText('Accept the Terms of Service and Privacy Policy to continue')).toBeInTheDocument()
    expect(ctl.register).not.toHaveBeenCalled()
  })

  it('says what the organization name is', () => {
    render(<RegisterPage />)
    expect(screen.getByLabelText('Organization name')).toHaveAccessibleDescription(
      "Your team's workspace in almyty. You can rename it later.",
    )
  })

  it('shows the password rules before the password breaks them', () => {
    render(<RegisterPage />)
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(
      'At least 8 characters, with an uppercase letter, a lowercase letter and a number.',
    )
  })

  it('asks for an email address rather than calling an empty one invalid', async () => {
    const user = userEvent.setup()
    render(<RegisterPage />)
    await user.click(screen.getByRole('button', { name: 'Create account' }))
    expect(await screen.findByText('Enter your email address')).toBeInTheDocument()
    expect(screen.queryByText('Invalid email address')).not.toBeInTheDocument()
  })

  // Sign-up used to send the new user to /dashboard on a cookie that worked
  // until it expired; the next sign-in was then refused because the address
  // was never confirmed. Now the page says to check the email, with a resend.
  it('shows "check your email" with a resend after sign-up, not the dashboard', async () => {
    ;(authApi.resendVerificationByEmail as any).mockResolvedValue({ success: true })
    const user = userEvent.setup()
    render(<RegisterPage />)

    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument()
    expect(screen.getByText('dana@example.com')).toBeInTheDocument()
    expect(ctl.navigate).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth/login')

    await user.click(screen.getByRole('button', { name: 'Send a new link' }))
    await waitFor(() => expect(authApi.resendVerificationByEmail).toHaveBeenCalledWith('dana@example.com'))
    expect(screen.getByText(/a new link is on its way/)).toBeInTheDocument()
  })

  it('brings an invited person back to the invitation after they sign in', async () => {
    ctl.search = 'invite=tok-1'
    const user = userEvent.setup()
    render(<RegisterPage />)

    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    const signIn = await screen.findByRole('link', { name: 'Sign in' })
    expect(signIn).toHaveAttribute(
      'href',
      `/auth/login?returnTo=${encodeURIComponent('/invite/accept?token=tok-1')}`,
    )
  })

  // A test stack's AUTO_VERIFY_EMAIL_DOMAIN confirms the address at once:
  // there is no email to wait for, so sign-in is next.
  it('goes straight to sign-in when the server already confirmed the address', async () => {
    ctl.register.mockResolvedValue({ email: 'dana@example.com', verificationRequired: false })
    const user = userEvent.setup()
    render(<RegisterPage />)

    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    await waitFor(() => expect(ctl.navigate).toHaveBeenCalledWith('/auth/login'))
    expect(screen.queryByRole('heading', { name: 'Check your email' })).not.toBeInTheDocument()
  })

  it('says an unticked human check under the check itself', async () => {
    ctl.captcha = true
    const user = userEvent.setup()
    render(<RegisterPage />)

    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Tick “Verify you are human” above to continue.')
    expect(ctl.register).not.toHaveBeenCalled()
  })

  // The marketing site's links carry utm_* / cta. The page sends the
  // whitelisted ones with the form and keeps them nowhere else.
  it('sends the sign-up link attribution with the form, whitelisted and capped, and stores none of it', async () => {
    ctl.search = new URLSearchParams({
      utm_source: 'almyty.com',
      utm_medium: 'website',
      utm_campaign: 'c'.repeat(300),
      utm_content: 'dana@example.com',
      cta: 'hero',
      utm_term: 'agents',
      gclid: 'abc',
    }).toString()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const cookieBefore = document.cookie
    const user = userEvent.setup()
    render(<RegisterPage />)

    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    await waitFor(() => expect(ctl.register).toHaveBeenCalled())
    expect(ctl.register.mock.calls[0][6]).toEqual({
      utm_source: 'almyty.com',
      utm_medium: 'website',
      utm_campaign: 'c'.repeat(100),
      cta: 'hero',
    })
    expect(setItem).not.toHaveBeenCalled()
    expect(document.cookie).toBe(cookieBefore)
    setItem.mockRestore()
  })

  it('sends no attribution when the link carried none', async () => {
    const user = userEvent.setup()
    render(<RegisterPage />)

    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    await waitFor(() => expect(ctl.register).toHaveBeenCalled())
    expect(ctl.register.mock.calls[0][6]).toBeUndefined()
  })

  // A "Build this" link: the chosen example and the visitor's change go
  // with the form (attribution, kept on the user) and in the sign-in
  // link, so either tab signs in to /start/<id> and the draft.
  it('carries ?template=&settings= into the sign-up and back to /start/<id> after sign-in', async () => {
    ctl.search = 'template=ask-me-first&settings=travelMinutes:60&utm_source=almyty.com'
    const start = '/start/ask-me-first?settings=travelMinutes%3A60'
    const signIn = `/auth/login?returnTo=${encodeURIComponent(start)}`
    const user = userEvent.setup()
    render(<RegisterPage />)
    expect(screen.getByText(/your own copy of the example/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', signIn)
    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: /create account/i }))
    await waitFor(() => expect(ctl.register).toHaveBeenCalled())
    expect(ctl.register.mock.calls[0][6]).toEqual({
      utm_source: 'almyty.com',
      template: 'ask-me-first',
      template_settings: 'travelMinutes:60',
    })
    expect(await screen.findByText(/here or in the tab the email opens/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', signIn)
  })

  // The try page's "Start from this template": a sealed token of the
  // visitor's settings goes to the server with the form (which keeps only
  // the settings) and in the same-tab sign-in link.
  it('carries a try page ?handoff= token into the sign-up and back to /start/<id> after sign-in', async () => {
    const token = 'q1W2e3R4t5Y6u7I8o9P0a1S2d3F4g5H6j7K8l9Z0x1C2v3B4n5M6_-Ab'
    ctl.search = `template=ask-me-first&handoff=${token}`
    const start = `/start/ask-me-first?handoff=${token}`
    const signIn = `/auth/login?returnTo=${encodeURIComponent(start)}`
    const user = userEvent.setup()
    render(<RegisterPage />)
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', signIn)
    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: /create account/i }))
    await waitFor(() => expect(ctl.register).toHaveBeenCalled())
    expect(ctl.register.mock.calls[0][6]).toEqual({ template: 'ask-me-first', template_handoff: token })
  })

  it('a malformed template id is ignored: an ordinary sign-up', async () => {
    ctl.search = 'template=' + encodeURIComponent('../agents/1')
    render(<RegisterPage />)
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/auth/login')
  })

  it('keeps nothing about the example in the browser\'s storage', async () => {
    ctl.search = 'template=ask-me-first'
    render(<RegisterPage />)
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })
})
