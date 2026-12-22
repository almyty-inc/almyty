import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom'

import { GatewaysPage } from '../gateways'
import { GatewayNewPage } from '../gateway-new'
import { GatewayDetailPage } from '../gateway-detail'
import { GatewayEditPage } from '../gateway-edit'
import { agentsApi, gatewaysApi, toolsApi } from '@/lib/api'

// Routes under test: the real router, not setup.tsx's stubs.
vi.mock('react-router-dom', async () => vi.importActual('react-router-dom'))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    getApiBaseUrl: () => 'https://api.example.com',
    gatewaysApi: {
      getAll: vi.fn(),
      getById: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      getTools: vi.fn(),
      updateToolConfig: vi.fn(),
      assignTool: vi.fn(),
      removeTool: vi.fn(),
      bulkAssignTools: vi.fn(),
      removeAllTools: vi.fn(),
      getAuthConfigs: vi.fn(),
      listApiKeys: vi.fn(),
      createAuthConfig: vi.fn(),
      deleteAuthConfig: vi.fn(),
      generateApiKey: vi.fn(),
      revokeApiKey: vi.fn(),
      getEvents: vi.fn(),
      activate: vi.fn(),
      deactivate: vi.fn(),
    },
    toolsApi: { getAll: vi.fn() },
    agentsApi: { getAll: vi.fn() },
    organizationsApi: { getTeams: vi.fn().mockResolvedValue([]) },
  }
})

vi.mock('@/hooks/use-entitlement', () => ({ useEntitlements: () => new Set<string>() }))

vi.mock('@/store/organization', () => {
  const ORG = { id: 'org-1', name: 'Acme Inc', slug: 'acme' }
  const useOrganizationStore: any = () => ({ currentOrganization: ORG })
  useOrganizationStore.getState = () => ({ currentOrganization: ORG })
  return { useOrganizationStore }
})

const notify = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
vi.mock('@/store/app', () => ({ useNotifications: () => notify }))

// Visibility is owned by another workstream; its behaviour is not under test.
vi.mock('@/components/ui/visibility-field', () => ({ VisibilityField: () => null }))

beforeEach(() => {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false) as any
    Element.prototype.setPointerCapture = vi.fn() as any
    Element.prototype.releasePointerCapture = vi.fn() as any
  }
})

function Where() {
  const location = useLocation()
  return <p data-testid="where">{location.pathname + location.search}</p>
}

