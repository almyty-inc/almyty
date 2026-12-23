import { describe, it, expect, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { render } from '../../../test/setup'
import { ApprovalInspector, type ApprovalRequest } from '../approval-inspector'

vi.mock('../../../lib/api', () => ({ approvalsApi: { list: vi.fn(), approve: vi.fn(), reject: vi.fn() } }))
vi.mock('../../../store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }) }))

function row(payload: Record<string, any>): ApprovalRequest {
  return {
    id: 'ap-1',
    organizationId: 'o',
    teamId: null,
    visibility: 'org',
    runId: 'run-1',
    agentId: 'agent-1',
    agentName: 'Issue triage',
    toolCallId: 'tc-1',
    reason: 'Post two replies',
    payload,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    decisionReason: null,
    expiresAt: null,
    createdAt: '2026-12-22T10:00:00.000Z',
  }
}

/**
 * A request_approval with a list of drafted comments read as one blob
 * ("…bot 1, Thanks…bot 2"), and a comment body sat right-aligned in
 * monospace. A list of objects is now a numbered list of items, and text is
 * left-aligned in the normal font with its line breaks.
 */
describe('the approval inspector, what it will do', () => {
  it('shows a list of objects as items, each with its own fields', () => {
    render(
      <ApprovalInspector
        row={row({
          tool: 'request_approval',
          comments: [
            { issue: 1, body: 'Thanks for the report, a fix is on the way. -- the bot 1' },
            { issue: 2, body: 'Thanks, we could not reproduce this yet. -- the bot 2' },
          ],
        })}
      />,
    )
    const list = screen.getByTestId('approval-detail-list')
    expect(list).toHaveTextContent('Comments (2 items)')
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]).getByText('Issue')).toBeInTheDocument()
    expect(within(items[0]).getByText('1')).toBeInTheDocument()
    expect(within(items[1]).getByText('Thanks, we could not reproduce this yet. -- the bot 2')).toBeInTheDocument()
    expect(screen.getByTestId('approval-action-preview')).not.toHaveTextContent('bot 1, Thanks')
  })

  it('shows long and multi-line text left-aligned in the normal font, and short ids compact on the right', () => {
    render(<ApprovalInspector row={row({ tool: 'create_comment', parameters: { owner: 'almyty-inc', issue_number: 3, body: 'Hi!\n\nThanks for opening this.' } })} />)
    const text = screen.getByTestId('approval-detail-text')
    expect(text.textContent).toContain('Thanks for opening this.')
    expect(text.className).toContain('text-left')
    expect(text.className).not.toContain('font-mono')
    const owner = screen.getByText('almyty-inc')
    expect(owner.className).toContain('font-mono')
    expect(owner.className).toContain('text-right')
  })

  it('renders the markdown an agent wrote in a long value and in its reason, with raw HTML skipped', async () => {
    const body = '## Review of PR #1478\n\n**Severity: high** in `src/db.ts`:\n\n- the query joins user input\n- no test covers it\n\n<img src=x onerror="alert(1)">'
    render(<ApprovalInspector row={{ ...row({ tool: 'create_review', parameters: { pull_number: 1478, body } }), reason: 'Post the **review** on `#1478`?' }} />)
    const text = screen.getByTestId('approval-detail-text')
    await waitFor(() => expect(text.querySelector('strong')).not.toBeNull())
    expect(text.querySelector('strong')!.textContent).toBe('Severity: high')
    expect(text.querySelector('code')!.textContent).toBe('src/db.ts')
    expect(text.querySelectorAll('li')).toHaveLength(2)
    expect(text.textContent).not.toContain('**')
    expect(text.textContent).not.toContain('`')
    expect(text.querySelector('img')).toBeNull()
    const reason = screen.getByTestId('approval-reason')
    await waitFor(() => expect(reason.querySelector('strong')?.textContent).toBe('review'))
    expect(reason.textContent).toBe('Post the review on #1478?')
  })
})

/**
 * Staging 2026-12-22: on a 16:9 screen the Approve button, and then the
 * confirming Approve, were below the fold. The buttons and the one confirm
 * step sit in a bar that sticks to the bottom of the view.
 */
describe('the approval inspector, deciding', () => {
  it('keeps Approve and its one confirm step in a bar stuck to the bottom of the view', async () => {
    const user = userEvent.setup()
    const { approvalsApi } = await import('../../../lib/api')
    vi.mocked(approvalsApi.approve).mockResolvedValue({} as any)
    render(<ApprovalInspector row={row({ tool: 'send_email', to: 'a@b.example', subject: 'Hi', body: 'x\n'.repeat(80) })} />)
    const bar = screen.getByTestId('approval-actions')
    expect(bar.className).toMatch(/sticky bottom-0/)
    // A section that hides its overflow would be the box the bar sticks to, not the view.
    expect(screen.getByRole('region', { name: 'Review the action' }).className).not.toMatch(/overflow-hidden/)
    await user.click(within(bar).getByRole('button', { name: 'Approve' }))
    // The confirm step is in the same bar: one more click, no scrolling.
    const confirm = within(bar).getByRole('form', { name: 'Approve this action' })
    await user.click(within(confirm).getByRole('button', { name: 'Approve' }))
    expect(approvalsApi.approve).toHaveBeenCalledWith('ap-1', undefined)
  })
})
