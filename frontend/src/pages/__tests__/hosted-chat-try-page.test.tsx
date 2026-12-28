import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { configure, fireEvent, screen, waitFor, within } from '@testing-library/react'

import { render } from '../../test/setup'
import { HostedChatPage } from '../hosted-chat'
import { hostedChatApi, openSignUpPage, TEMPLATE_START_LABEL, type HostedChatBranding, type RecordedRun } from '@/lib/hosted-chat'

vi.mock('@/lib/hosted-chat', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hosted-chat')>('@/lib/hosted-chat')
  return {
    ...actual,
    openSignUpPage: vi.fn(),
    hostedChatApi: {
      branding: vi.fn(),
      conversations: vi.fn(),
      messages: vi.fn(),
      send: vi.fn(),
      streamUrl: vi.fn(() => 'http://localhost/stream'),
      me: vi.fn(),
      recordedRun: vi.fn(),
      setup: vi.fn(),
      settings: vi.fn(),
      saveSettings: vi.fn(),
      handoff: vi.fn(),
    },
  }
})

class FakeEventSource {
  listeners: Record<string, (event: any) => void> = {}
  onerror: ((event: any) => void) | null = null
  constructor(public url: string) {}
  addEventListener(type: string, handler: (event: any) => void) {
    this.listeners[type] = handler
  }
  close() {}
}

const QUESTION = 'My flight lands at 09:20 and my meeting is at 10:00. Do I make it?'

const branding = (overrides: Partial<HostedChatBranding> = {}): HostedChatBranding => ({
  appName: 'Ask me first',
  primaryColor: '#1469EC',
  greeting: 'Your flight lands 09:20. Meeting at 10:00. Will you make it?',
  theme: 'auto',
  logoUrl: null,
  suggestedPrompts: ['Landing 14:05, meeting at 15:00.'],
  authMode: 'public_link',
  whiteLabel: false,
  aiDisclosure: null,
  visitorCanDelete: false,
  visitorCanExport: false,
  hasRecordedRun: true,
  showSetup: true,
  hasVisitorSettings: true,
  ...overrides,
})

const recorded = (overrides: Partial<RecordedRun> = {}): RecordedRun => ({
  status: 'completed',
  input: QUESTION,
  answer: 'You make it, with 10 minutes to spare.',
  error: null,
  ranAt: '2026-12-28T13:02:00.000Z',
  finishedAt: '2026-12-28T13:02:06Z',
  toolCalls: [
    {
      tool: 'check_arrival_time',
      arguments: { landing: '09:20', meeting: '10:00', travelMinutes: 30 },
      result: { arriveAt: '09:50', spareMinutes: 10, conflict: false },
      error: null,
    },
  ],
  ...overrides,
})

const fields = [
  { key: 'travelMinutes', label: 'Your travel time from the airport', unit: 'minutes', min: 0, max: 240, default: 30 },
]

// Each test renders the whole page and waits on several queries; a loaded
// full-suite run needs more than the 1s and 5s defaults.
vi.setConfig({ testTimeout: 20_000 })