function renderAt(path: string, state?: unknown) {
  const router = createMemoryRouter(
    [
      { path: '/gateways', element: <><GatewaysPage /><Where /></> },
      { path: '/gateways/new', element: <><GatewayNewPage /><Where /></> },
      { path: '/gateways/:id', element: <><GatewayDetailPage /><Where /></> },
      { path: '/gateways/:id/edit', element: <><GatewayEditPage /><Where /></> },
    ],
    { initialEntries: [{ pathname: path.split('?')[0], search: path.includes('?') ? `?${path.split('?')[1]}` : '', state }] },
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

const where = () => screen.getByTestId('where').textContent

const GATEWAY = {
  id: 'gw-1',
  name: 'Petstore',
  description: 'Pets',
  type: 'mcp',
  status: 'active',
  endpoint: '/petstore',
  configuration: {},
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(gatewaysApi.getAll).mockResolvedValue({ gateways: [] } as any)
  vi.mocked(gatewaysApi.getById).mockResolvedValue(GATEWAY as any)
  vi.mocked(gatewaysApi.getTools).mockResolvedValue([] as any)
  vi.mocked(gatewaysApi.getAuthConfigs).mockResolvedValue([{ id: 'a-1', type: 'api_key', configuration: {} }] as any)
  vi.mocked(gatewaysApi.listApiKeys).mockResolvedValue([] as any)
  vi.mocked(gatewaysApi.getEvents).mockResolvedValue([] as any)
  vi.mocked(toolsApi.getAll).mockResolvedValue({ tools: [] } as any)
  vi.mocked(agentsApi.getAll).mockResolvedValue([{ id: 'agent-1', name: 'Support agent' }] as any)
})

const SHAREABLE = [
  { id: 't1', name: 'listPets', status: 'active', visibility: 'org', api: { id: 'api-1', name: 'Petstore' } },
  // The list carries a spec-imported tool's API on its operation.
  { id: 't2', name: 'getPet', status: 'active', visibility: 'org', operation: { api: { id: 'api-1', name: 'Petstore' } } },
  { id: 't3', name: 'deletePet', status: 'draft', visibility: 'org', api: { id: 'api-1', name: 'Petstore' } },
  { id: 't4', name: 'weatherNow', status: 'active', visibility: 'org' },
  { id: 't5', name: 'myNotes', status: 'active', visibility: 'private' },
]

const SHARED = {
  id: 'gw-9',
  name: 'Petstore',
  description: '',
  type: 'mcp',
  status: 'active',
  endpoint: '/petstore',
  configuration: {},
}

describe('/gateways/new: create gateway', () => {
  beforeEach(() => {
    vi.mocked(toolsApi.getAll).mockResolvedValue({ tools: SHAREABLE } as any)
    vi.mocked(gatewaysApi.getById).mockImplementation(async (id: string) => (id === 'gw-9' ? SHARED : GATEWAY) as any)
  })

  it('is where an old ?new=1 link lands, and asks for the protocol as tiles, then the tools; no agent or channel', async () => {
    renderAt('/gateways?new=1')
    await waitFor(() => expect(where()).toBe('/gateways/new'))
    expect(screen.getByRole('heading', { level: 1, name: 'Create gateway' })).toBeInTheDocument()
    await screen.findByTestId('share-api-api-1')
    const tiles = within(screen.getByRole('list', { name: 'Protocol' })).getAllByRole('button').map((b) => b.textContent)
    expect(tiles).toEqual(['MCPAny MCP client', 'UTCPAny UTCP client', 'SkillsSKILL.md for agents'])
    // Nothing picked for you: the protocol is an explicit choice.
    for (const p of ['mcp', 'utcp', 'skills']) expect(screen.getByTestId(`gateway-protocol-${p}`)).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('radio', { name: /^Agent/ })).toBeNull()
    expect(screen.queryByText(/A2A|Slack|Telegram/)).toBeNull()
  })

  it('serves a whole API over MCP: its active tools, named after it, then shows the key and the MCP setups', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.create).mockResolvedValue({
      id: 'gw-9',
      initialApiKey: 'ak_secret_once',
      sharedTools: { associated: 2, skipped: [] },
    } as any)
    vi.mocked(gatewaysApi.getById).mockResolvedValue({ ...SHARED, type: 'mcp', accessScope: 'external_protected' } as any)
    renderAt('/gateways/new')

    await user.click(await screen.findByTestId('gateway-protocol-mcp'))
    expect(screen.getByTestId('gateway-protocol-mcp')).toHaveAttribute('aria-pressed', 'true')
    await user.click(await screen.findByTestId('share-api-api-1'))
    await user.click(screen.getByRole('radio', { name: /^Outside, protected/ }))
    // The draft is part of the API but can't be served; the name follows the API.
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Petstore')
    expect(screen.getByText(/Address: .*\/acme\/petstore$/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create gateway' }))

    await waitFor(() =>
      expect(gatewaysApi.create).toHaveBeenCalledWith({
        name: 'Petstore',
        type: 'mcp',
        kind: 'tool',
        endpoint: '/petstore',
        description: undefined,
        configuration: { transport: 'http' },
        visibility: 'org',
        teamId: null,
        accessScope: 'external_protected',
        accessTeamId: null,
        toolIds: ['t1', 't2'],
      }),
    )
    await waitFor(() => expect(where()).toBe('/gateways/gw-9'))
    expect(await screen.findByTestId('initial-api-key')).toHaveTextContent('ak_secret_once')
    // The snippets carry the key, right away.
    const terminal = await screen.findByTestId('snippet-terminal')
    expect(terminal).toHaveTextContent('claude mcp add petstore --transport http')
    expect(terminal).toHaveTextContent('/acme/petstore --header "x-api-key: ak_secret_once"')
    expect(screen.queryByTestId('key-placeholder-note')).toBeNull()
    const setups = within(screen.getByTestId('connect-snippets'))
    // One setup per kind of client, named by kind, not by product.
    expect(setups.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Command-line assistant', 'Code editor (mcp.json)', 'Desktop assistant', 'Any MCP client'])
    // Only what speaks MCP: this gateway serves no UTCP manual and no skills.
    expect(setups.queryByRole('tab', { name: 'UTCP' })).toBeNull()
    expect(setups.queryByRole('tab', { name: 'Skills' })).toBeNull()
  })

  it('creates a UTCP gateway, opened on the protocol from a link', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.create).mockResolvedValue({ id: 'gw-9' } as any)
    renderAt('/gateways/new?protocol=utcp')
    expect(await screen.findByTestId('gateway-protocol-utcp')).toHaveAttribute('aria-pressed', 'true')
    await user.click(await screen.findByLabelText(/weatherNow/))
    await user.click(screen.getByRole('button', { name: 'Create gateway' }))
    await waitFor(() => expect(gatewaysApi.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'utcp', configuration: { protocol: 'http' }, toolIds: ['t4'] })))
  })

  it('creates a Skills gateway, which has no access key, and shows the install command', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.create).mockResolvedValue({ id: 'gw-9' } as any)
    vi.mocked(gatewaysApi.getById).mockResolvedValue({ ...SHARED, type: 'skills' } as any)
    renderAt('/gateways/new')
    await user.click(await screen.findByTestId('gateway-protocol-skills'))
    await user.click(screen.getByRole('button', { name: /^Advanced/ }))
    expect(screen.getByRole('radio', { name: /^Everyone in the organization/ })).toHaveAttribute('aria-checked', 'true')
    await user.click(await screen.findByLabelText(/weatherNow/))
    await user.click(screen.getByRole('button', { name: 'Create gateway' }))
    await waitFor(() => expect(gatewaysApi.create).toHaveBeenCalledWith(expect.objectContaining({ type: 'skills', configuration: { format: 'skill-md' } })))
    await waitFor(() => expect(where()).toBe('/gateways/gw-9'))
    const skills = await screen.findByTestId('snippet-skills')
    expect(skills).toHaveTextContent('almyty skills install @acme/petstore')
    expect(screen.queryByTestId('key-placeholder-note')).toBeNull()
  })

  it('says which picked tools were not shared, and why', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.create).mockResolvedValue({
      id: 'gw-9',
      initialApiKey: 'ak_secret_once',
      sharedTools: { associated: 1, skipped: [{ toolId: 't4', reason: 'Tool is paused.' }] },
    } as any)
    renderAt('/gateways/new')
    await user.click(await screen.findByTestId('gateway-protocol-mcp'))
    await user.click(await screen.findByLabelText(/weatherNow/))
    // A single tool of an API is found by searching for it.
    await user.type(screen.getByRole('textbox', { name: 'Search APIs and tools' }), 'list')
    await user.click(screen.getByLabelText(/listPets/))
    await user.click(screen.getByRole('button', { name: 'Create gateway' }))

    const skipped = await screen.findByTestId('shared-tools-skipped')
    expect(skipped).toHaveTextContent("1 tool wasn't added")
    expect(skipped).toHaveTextContent('Tool is paused.')
  })

  it('names a single-tool gateway after the tool, in words', async () => {
    const user = userEvent.setup()
    renderAt('/gateways/new')
    await user.click(await screen.findByLabelText(/weatherNow/))
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Weather now')
  })

  it('keeps a draft out of reach', async () => {
    const user = userEvent.setup()
    renderAt('/gateways/new')
    await user.click(await screen.findByTestId('share-api-api-1'))
    await user.click(within(screen.getByTestId('share-picked-api-1')).getByRole('button', { name: /Petstore/ }))
    expect(screen.getByLabelText(/deletePet/)).toBeDisabled()
  })

  it('shows a picked API as one line that opens into its tools, by readable names', async () => {
    const user = userEvent.setup()
    vi.mocked(toolsApi.getAll).mockResolvedValue({
      tools: [
        { id: 'p1', name: 'swagger_petstore_openapi_3_0_place_order', status: 'active', visibility: 'org', api: { id: 'api-p', name: 'Swagger Petstore - OpenAPI 3.0' } },
        { id: 'p2', name: 'swagger_petstore_openapi_3_0_get_pet_by_id', status: 'active', visibility: 'org', operation: { name: 'Find pet by ID', api: { id: 'api-p', name: 'Swagger Petstore - OpenAPI 3.0' } } },
      ],
    } as any)
    renderAt('/gateways/new')
    // Nothing listed before a pick: the API is one tile.
    await user.click(await screen.findByTestId('share-api-api-p'))
    expect(screen.queryByLabelText(/place_order/)).toBeNull()
    const picked = screen.getByTestId('share-picked-api-p')
    expect(picked).toHaveTextContent('2 tools · Choose which')

    await user.click(within(picked).getByRole('button', { name: /Swagger Petstore/ }))
    const placeOrder = screen.getByLabelText(/Place order/)
    expect(placeOrder).toBeChecked()
    expect(screen.getByLabelText(/Find pet by ID/)).toBeChecked()
    // The machine name stays, small and in mono; the API name is not repeated on every row.
    const row = placeOrder.closest('li')!
    expect(within(row).getByText('swagger_petstore_openapi_3_0_place_order')).toHaveClass('font-mono')
    expect(row).not.toHaveTextContent('Swagger Petstore - OpenAPI 3.0')

    await user.click(placeOrder)
    expect(screen.getByTestId('share-api-api-p')).toHaveTextContent('1 of 2 picked')
  })

  it('makes a gateway private when it holds a private tool', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.create).mockResolvedValue({ id: 'gw-9' } as any)
    renderAt('/gateways/new')
    await user.click(await screen.findByTestId('gateway-protocol-mcp'))
    await user.click(await screen.findByLabelText(/myNotes/))
    await user.click(screen.getByRole('button', { name: 'Create gateway' }))
    await waitFor(() =>
      expect(gatewaysApi.create).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private', toolIds: ['t5'] })),
    )
  })

  it('opens with an API already picked from its page', async () => {
    renderAt('/gateways/new?api=api-1')
    await waitFor(() => expect(screen.getByTestId('share-api-api-1')).toHaveAttribute('aria-pressed', 'true'))
  })

  it('refuses a gateway with no protocol or no tools', async () => {
    const user = userEvent.setup()
    renderAt('/gateways/new')
    await screen.findByTestId('share-api-api-1')
    await user.click(screen.getByRole('button', { name: 'Create gateway' }))
    expect(await screen.findByText('Pick a protocol.')).toBeInTheDocument()
    expect(screen.getByText('Pick at least one tool, or an API.')).toBeInTheDocument()
    expect(gatewaysApi.create).not.toHaveBeenCalled()
  })

  it('keeps path and description under Advanced while endpoint access stays visible', async () => {
    const user = userEvent.setup()
    renderAt('/gateways/new')
    await screen.findByTestId('share-api-api-1')
    expect(screen.queryByLabelText(/^Path/)).toBeNull()
    expect(screen.queryByLabelText(/^Description/)).toBeNull()
    await user.click(screen.getByRole('button', { name: /^Advanced/ }))
    expect(screen.getByLabelText(/^Path/)).toBeInTheDocument()
    expect(screen.getByLabelText(/^Description/)).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'Who can use it' })).toBeInTheDocument()
  })
})

