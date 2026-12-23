/**
 * The builder on a 360x640 phone: the sticky header, toolbar and mode switch
 * took ~435px and left the autonomous form a ~50px strip to scroll in. Below
 * md the page now grows with the form and scrolls as one, and the toolbar is
 * not sticky there. jsdom applies no CSS, so these read the classes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { renderWithProviders } from '@/test/setup'
import { AgentBuilderPage, BUILDER_FORM_HEIGHT } from '../agent-builder'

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
  llmProvidersApi: { getAll: vi.fn().mockResolvedValue([]) },
  toolsApi: { getAll: vi.fn().mockResolvedValue([]) },
  organizationsApi: { getTeams: vi.fn().mockResolvedValue([]) },
}))

vi.mock('@/store/organization', () => ({
  useOrganizationStore: (selector?: (s: any) => unknown) => {
    const state = { currentOrganization: { id: 'org-1', name: 'Acme', settings: {} } }
    return selector ? selector(state) : state
  },
}))

vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/components/agents/builder/canvas-area', () => ({ CanvasArea: () => <div data-testid="canvas" /> }))
vi.mock('@/components/agents/builder/test-panel', () => ({ TestPanel: () => null }))
vi.mock('@/lib/analytics', () => ({ captureEvent: vi.fn() }))


describe('the builder on a small phone', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete params.id
  })

  it('lets an autonomous agent’s page grow and scroll as one below md, fixed to the screen from md up', async () => {
    renderWithProviders(<AgentBuilderPage />)
    const toolbar = await screen.findByTestId('builder-toolbar')
    const page = toolbar.parentElement!
    expect(BUILDER_FORM_HEIGHT.split(' ')).toEqual(['min-h-[calc(100dvh-64px)]', 'md:h-[calc(100vh-64px)]'])
    expect(page.className).toContain(BUILDER_FORM_HEIGHT)
    expect(page.className.split(/\s+/)).not.toContain('h-[calc(100vh-64px)]')
  })

  it('keeps the workflow canvas at a fixed height', async () => {
    const user = userEvent.setup()
    renderWithProviders(<AgentBuilderPage />)
    await user.click(await screen.findByRole('button', { name: 'Workflow' }))
    const page = screen.getByTestId('builder-toolbar').parentElement!
    expect(page.className.split(/\s+/)).toContain('h-[calc(100vh-64px)]')
  })

  it('does not pin the toolbar below md, and keeps it compact there', async () => {
    renderWithProviders(<AgentBuilderPage />)
    const classes = (await screen.findByTestId('builder-toolbar')).className.split(/\s+/)
    expect(classes).not.toContain('sticky')
    expect(classes).toEqual(expect.arrayContaining(['md:sticky', 'md:top-0', 'py-1', 'sm:py-2']))
    for (const mode of ['Workflow', 'Autonomous']) {
      expect(screen.getByRole('button', { name: mode }).className.split(/\s+/)).toEqual(expect.arrayContaining(['h-7', 'sm:h-8']))
    }
  })
})
