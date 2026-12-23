/**
 * Staging film 2026-12-23: the agent's page kept the amber "Waiting for
 * your approval" banner after the run was approved and running (then
 * completed) again, until a reload. The banner reads the latest run on its
 * own key; the open run's status changes, an approve or a reject, and a
 * waiting run's own polling now move it on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'

import { renderWithProviders } from '@/test/setup'
import { RunsTab } from '@/components/agents/detail/runs-tab'
import { RunFailureBanner } from '@/components/agents/detail/run-failure-banner'
import { ApprovalInspector, type ApprovalRequest } from '@/components/approvals/approval-inspector'
import { agentsApi, approvalsApi } from '@/lib/api'
import type { Agent, AgentRun } from '@/types'
import type { RunLogEvent } from '@/lib/run-stream'

vi.mock('@/lib/api', () => ({
  agentsApi: { listRuns: vi.fn() },
  approvalsApi: { list: vi.fn(async () => []), approve: vi.fn(async () => ({})), reject: vi.fn(async () => ({})) },
  promotedSkillsApi: { promote: vi.fn() },
  api: { get: vi.fn() },
  getApiBaseUrl: () => 'https://api.test',
}))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }))
vi.mock('@/store/organization-selection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/store/organization-selection')>()),
  readCurrentOrgId: () => 'org-1',
}))

const agent = { id: 'agent-1', name: 'Issue triage', mode: 'autonomous', settings: {} } as unknown as Agent

const waitingRun = (over: Partial<AgentRun> = {}): AgentRun => ({
  id: 'run-1', agentId: 'agent-1', organizationId: 'org-1', mode: 'autonomous', status: 'waiting_approval',
  thread: [], workingMemory: {}, currentStep: 1, maxSteps: 20, totalCost: 0.01, totalTokens: 50,
  executionTime: 900, createdAt: '2026-12-23T10:00:00Z', updatedAt: '2026-12-23T10:00:01Z',
  error: 'Waiting for approval: add_label',
  steps: [{ type: 'llm_call', timestamp: 't0', output: 'first look' }],
  headSeq: 4,
  ...over,
})

const sse = (events: RunLogEvent[]) => events.map((e) => `id: ${e.seq}\nevent: run.log\ndata: ${JSON.stringify(e)}\n\n`).join('')

describe('the "Waiting for your approval" banner follows the run', () => {
  beforeEach(() => vi.mocked(agentsApi.listRuns).mockReset())
  afterEach(() => vi.unstubAllGlobals())

  it('goes once the open run is running again, without a reload', async () => {
    let latest: Partial<AgentRun> = waitingRun()
    vi.mocked(agentsApi.listRuns).mockImplementation(async () => ({ runs: [latest] }) as any)
    // The run's stream: approved, the run carries on.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(sse([{ seq: 5, type: 'step_committed', step: 1, payload: { status: 'running', currentStep: 2 } } as any]), { status: 200 }),
      ),
    )
    renderWithProviders(
      <>
        <RunFailureBanner agent={agent} executions={[]} />
        <RunsTab agentId="agent-1" runs={[waitingRun()]} />
      </>,
    )
    expect(await screen.findByTestId('waiting-approval-banner')).toBeInTheDocument()

    latest = waitingRun({ status: 'running', error: null })
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    await waitFor(() => expect(screen.queryByTestId('waiting-approval-banner')).not.toBeInTheDocument())
  })

  it('an approve or a reject refreshes the latest run the banner reads', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const row = {
      id: 'ap-1', organizationId: 'o', teamId: null, visibility: 'org', runId: 'run-1', agentId: 'agent-1',
      agentName: 'Issue triage', toolCallId: 'tc-1', reason: 'Label the issue', payload: { tool: 'add_label' },
      status: 'pending', decidedBy: null, decidedAt: null, decisionReason: null, expiresAt: null,
      createdAt: '2026-12-23T10:00:00.000Z',
    } as ApprovalRequest
    renderWithProviders(<ApprovalInspector row={row} />, { queryClient })
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
    const confirm = screen.queryAllByRole('button', { name: 'Approve' }).at(-1)
    if (confirm) await userEvent.click(confirm)
    await waitFor(() => expect(approvalsApi.approve).toHaveBeenCalled())
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['agent-latest-run', 'agent-1'] }))
  })

  it('keeps asking while the latest run waits, so a decision made elsewhere clears it', async () => {
    let latest: Partial<AgentRun> = waitingRun()
    vi.mocked(agentsApi.listRuns).mockImplementation(async () => ({ runs: [latest] }) as any)
    renderWithProviders(<RunFailureBanner agent={agent} executions={[]} />)
    expect(await screen.findByTestId('waiting-approval-banner')).toBeInTheDocument()
    latest = waitingRun({ status: 'completed', error: null })
    await waitFor(() => expect(screen.queryByTestId('waiting-approval-banner')).not.toBeInTheDocument(), { timeout: 8000 })
  }, 12000)
})