describe('a tool gateway, one protocol', () => {
  beforeEach(() => {
    vi.mocked(gatewaysApi.getById).mockResolvedValue(SHARED as any)
  })

  it('leads with the address and the setups of its one protocol', async () => {
    renderAt('/gateways/gw-9')
    const setups = await screen.findByTestId('connect-snippets')
    // No key in hand any more: a placeholder, and where a new one comes from.
    expect(screen.getByTestId('snippet-terminal')).toHaveTextContent('<your-access-key>')
    expect(screen.getByTestId('key-placeholder-note')).toBeInTheDocument()
    expect(within(setups).queryByRole('tab', { name: 'UTCP' })).toBeNull()
    expect(within(setups).queryByRole('tab', { name: 'Skills' })).toBeNull()
    // Keys, scoping, usage and events are on the page, as on every gateway.
    expect(await screen.findByRole('tab', { name: 'Integrations' })).toBeInTheDocument()
    // The count is the tools this gateway exposes, never "of" the org's whole catalogue.
    expect(screen.getByRole('tab', { name: /^Tool scoping/ })).toHaveTextContent(/^Tool scoping \(\d+\)$/)
  })

  it('pauses and resumes with one switch', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.deactivate).mockResolvedValue({} as any)
    renderAt('/gateways/gw-9')
    const toggle = await screen.findByRole('switch', { name: 'Pause' })
    expect(within(screen.getByTestId('gateway-status-switch')).getByText('Live')).toBeInTheDocument()
    await user.click(toggle)
    await waitFor(() => expect(gatewaysApi.deactivate).toHaveBeenCalledWith('gw-9'))
    expect(gatewaysApi.update).not.toHaveBeenCalled()
  })

  it('shows a paused gateway as paused, and resumes it', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.getById).mockResolvedValue({ ...SHARED, status: 'inactive' } as any)
    vi.mocked(gatewaysApi.activate).mockResolvedValue({} as any)
    renderAt('/gateways/gw-9')
    await user.click(await screen.findByRole('switch', { name: 'Resume' }))
    await waitFor(() => expect(gatewaysApi.activate).toHaveBeenCalledWith('gw-9'))
  })
})

