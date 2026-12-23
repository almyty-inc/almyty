import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'
import { render } from '../../../../test/setup'
import { UnverifiedNote, VerifyStepCard, VerifySummary } from '../verify-step'
import type { AgentRun, AgentRunStep } from '@/types'

const step = (over: Partial<AgentRunStep>): AgentRunStep =>
  ({ type: 'verify', timestamp: '2026-06-24T00:00:00Z', ...over } as AgentRunStep)

const run = (metadata: any): AgentRun => ({ metadata } as AgentRun)

describe('VerifyStepCard', () => {
  it('renders a passing gate verdict as "No contradictions found", with what that means', () => {
    render(<VerifyStepCard step={step({ output: { verdict: 'pass', failures: [] } })} index={0} />)
    expect(screen.getByText('No contradictions found')).toBeInTheDocument()
    expect(screen.getByTestId('verify-pass-explanation')).toHaveTextContent(/found no mismatch\. It can't confirm everything the answer says\./)
    expect(screen.getByText('blocking')).toBeInTheDocument()
  })

  it('renders a failed gate revision with its failures', () => {
    render(
      <VerifyStepCard
        step={step({
          output: {
            verdict: 'fail',
            revision: 2,
            failures: [{ rule: 'missing total', evidence: 'no sum line', checker: 'c1' }],
          },
        })}
        index={1}
      />,
    )
    expect(screen.getByText('Errors found')).toBeInTheDocument()
    expect(screen.queryByTestId('verify-pass-explanation')).not.toBeInTheDocument()
    expect(screen.getByText('revision 2')).toBeInTheDocument()
    expect(screen.getByText(/missing total/)).toBeInTheDocument()
    expect(screen.getByText(/no sum line/)).toBeInTheDocument()
  })

  it('renders an advisory mid-run check', () => {
    render(
      <VerifyStepCard
        step={step({ input: { mode: 'mid_loop' }, output: { verdict: 'fail', advisory: true, failures: [] } })}
        index={2}
      />,
    )
    expect(screen.getByText('Flagged issues (advisory)')).toBeInTheDocument()
    expect(screen.getByText('mid-run')).toBeInTheDocument()
  })
})

describe('VerifySummary', () => {
  it('renders nothing without a verify verdict', () => {
    const { container } = render(<VerifySummary run={run(undefined)} />)
    expect(container).toBeEmptyDOMElement()
  })

  // A pass is no mismatch with the tool results, not a correct answer.
  it('renders a passing verdict as "No contradictions found", with what that means', () => {
    render(<VerifySummary run={run({ verify: { verdict: 'pass', revisions: 0 } })} />)
    expect(screen.getByText('No contradictions found')).toBeInTheDocument()
    expect(screen.getByTestId('verify-summary-explanation')).toHaveTextContent(
      "The check compared the answer's names, dates, versions, ids, counts and labels with what the tools returned and found no mismatch. It can't confirm everything the answer says.",
    )
    expect(document.body).not.toHaveTextContent(/passed|verified|correct/i)
  })

  it('renders a failed verdict with revisions and exhausted budget', () => {
    render(<VerifySummary run={run({ verify: { verdict: 'fail', revisions: 2, exhausted: true } })} />)
    expect(screen.getByText('Errors found')).toBeInTheDocument()
    expect(screen.queryByTestId('verify-summary-explanation')).not.toBeInTheDocument()
    expect(screen.getByText(/2 revisions/)).toBeInTheDocument()
    expect(screen.getByText(/budget exhausted/)).toBeInTheDocument()
  })
})

// Run b9803830: no checker gave a verdict (each reply was cut off), and the
// run view said "the checkers still found problems" and showed the internal
// code. A check that could not be done says so, in plain words.
describe('a check no checker could give a verdict on', () => {
  const unchecked = {
    status: 'completed',
    metadata: { verify: { verdict: 'fail', revisions: 0, exhausted: false, unavailable: true, reason: 'the checker could not give a verdict' } },
  } as unknown as AgentRun

  it('says the check could not be done, not that errors were found', () => {
    render(<VerifySummary run={unchecked} />)
    expect(screen.getByText('Not checked')).toBeInTheDocument()
    expect(screen.queryByText('Errors found')).not.toBeInTheDocument()
  })

  it('marks the answer as not checked', () => {
    render(<UnverifiedNote run={unchecked} />)
    const note = screen.getByTestId('unverified-note')
    expect(note).toHaveTextContent('Not checked: the check could not be done')
    expect(note).not.toHaveTextContent(/found problems|Errors found/)
    expect(note).not.toHaveTextContent(/verification_unavailable/)
  })

  it('keeps the "errors found" line for an answer the checkers did fail', () => {
    render(<UnverifiedNote run={{ status: 'completed', metadata: { verify: { verdict: 'fail', exhausted: true } } }} />)
    expect(screen.getByTestId('unverified-note')).toHaveTextContent(/^Errors found: .*don't match what the tools returned/)
  })

  // By default the check only reports: no revision ran, so the line must
  // not say the revisions ran out.
  it('marks a reported (not revised) failed check without talking about revisions', () => {
    const reported = { status: 'completed', metadata: { verify: { verdict: 'fail', revisions: 0, exhausted: false, reportOnly: true } } }
    render(
      <>
        <UnverifiedNote run={reported} />
        <VerifySummary run={reported as unknown as AgentRun} />
      </>,
    )
    expect(screen.getByTestId('unverified-note')).toHaveTextContent("Errors found: the check found things in this answer that don't match what the tools returned.")
    expect(document.body).not.toHaveTextContent(/revisions ran out|budget exhausted/)
  })

  it('reads a report-only last check as an unverified answer when the run recorded no verdict', () => {
    const run = {
      status: 'completed',
      steps: [{ type: 'verify', output: { verdict: 'fail', reportOnly: true, exhausted: false, failures: [{ rule: 'wrong total' }] } }],
    }
    render(<UnverifiedNote run={run} compact />)
    expect(screen.getByTestId('unverified-badge')).toHaveTextContent('Errors found')
  })

  it('shows on the step why each checker gave no verdict', () => {
    render(
      <VerifyStepCard
        step={step({
          output: {
            verdict: 'fail',
            unavailable: true,
            failures: [{ rule: 'the checker could not give a verdict', checker: 'verify', code: 'verification_unavailable' }],
            checkers: [{ checker: 'checker_1', verdict: 'error', error: "the checker's reply was cut off at its output limit (4096 tokens) before it gave a verdict" }],
          },
        })}
        index={0}
      />,
    )
    expect(screen.getByText('Not checked: no checker gave a verdict')).toBeInTheDocument()
    expect(screen.getByTestId('verify-checker-notes')).toHaveTextContent(/checker_1: the checker's reply was cut off at its output limit/)
    expect(screen.queryByText('Errors found')).not.toBeInTheDocument()
  })
})

// The runs list said "Not verified" and the run view "Verification failed"
// for the same run. One plain wording everywhere, as on the answer itself.
describe('one wording for a check', () => {
  const failed = {
    status: 'completed',
    metadata: { verify: { verdict: 'fail', revisions: 2, exhausted: true, reason: 'Paper not found in the tool results for the query' } },
  } as unknown as AgentRun

  it('the runs list badge, the answer note and the run banner all say "Errors found"', () => {
    render(
      <>
        <UnverifiedNote run={failed} compact />
        <UnverifiedNote run={failed} />
        <VerifySummary run={failed} />
      </>,
    )
    expect(screen.getByTestId('unverified-badge')).toHaveTextContent('Errors found')
    expect(screen.getByTestId('unverified-note')).toHaveTextContent(/^Errors found: /)
    expect(screen.getByTestId('verify-summary')).toHaveTextContent('Errors found')
    expect(document.body).not.toHaveTextContent(/Not verified|Verification failed|Failed verification/)
  })

  it('the banner shows the first reason', () => {
    render(<VerifySummary run={failed} />)
    expect(screen.getByTestId('verify-summary-reason')).toHaveTextContent('Paper not found in the tool results for the query')
  })

  it('the banner falls back to the last check\'s first failure', () => {
    const run = {
      status: 'completed',
      steps: [{ type: 'verify', input: { mode: 'patch' }, output: { verdict: 'fail', exhausted: true, failures: [{ rule: '' }, { rule: 'Version mismatch for lodash' }] } }],
    } as unknown as AgentRun
    render(<VerifySummary run={run} />)
    expect(screen.getByTestId('verify-summary-reason')).toHaveTextContent('Version mismatch for lodash')
  })

  it('a check that could not be done says "Not checked" everywhere', () => {
    const unchecked = { status: 'completed', metadata: { verify: { verdict: 'fail', unavailable: true } } } as unknown as AgentRun
    render(
      <>
        <UnverifiedNote run={unchecked} compact />
        <VerifySummary run={unchecked} />
      </>,
    )
    expect(screen.getByTestId('unverified-badge')).toHaveTextContent('Not checked')
    expect(screen.getByTestId('verify-summary')).toHaveTextContent('Not checked')
  })
})

describe('a verify card shows what the checker read', () => {
  it('shows its input tokens', () => {
    render(<VerifyStepCard step={step({ cost: 0.0151, tokens: { input: 48213, output: 412 }, output: { verdict: 'fail', failures: [] } })} index={0} />)
    expect(screen.getByTestId('verify-input-tokens')).toHaveTextContent('48,213 tokens read')
  })
})
/**
 * Reshoot on v0.2.70: Try it's note said the answer didn't match "what the
 * tools returned" while the top failure was a self-contradiction, and the
 * header badge was amber beside a red card for the same verdict.
 */
describe('the note says what the strongest failure is', () => {
  const checked = (failures: any[], metadata: any = { verify: { verdict: 'fail', reportOnly: true } }) => ({
    status: 'completed',
    metadata,
    steps: [{ type: 'verify', output: { verdict: 'fail', reportOnly: true, failures } }],
  })
  const contradiction = { rule: 'the answer contradicts itself: it answers "Full refund" both Yes and No', checker: 'code check', code: 'self_contradiction', field: 'answer' }
  const correction = { rule: 'the answer says Yes, but the evidence shows it must be No', checker: 'Moonshot', field: 'answer' }
  const mismatch = { rule: 'the answer gives DOI 10.1/x, but the tool results say 10.1/y', checker: 'Moonshot', field: 'DOI' }

  it.each([
    ['a self-contradiction', [contradiction, correction], 'the answer contradicts itself'],
    ['a correction by a checker', [correction, mismatch], 'a checker showed where the answer must be corrected'],
    ['a mismatch with the tool results', [mismatch], "don't match what the tools returned"],
  ])('%s', (_kind, failures, words) => {
    render(<UnverifiedNote run={checked(failures)} />)
    expect(screen.getByTestId('unverified-note')).toHaveTextContent(words)
  })

  it('reads the kind the run recorded before the steps', () => {
    render(<UnverifiedNote run={checked([mismatch], { verify: { verdict: 'fail', top: 'self_contradiction' } })} />)
    expect(screen.getByTestId('unverified-note')).toHaveTextContent('the answer contradicts itself')
  })
})

describe('one color for a verdict everywhere', () => {
  const failed = {
    status: 'completed',
    metadata: { verify: { verdict: 'fail', reportOnly: true, reason: 'the answer contradicts itself' } },
    steps: [{ type: 'verify', output: { verdict: 'fail', reportOnly: true, failures: [{ rule: 'the answer contradicts itself', code: 'self_contradiction' }] } }],
  } as any
  const unchecked = {
    status: 'completed',
    metadata: { verify: { verdict: 'fail', unavailable: true } },
    steps: [{ type: 'verify', output: { verdict: 'fail', unavailable: true, failures: [] } }],
  } as any

  it('a failed check is red on the header badge, the banner, the card and the Try it note', () => {
    render(
      <>
        <UnverifiedNote run={failed} compact />
        <UnverifiedNote run={failed} />
        <VerifySummary run={failed} />
        <VerifyStepCard step={step(failed.steps[0])} index={0} />
      </>,
    )
    expect(screen.getByTestId('unverified-badge').className).toMatch(/text-danger/)
    expect(screen.getByTestId('unverified-note').className).toMatch(/border-danger-border/)
    expect(screen.getByTestId('verify-summary').className).toMatch(/border-danger-border/)
    expect(screen.getByTestId('verify-step-0').className).toMatch(/border-danger-border/)
    for (const id of ['unverified-badge', 'unverified-note', 'verify-summary', 'verify-step-0']) {
      expect(screen.getByTestId(id).className).not.toMatch(/warning/)
    }
  })

  it('a check nobody could make is amber on all of them', () => {
    render(
      <>
        <UnverifiedNote run={unchecked} compact />
        <UnverifiedNote run={unchecked} />
        <VerifySummary run={unchecked} />
        <VerifyStepCard step={step(unchecked.steps[0])} index={0} />
      </>,
    )
    for (const id of ['unverified-badge', 'unverified-note', 'verify-summary', 'verify-step-0']) {
      expect(screen.getByTestId(id).className).toMatch(/warning/)
      expect(screen.getByTestId(id).className).not.toMatch(/danger/)
    }
  })
})