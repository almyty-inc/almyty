/**
 * Connecting a provider whose models are priced in a currency the
 * organization has no default per-run limit for asks for one, inline, on
 * the same page: 1.00 prefilled, saved to the organization's agent
 * defaults, then on to the provider as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'

import { renderAtRoute } from '@/test/render-at-route'
import { ConnectProviderPage } from '../models-connect'
import { llmProvidersApi, organizationsApi } from '@/lib/api'
import { useOrganizationStore } from '@/store/organization'
import { useOrganizationRole } from '@/hooks/use-organization-role'

vi.mock('react-router-dom', async () => vi.importActual('react-router-dom'))
vi.mock('@/lib/connections-api', () => ({ connectionsApi: { list: vi.fn().mockResolvedValue([]) }, connectorsApi: { list: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/lib/api', () => ({
  llmProvidersApi: { connect: vi.fn(), providerTypes: vi.fn(), update: vi.fn() },
  organizationsApi: { getTeams: vi.fn().mockResolvedValue([]), getById: vi.fn(), update: vi.fn() },
}))
vi.mock('@/hooks/use-organization-role', () => ({ useOrganizationRole: vi.fn() }))

const ORG = { id: 'org-1', name: 'Acme', settings: { currency: 'USD' } } as any

const card = (id: string, currency: string | null) => ({
  id: `card-${id}`,
  name: id,
  vendorModelId: id,
  selectable: true,
  status: 'active',
  validationStatus: 'passed',
  pricing: currency ? { inPerMTok: 0.1, outPerMTok: 0.4, currency } : null,
  pricingOverride: null,
  contextLength: null,
  metadata: null,
})

const at = () =>
  renderAtRoute(<ConnectProviderPage />, {
    path: '/models/providers/new',
    url: '/models/providers/new?type=openai',
    paths: ['/models', '/models/providers/:id'],
  })

async function connect() {
  const key = await screen.findByLabelText('API key')
  fireEvent.change(key, { target: { value: 'sk-test-1234567890' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
}

describe('ConnectProviderPage: a limit in the models currency', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(llmProvidersApi.providerTypes).mockResolvedValue([])
    vi.mocked(useOrganizationRole).mockReturnValue({ role: 'admin' as any, canManage: true, isOwner: false })
    useOrganizationStore.setState({ organizations: [ORG], currentOrganization: ORG })
  })

  it('asks for a EUR limit, 1.00 prefilled, saves it with the existing defaults and moves on', async () => {
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, agentDefaults: { maxCostPerRun: 2, maxCostPerRunByCurrency: { CHF: 3 } } })
    vi.mocked(organizationsApi.update).mockResolvedValue({})
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-eu', name: 'Hetzner', type: 'openai' }, models: [card('llama', 'EUR'), card('free', null)] })
    const { router } = at()
    await connect()

    const step = await screen.findByTestId('currency-limit-step')
    expect(step).toHaveTextContent('Hetzner prices its models in EUR')
    expect(within(step).getByLabelText('Default limit per run (EUR)')).toHaveValue('1.00')
    // Not moved on yet: the provider page waits for the answer.
    expect(router.state.location.pathname).toBe('/models/providers/new')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    fireEvent.click(within(step).getByRole('button', { name: 'Save limit and continue' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/models/providers/p-eu'))
    expect(organizationsApi.update).toHaveBeenCalledWith('org-1', {
      agentDefaults: { maxCostPerRun: 2, maxCostPerRunByCurrency: { CHF: 3, EUR: 1 } },
    })
  })

  it('saves the amount as edited, and refuses an empty one', async () => {
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, agentDefaults: {} })
    vi.mocked(organizationsApi.update).mockResolvedValue({})
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-ch', name: 'Infomaniak', type: 'openai' }, models: [card('qwen', 'CHF')] })
    const { router } = at()
    await connect()
    const input = await screen.findByLabelText('Default limit per run (CHF)')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit and continue' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a limit in CHF above zero')
    expect(organizationsApi.update).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '2.50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit and continue' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/models/providers/p-ch'))
    expect(organizationsApi.update).toHaveBeenCalledWith('org-1', { agentDefaults: { maxCostPerRunByCurrency: { CHF: 2.5 } } })
  })

  it('skips without saving anything', async () => {
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, agentDefaults: {} })
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-eu', name: 'Hetzner', type: 'openai' }, models: [card('llama', 'EUR')] })
    const { router } = at()
    await connect()
    fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/models/providers/p-eu'))
    expect(organizationsApi.update).not.toHaveBeenCalled()
  })

  it('does not ask when the organization already has a EUR default', async () => {
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, agentDefaults: { maxCostPerRunByCurrency: { EUR: 1 } } })
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-eu', name: 'Hetzner', type: 'openai' }, models: [card('llama', 'EUR')] })
    const { router } = at()
    await connect()
    await waitFor(() => expect(router.state.location.pathname).toBe('/models/providers/p-eu'))
    expect(screen.queryByTestId('currency-limit-step')).not.toBeInTheDocument()
  })

  it('does not ask for models priced in the organization currency', async () => {
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, agentDefaults: {} })
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-us', name: 'OpenAI', type: 'openai' }, models: [card('gpt', 'USD'), card('x', null)] })
    const { router } = at()
    await connect()
    await waitFor(() => expect(router.state.location.pathname).toBe('/models/providers/p-us'))
    expect(screen.queryByTestId('currency-limit-step')).not.toBeInTheDocument()
  })

  it('asks for USD when the organization works in EUR', async () => {
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, settings: { currency: 'EUR' }, agentDefaults: {} })
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-us', name: 'OpenAI', type: 'openai' }, models: [card('gpt', 'USD')] })
    at()
    await connect()
    expect(await screen.findByLabelText('Default limit per run (USD)')).toHaveValue('1.00')
  })

  it('tells a member to ask an admin instead of offering the form', async () => {
    vi.mocked(useOrganizationRole).mockReturnValue({ role: 'member' as any, canManage: false, isOwner: false })
    vi.mocked(organizationsApi.getById).mockResolvedValue({ ...ORG, agentDefaults: {} })
    vi.mocked(llmProvidersApi.connect).mockResolvedValue({ provider: { id: 'p-eu', name: 'Hetzner', type: 'openai' }, models: [card('llama', 'EUR')] })
    const { router } = at()
    await connect()
    const step = await screen.findByTestId('currency-limit-step')
    expect(step).toHaveTextContent('Ask an owner or admin to add a EUR limit')
    expect(within(step).queryByLabelText('Default limit per run (EUR)')).not.toBeInTheDocument()
    fireEvent.click(within(step).getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/models/providers/p-eu'))
  })
})