describe('gateway detail, edited on its own page', () => {
  it('"Edit gateway" opens /gateways/:id/edit, which saves and returns', async () => {
    const user = userEvent.setup()
    vi.mocked(gatewaysApi.update).mockResolvedValue({} as any)
    renderAt('/gateways/gw-1')

    await user.click(await screen.findByRole('button', { name: /Edit gateway/ }))
    await waitFor(() => expect(where()).toBe('/gateways/gw-1/edit'))
    const form = await screen.findByRole('form', { name: 'Edit gateway' })
    expect(screen.queryByRole('dialog')).toBeNull()

    const name = within(form).getByLabelText(/^Name/)
    await waitFor(() => expect(name).toHaveValue('Petstore'))
    await user.clear(name)
    await user.type(name, 'Petstore v2')
    await user.click(within(form).getByRole('button', { name: 'Save changes' }))

    // The stored scope did not change, so it is not sent.
    await waitFor(() =>
      expect(gatewaysApi.update).toHaveBeenCalledWith('gw-1', {
        name: 'Petstore v2',
        endpoint: '/petstore',
        description: 'Pets',
      }),
    )
    await waitFor(() => expect(where()).toBe('/gateways/gw-1'))
  })

  it('sends an old ?edit=1 link (the list row menu used it) to the edit page', async () => {
    renderAt('/gateways/gw-1?edit=1')
    await waitFor(() => expect(where()).toBe('/gateways/gw-1/edit'))
    expect(await screen.findByRole('form', { name: 'Edit gateway' })).toBeInTheDocument()
  })

  it('refuses an empty name and focuses it', async () => {
    const user = userEvent.setup()
    renderAt('/gateways/gw-1/edit')
    const form = await screen.findByRole('form', { name: 'Edit gateway' })
    const name = within(form).getByLabelText(/^Name/)
    await waitFor(() => expect(name).toHaveValue('Petstore'))
    await user.clear(name)
    await user.click(within(form).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(name).toHaveAttribute('aria-invalid', 'true'))
    await waitFor(() => expect(document.activeElement).toBe(name))
    expect(gatewaysApi.update).not.toHaveBeenCalled()
  })

  it('edits a tool security policy under its row', async () => {
    const user = userEvent.setup()
    vi.mocked(toolsApi.getAll).mockResolvedValue({ tools: [{ id: 't1', name: 'listPets', status: 'active' }] } as any)
    vi.mocked(gatewaysApi.getTools).mockResolvedValue([{ id: 'gt-1', toolId: 't1', securityPolicy: null }] as any)
    vi.mocked(gatewaysApi.updateToolConfig).mockResolvedValue({} as any)
    renderAt('/gateways/gw-1')

    await user.click(await screen.findByText('Custom Tools'))
    await user.click(await screen.findByRole('button', { name: 'Security policy for listPets' }))
    const form = screen.getByRole('form', { name: 'Security policy' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.type(within(form).getByLabelText('Allowed domains'), 'api.pets.com')
    await user.click(within(form).getByRole('button', { name: 'Save policy' }))

    await waitFor(() =>
      expect(gatewaysApi.updateToolConfig).toHaveBeenCalledWith('gw-1', 'gt-1', {
        securityPolicy: { allowedDomains: ['api.pets.com'], requireHttps: false },
      }),
    )
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Security policy' })).toBeNull())
  })
})
