import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'

import { render } from '../../test/setup'
import { StartFromTemplatePage, UNKNOWN_TEMPLATE_PATH } from '../start-from-template'
import { agentsApi } from '@/lib/api'

const ctl = vi.hoisted(() => ({
  templateId: 'ask-me-first',
  search: '',
  navigate: vi.fn(),
  providers: [] as any[],
}))

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: () => ctl.navigate,
    useParams: () => ({ templateId: ctl.templateId }),
    useSearchParams: () => [new URLSearchParams(ctl.search), vi.fn()],
  }
})
vi.mock('@/lib/api', () => ({
  agentsApi: { getTemplates: vi.fn(), createFromTemplate: vi.fn() },
}))
vi.mock('@/lib/analytics', () => ({ captureEvent: vi.fn() }))
vi.mock('@/components/model-picker', async () => {
  const actual = await vi.importActual<typeof import('@/components/model-picker')>('@/components/model-picker')
  return {
    ...actual,
    useProviderList: () => ({ data: ctl.providers, isLoading: false }),
    useModelCards: () => ({ data: [], isLoading: false }),
  }
})

const TEMPLATES = [
  { id: 'ask-me-first', name: 'Ask me first', mode: 'autonomous', needs: [{ kind: 'model', label: 'A model' }] },
]
const STARTER = { id: 'p-starter', name: 'Starter', type: 'anthropic', status: 'active', starter: true, configuration: { model: 'claude-haiku-5-5' } }

describe('StartFromTemplatePage (/start/<id>)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ctl.templateId = 'ask-me-first'
    ctl.search = ''
    ctl.providers = [STARTER]
    ;(agentsApi.getTemplates as any).mockResolvedValue(TEMPLATES)
    ;(agentsApi.createFromTemplate as any).mockResolvedValue({ id: 'agent-9' })
  })

  it('makes the draft on the starter model and opens it in the builder', async () => {
    render(<StartFromTemplatePage />)
    await waitFor(() => expect(ctl.navigate).toHaveBeenCalledWith('/agents/agent-9/edit', { replace: true }))
    expect(agentsApi.createFromTemplate).toHaveBeenCalledTimes(1)
    const [id, models, settings] = (agentsApi.createFromTemplate as any).mock.calls[0]
    expect(id).toBe('ask-me-first')
    expect(models.roles[0]).toMatchObject({ purpose: 'main', providerId: 'p-starter', model: 'claude-haiku-5-5' })
    expect(settings).toEqual({})
  })

  it('passes on what the visitor changed before signing up', async () => {
    ctl.search = 'settings=travelMinutes:60'
    render(<StartFromTemplatePage />)
    await waitFor(() => expect(agentsApi.createFromTemplate).toHaveBeenCalled())
    expect((agentsApi.createFromTemplate as any).mock.calls[0][2]).toEqual({ travelMinutes: 60 })
  })

  it('passes on a try page handoff token for the server to open', async () => {
    const token = 'q1W2e3R4t5Y6u7I8o9P0a1S2d3F4g5H6j7K8l9Z0x1C2v3B4n5M6_-Ab'
    ctl.search = `handoff=${token}`
    render(<StartFromTemplatePage />)
    await waitFor(() => expect(agentsApi.createFromTemplate).toHaveBeenCalled())
    expect((agentsApi.createFromTemplate as any).mock.calls[0][3]).toBe(token)
  })

  it('an id outside the catalog leads to an empty new agent and creates nothing', async () => {
    ctl.templateId = 'not-an-example'
    render(<StartFromTemplatePage />)
    await waitFor(() => expect(ctl.navigate).toHaveBeenCalledWith(UNKNOWN_TEMPLATE_PATH, { replace: true }))
    expect(agentsApi.createFromTemplate).not.toHaveBeenCalled()
  })

  it('a malformed id never reaches the server', async () => {
    ctl.templateId = '../agents'
    render(<StartFromTemplatePage />)
    await waitFor(() => expect(ctl.navigate).toHaveBeenCalledWith(UNKNOWN_TEMPLATE_PATH, { replace: true }))
    expect(agentsApi.getTemplates).not.toHaveBeenCalledWith('../agents')
    expect(agentsApi.createFromTemplate).not.toHaveBeenCalled()
  })

  it('a model the server refuses does not cost the draft: it is made without one', async () => {
    ;(agentsApi.createFromTemplate as any)
      .mockRejectedValueOnce({ response: { status: 400, data: { message: 'not available' } } })
      .mockResolvedValueOnce({ id: 'agent-10' })
    render(<StartFromTemplatePage />)
    await waitFor(() => expect(ctl.navigate).toHaveBeenCalledWith('/agents/agent-10/edit', { replace: true }))
    expect((agentsApi.createFromTemplate as any).mock.calls[1][1]).toBeUndefined()
  })

  it('another failure says so, with a way to try again', async () => {
    ;(agentsApi.createFromTemplate as any).mockRejectedValue({ response: { status: 500, data: { message: 'Server down' } } })
    ctl.providers = []
    render(<StartFromTemplatePage />)
    expect(await screen.findByText(/not ready/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})