describe('Hosted chat: try page extras', () => {
  const original = (globalThis as any).EventSource
  beforeAll(() => {
    ;(globalThis as any).EventSource = FakeEventSource
    configure({ asyncUtilTimeout: 5000 })
  })
  afterAll(() => {
    ;(globalThis as any).EventSource = original
    configure({ asyncUtilTimeout: 1000 })
  })

  beforeEach(() => {
    vi.mocked(hostedChatApi.branding).mockResolvedValue(branding())
    vi.mocked(hostedChatApi.conversations).mockResolvedValue([])
    vi.mocked(hostedChatApi.recordedRun).mockResolvedValue(recorded())
    // The server keeps what was saved: a later read answers it.
    let stored = { travelMinutes: 30 }
    vi.mocked(hostedChatApi.settings).mockImplementation(async () => ({ fields, values: { ...stored } }))
    vi.mocked(hostedChatApi.saveSettings).mockImplementation(async (_slug, values) => {
      stored = { ...stored, ...values }
      return { fields, values: { ...stored } }
    })
    vi.mocked(hostedChatApi.send).mockResolvedValue({ runId: 'run-2', conversationId: 'conv-2' })
    vi.mocked(hostedChatApi.setup).mockResolvedValue({
      name: 'Ask me first',
      description: null,
      mode: 'autonomous',
      instructions: 'Never do the time arithmetic yourself.',
      personality: null,
      model: { connection: 'almyty starter', model: 'claude-haiku-5-5' },
      tools: [{ name: 'check_arrival_time', description: 'Time math', kind: 'JavaScript', parameters: { type: 'object' }, code: 'const arrive = landing + travel;' }],
      memory: { enabled: false, whose: 'agent', save: 'asked' },
      limits: { messagesPerHourPerVisitor: 20, messagesPerHourPerAddress: 60, costCapPerRunCents: 5 },
      visitorSettings: fields,
    })
  })

  it('opens with the question, then the recorded run labelled as recorded with its time and input', async () => {
    render(<HostedChatPage slug="ask-me-first" />)
    const heading = await screen.findByRole('heading', { name: /Will you make it\?/ })
    const card = await screen.findByRole('region', { name: 'Recorded test run' })
    // The hook comes before the recorded answer.
    expect(heading.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(card).getByText('Recorded test run')).toBeInTheDocument()
    expect(within(card).getByText(/saved earlier, not an answer to you/)).toBeInTheDocument()
    expect(within(card).getByText(QUESTION)).toBeInTheDocument()
    expect(within(card).getByText(/check_arrival_time/)).toBeInTheDocument()
    // The answer renders through the lazily loaded markdown renderer: its
    // plain fallback is swapped out once it loads, so read the card's text.
    await waitFor(() => expect(card).toHaveTextContent(/10 minutes to spare/), { timeout: 15_000 })
    // Not a message in a conversation: nothing was sent.
    expect(hostedChatApi.send).not.toHaveBeenCalled()
  })

  it('a recorded run that failed shows its error', async () => {
    vi.mocked(hostedChatApi.recordedRun).mockResolvedValue(recorded({ status: 'failed', answer: null, error: 'The model refused the request.' }))
    render(<HostedChatPage slug="ask-me-first" />)
    const card = await screen.findByRole('region', { name: 'Recorded test run' })
    expect(within(card).getByText('Error')).toBeInTheDocument()
    expect(within(card).getByText('The model refused the request.')).toBeInTheDocument()
  })

  it('saving a new travel time keeps it for the visitor and asks the recorded question again under it', async () => {
    render(<HostedChatPage slug="ask-me-first" />)
    const input = await screen.findByLabelText('Your travel time from the airport')
    await waitFor(() => expect(input).toHaveValue(30))
    fireEvent.change(input, { target: { value: '60' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and check again' }))
    await waitFor(() => expect(hostedChatApi.saveSettings).toHaveBeenCalledWith('ask-me-first', { travelMinutes: 60 }))
    await waitFor(() => expect(hostedChatApi.send).toHaveBeenCalledWith('ask-me-first', QUESTION, undefined, []))
    // Under the conversation the saved rule stays visible, one click from a change.
    await waitFor(() =>
      expect(screen.getByLabelText('Your settings')).toHaveTextContent('Your travel time from the airport: 60 minutes'),
    )
  })

  it('refuses a value that is not a number without saving', async () => {
    render(<HostedChatPage slug="ask-me-first" />)
    const input = await screen.findByLabelText('Your travel time from the airport')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and check again' }))
    expect(await screen.findByText('Your travel time from the airport: enter a number')).toBeInTheDocument()
    expect(hostedChatApi.saveSettings).not.toHaveBeenCalled()
  })

  it('shows the full setup one click away, inline, with the tool code', async () => {
    render(<HostedChatPage slug="ask-me-first" />)
    fireEvent.click(await screen.findByRole('button', { name: 'How it is set up' }))
    const panel = await screen.findByRole('region', { name: 'How this assistant is set up' })
    expect(await within(panel).findByText('Never do the time arithmetic yourself.')).toBeInTheDocument()
    expect(within(panel).getByText(/claude-haiku-5-5/)).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: /check_arrival_time/ }))
    expect(within(panel).getByText('const arrive = landing + travel;')).toBeInTheDocument()
    expect(within(panel).getByText('20 messages an hour per visitor')).toBeInTheDocument()
  })

  it('a chat without extras shows none of them', async () => {
    vi.mocked(hostedChatApi.branding).mockResolvedValue(branding({ hasRecordedRun: false, showSetup: false, hasVisitorSettings: false }))
    render(<HostedChatPage slug="plain" />)
    await screen.findByRole('heading', { name: /Will you make it\?/ })
    expect(screen.queryByRole('region', { name: 'Recorded test run' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'How it is set up' })).not.toBeInTheDocument()
    expect(hostedChatApi.recordedRun).not.toHaveBeenCalled()
    expect(hostedChatApi.settings).not.toHaveBeenCalled()
  })

  describe('after the visitor asked the recorded question again', () => {
    const handoff = (signUpUrl: string | null, token = 'tok-1') => ({
      templateId: 'ask-me-first',
      token,
      expiresAt: '2026-12-29T13:00:00.000Z',
      signUpUrl,
    })

    beforeEach(() => {
      vi.mocked(hostedChatApi.conversations).mockResolvedValue([{ id: 'c1', title: QUESTION, updatedAt: new Date().toISOString() } as any])
      vi.mocked(hostedChatApi.messages).mockResolvedValue({
        conversationId: 'c1',
        title: QUESTION,
        messages: [
          { id: 'm1', role: 'user', content: QUESTION, createdAt: new Date().toISOString() },
          { id: 'm2', role: 'assistant', content: 'You will be 20 minutes late. Shall I propose 10:30 instead?', createdAt: new Date().toISOString() },
        ],
      } as any)
      vi.mocked(hostedChatApi.handoff).mockResolvedValue(handoff('https://app.example/auth/register?template=ask-me-first&handoff=tok-1'))
      vi.mocked(openSignUpPage).mockReset()
    })

    async function openIt() {
      render(<HostedChatPage slug="ask-me-first" />)
      // The first render in a loaded run pays for the lazy imports: a wider budget.
      fireEvent.click(await screen.findByRole('button', { name: QUESTION }, { timeout: 15_000 }))
      await screen.findByText(/You will be 20 minutes late/, undefined, { timeout: 15_000 })
    }

    it('shows the recorded answer and the settings it ran under above the new one: before and after', async () => {
      await openIt()
      const before = await screen.findByRole('region', { name: 'Before: recorded test run' })
      expect(before).toHaveTextContent('You make it, with 10 minutes to spare.')
      expect(before).toHaveTextContent('Your travel time from the airport: 30 minutes')
      const answer = screen.getByText(/You will be 20 minutes late/)
      expect(before.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('a conversation about something else shows no before', async () => {
      vi.mocked(hostedChatApi.messages).mockResolvedValue({
        conversationId: 'c1',
        title: QUESTION,
        messages: [
          { id: 'm1', role: 'user', content: 'Landing 14:05, meeting at 15:00.', createdAt: new Date().toISOString() },
          { id: 'm2', role: 'assistant', content: 'You will be 20 minutes late.', createdAt: new Date().toISOString() },
        ],
      } as any)
      await openIt()
      expect(screen.queryByRole('region', { name: 'Before: recorded test run' })).not.toBeInTheDocument()
    })

    it('"Keep my changes" fetches a fresh token of the visitor\'s settings and opens sign-up with it', async () => {
      await openIt()
      expect(TEMPLATE_START_LABEL).toBe('Keep my changes')
      const button = await screen.findByRole('button', { name: `${TEMPLATE_START_LABEL} →` })
      vi.mocked(hostedChatApi.handoff).mockResolvedValue(handoff('https://app.example/auth/register?template=ask-me-first&handoff=tok-2', 'tok-2'))
      fireEvent.click(button)
      await waitFor(() => expect(openSignUpPage).toHaveBeenCalledWith('https://app.example/auth/register?template=ask-me-first&handoff=tok-2'))
      expect(hostedChatApi.handoff).toHaveBeenCalledTimes(2)
    })

    it('no sign-up link (agent not from a template) shows no button', async () => {
      vi.mocked(hostedChatApi.handoff).mockResolvedValue(null)
      await openIt()
      await waitFor(() => expect(hostedChatApi.handoff).toHaveBeenCalled())
      expect(screen.queryByRole('button', { name: `${TEMPLATE_START_LABEL} →` })).not.toBeInTheDocument()
    })
  })
})