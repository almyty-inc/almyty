import { describe, it, expect, vi } from 'vitest'
import { screen, within } from '@testing-library/react'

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
    expect(text.textContent).toBe('Hi!\n\nThanks for opening this.')
    expect(text.className).toContain('whitespace-pre-wrap')
    expect(text.className).toContain('text-left')
    expect(text.className).not.toContain('font-mono')
    const owner = screen.getByText('almyty-inc')
    expect(owner.className).toContain('font-mono')
    expect(owner.className).toContain('text-right')
  })
})
