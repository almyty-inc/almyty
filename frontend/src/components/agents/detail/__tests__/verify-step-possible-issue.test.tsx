/**
 * Staging reshoot 2026-12-22: a green "No contradictions found" card held
 * notes saying the answer to (1) must be No, not Yes, under a line saying
 * notes never change the verdict, and the quoted claim read
 * "(1) Full refund: **Yes**" with the asterisks. A check that passed while
 * a checker says the answer is wrong is amber, the notes are just
 * "Checker notes", and a quoted claim reads as prose.
 */
import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'
import { render } from '../../../../test/setup'
import { VerifyStepCard, VerifySummary, CHECK_POSSIBLE_ISSUE, disputedNotes, quotedText } from '../verify-step'
import type { AgentRun, AgentRunStep } from '@/types'

const step = (output: Record<string, unknown>): AgentRunStep => ({ type: 'verify', timestamp: '2026-12-22T22:16:13Z', output } as AgentRunStep)

const disputed = {
  checker: 'Moonshot',
  text: 'The answer to (1) for NW-47790 must be No, not Yes: delivery on 20 November 2026 was 32 days before 22 December 2026.',
  claim: '(1) Full refund: **Yes**',
  why: "the evidence it quotes is not in the request, the tool results or the run's date",
  disputes: true,
}
const remark = { checker: 'DeepSeek', text: 'The reply could mention cleaning out the beans before returning.' }

describe('a check that passed while a checker says the answer is wrong', () => {
  it('is amber, says "Possible issue — check the notes", and drops the pass explanation', () => {
    render(<VerifyStepCard step={step({ verdict: 'pass', reportOnly: true, failures: [], notes: [disputed, remark] })} index={3} />)
    const card = screen.getByTestId('verify-step-3')
    expect(card.className).toMatch(/bg-warning-subtle/)
    expect(card.className).not.toMatch(/bg-success-subtle/)
    expect(card).toHaveTextContent(CHECK_POSSIBLE_ISSUE)
    expect(card).not.toHaveTextContent('No contradictions found')
    expect(screen.queryByTestId('verify-pass-explanation')).toBeNull()
  })

  it('titles the notes "Checker notes" with no claim that notes never change the verdict', () => {
    render(<VerifyStepCard step={step({ verdict: 'pass', reportOnly: true, failures: [], notes: [disputed] })} index={0} />)
    const notes = screen.getByTestId('checker-notes')
    expect(notes).toHaveTextContent('Checker notes')
    expect(notes).not.toHaveTextContent(/Notes never change the verdict/)
    expect(notes).not.toHaveTextContent(/could not show from the tool results/)
  })

  it('quotes the claim without markdown marks', () => {
    render(<VerifyStepCard step={step({ verdict: 'pass', reportOnly: true, failures: [], notes: [disputed] })} index={0} />)
    const notes = screen.getByTestId('checker-notes')
    expect(notes).toHaveTextContent('“(1) Full refund: Yes”:')
    expect(notes.textContent).not.toContain('*')
  })

  it('stays green when the notes are only remarks', () => {
    render(<VerifyStepCard step={step({ verdict: 'pass', reportOnly: true, failures: [], notes: [remark] })} index={1} />)
    const card = screen.getByTestId('verify-step-1')
    expect(card.className).toMatch(/bg-success-subtle/)
    expect(card).toHaveTextContent('No contradictions found')
  })

  it("the run's banner is amber too", () => {
    const run = {
      id: 'r',
      status: 'completed',
      metadata: { verify: { verdict: 'pass' } },
      steps: [step({ verdict: 'pass', reportOnly: true, failures: [], notes: [disputed] })],
    } as unknown as AgentRun
    render(<VerifySummary run={run} />)
    const banner = screen.getByTestId('verify-summary')
    expect(banner.className).toMatch(/bg-warning-subtle/)
    expect(banner).toHaveTextContent(CHECK_POSSIBLE_ISSUE)
    expect(screen.queryByTestId('verify-summary-explanation')).toBeNull()
  })
})

describe('helpers', () => {
  it('a note from an unverified failure (it carries why) disputes the answer, as does one marked so', () => {
    expect(disputedNotes({ notes: [disputed, remark] })).toEqual([disputed])
    expect(disputedNotes({ notes: [{ text: 'x', why: 'the claim it quotes is not in the answer' }] })).toHaveLength(1)
    expect(disputedNotes({ notes: [{ text: 'x', disputes: true }] })).toHaveLength(1)
    expect(disputedNotes(undefined)).toEqual([])
  })

  it('takes markdown out of a quoted claim', () => {
    expect(quotedText('(1) Full refund: **Yes**')).toBe('(1) Full refund: Yes')
    expect(quotedText('1. **Full refund:** **Yes**.')).toBe('1. Full refund: Yes.')
    expect(quotedText('*Correction:* she is `not` entitled')).toBe('Correction: she is not entitled')
  })
})
