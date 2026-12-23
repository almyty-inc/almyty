import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { render } from '../../../test/setup'
import { ApprovalInspector, decisionMessage, rejectedToast, type ApprovalRequest } from '../approval-inspector'
import { approvalsApi } from '../../../lib/api'

vi.mock('../../../lib/api', () => ({ approvalsApi: { list: vi.fn(), approve: vi.fn(), reject: vi.fn() } }))
vi.mock('../../../store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }))

function row(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'ap-1', organizationId: 'o', teamId: null, visibility: 'org', runId: 'run-1', agentId: 'agent-1',
    agentName: 'PR review panel', toolCallId: 'tc-1', reason: 'Post the review', payload: { tool: 'create_review' },
    status: 'pending', decidedBy: null, decidedAt: null, decisionReason: null, expiresAt: null,
    createdAt: '2026-12-23T08:07:00.000Z', ...over,
  }
}

/**
 * Rejecting cancelled the whole run (run 16cf7e67), even when the note said
 * what to do instead. Reject now hands the note back to the agent; stopping
 * the run is its own, explicit action.
 */
describe('reject, or reject and stop the run', () => {
  beforeEach(() => vi.mocked(approvalsApi.reject).mockReset().mockResolvedValue({} as any))

  it('Reject tells the agent and leaves the run going', async () => {
    render(<ApprovalInspector row={row()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(screen.getByText(/carries on without it/)).toBeInTheDocument()
    await userEvent.type(screen.getByRole('textbox'), 'Leave #26 to its own team')
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(approvalsApi.reject).toHaveBeenCalledWith('ap-1', 'Leave #26 to its own team', false))
  })

  it('Reject and stop run sends stopRun', async () => {
    render(<ApprovalInspector row={row()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Reject and stop run' }))
    expect(screen.getByText(/cancelled for good/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Reject and stop run' }))
    await waitFor(() => expect(approvalsApi.reject).toHaveBeenCalledWith('ap-1', undefined, true))
  })

  it('offers no stop for a held call with no run', () => {
    render(<ApprovalInspector row={row({ runId: null })} />)
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject and stop run' })).toBeNull()
  })

  it('says what each rejection does', () => {
    expect(decisionMessage({ payload: null }, 'reject')).not.toMatch(/cancelled/)
    expect(rejectedToast({ runId: 'r' }, false)).toBe('The agent carries on without it.')
    expect(rejectedToast({ runId: 'r' }, true)).toBe('The run was stopped.')
  })
})
