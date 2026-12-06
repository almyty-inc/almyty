/**
 * A brand-new organization has no provider of its own; almyty gives it a
 * starter connection with a free allowance (docs/models.md, "Starter
 * model"). A new agent starts on that model, so it can be saved and run
 * at once instead of dead-ending on "No provider connections yet". Once the
 * organization has a connection of its own, the person chooses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { AgentBuilderPage } from '../agent-builder'
import { llmProvidersApi } from '@/lib/api'
import { modelsApi } from '@/lib/models-api'
import { starterDefault } from '@/lib/starter-model'

const params: { id?: string } = {}

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>()
  return {
    ...actual,
    useParams: () => params,
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
  }
})

vi.mock('@/lib/api', () => ({
  agentsApi: {
    getById: vi.fn(),
    getAll: vi.fn().mockResolvedValue([]),
    getTemplates: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
  },
  llmProvidersApi: { getAll: vi.fn() },
  toolsApi: { getAll: vi.fn().mockResolvedValue([]) },
  apisApi: { getAll: vi.fn().mockResolvedValue([]) },
  runnersApi: { getAll: vi.fn().mockResolvedValue([]) },
  memoriesApi: { listAccounts: vi.fn().mockResolvedValue([]), listBackends: vi.fn().mockResolvedValue([]), getConfig: vi.fn(), updateConfig: vi.fn() },
  organizationsApi: { getTeams: vi.fn().mockResolvedValue([]) },
}))
vi.mock('@/lib/models-api', () => ({ modelsApi: { list: vi.fn() } }))
vi.mock('@/components/models/routing-policy-editor', () => ({ RoutingPolicyField: () => null }))
vi.mock('@/store/organization', () => ({
  useOrganizationStore: (selector?: (s: any) => unknown) => {
    const state = { currentOrganization: { id: 'org-1', name: 'Acme', settings: {} } }
    return selector ? selector(state) : state
  },
}))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/components/agents/builder/canvas-area', () => ({ CanvasArea: () => null }))
vi.mock('@/components/agents/builder/test-panel', () => ({ TestPanel: () => null }))
vi.mock('@/lib/analytics', () => ({ captureEvent: vi.fn() }))

const STARTER = {
  id: 'prov-starter',
  name: 'almyty starter',
  type: 'anthropic',
  status: 'active',
  starter: true,
  configuration: { model: 'claude-haiku-5-5' },
  starterAllowance: { allowanceUsd: 1, spentUsd: 0, remainingUsd: 1, exhausted: false },
}
const STARTER_CARD = { id: 'card-haiku', name: 'Claude Haiku 5.5', vendorModelId: 'claude-haiku-5-5', providerId: 'prov-starter', status: 'active', selectable: true }
const OWN = { id: 'prov-openai', name: 'OpenAI', type: 'openai', status: 'active' }
const OWN_CARD = { id: 'card-4o', name: 'gpt-4o', vendorModelId: 'gpt-4o', providerId: 'prov-openai', status: 'active', selectable: true }

describe('a new agent in an organization with only the starter model', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete params.id
  })

  it('starts on the starter model, so nothing is left to pick before saving', async () => {
    vi.mocked(llmProvidersApi.getAll).mockResolvedValue([STARTER] as any)
    vi.mocked(modelsApi.list).mockResolvedValue([STARTER_CARD] as any)
    renderWithProviders(<AgentBuilderPage />)

    await waitFor(() => expect(screen.getAllByText('Claude Haiku 5.5').length).toBeGreaterThan(0))
    expect(screen.queryByTestId('no-providers')).toBeNull()
    expect(screen.queryByText(/pick a model/i)).toBeNull()
  })

  it('leaves the choice to the person once the organization has a connection of its own', async () => {
    vi.mocked(llmProvidersApi.getAll).mockResolvedValue([OWN, STARTER] as any)
    vi.mocked(modelsApi.list).mockResolvedValue([OWN_CARD, STARTER_CARD] as any)
    renderWithProviders(<AgentBuilderPage />)

    expect(await screen.findByText(/pick a model/i)).toBeInTheDocument()
    expect(screen.queryByText('Claude Haiku 5.5')).toBeNull()
  })

  it('does not start on it once its allowance is used up', () => {
    const used = { ...STARTER, starterAllowance: { allowanceUsd: 1, spentUsd: 1.02, remainingUsd: 0, exhausted: true } }
    expect(starterDefault([STARTER] as any, [STARTER_CARD] as any)).toEqual({ providerId: 'prov-starter', model: 'claude-haiku-5-5' })
    expect(starterDefault([used] as any, [STARTER_CARD] as any)).toBeUndefined()
    expect(starterDefault([OWN, STARTER] as any, [OWN_CARD, STARTER_CARD] as any)).toBeUndefined()
  })
})
