/**
 * Staging film shoot 2026-12-23 (agent "Northwind refund desk"). Run
 * f818950d: three checkers caught "(2) Customer pays nothing for the
 * return – Yes" for a customer in Switzerland; the run view repeated the
 * claim three times, led with the template "the answer says Yes, but the
 * evidence shows it must be No", put the checker's name last, and listed
 * the real dispute among notes about coffee beans. Amazon passed while its
 * notes said the answer must be No. Run 7cbe80b6: the model answered from
 * the search excerpt, every checker said it had not read KB-150, and the
 * check showed green. The Main row of Cost by role named no model, and on
 * a phone the table hid the Cost column.
 */
import { describe, it, expect } from 'vitest'
import { screen, within } from '@testing-library/react'
import { render } from '@/test/setup'
import { VerifyStepCard, VerifySummary, CHECK_POSSIBLE_ISSUE, notesByWeight, unreadLine } from '../verify-step'
import { checkerRows, checkerTally, claimHeading, distinctEvidence, failedClaims } from '../failed-claims'
import { RoleCostTable, roleModels } from '../run-roles'
import type { AgentRun, AgentRunStep } from '@/types'

const RULE = 'the answer says Yes, but the evidence shows it must be No'
const failures = [
  {
    rule: RULE,
    evidence: 'The label is free in the UK, the EU and the US; from any other country it costs £25 (or the same in your currency), which we take off your refund.',
    checker: 'Moonshot',
    claim: '2. **Customer pays nothing for the return – Yes**',
    field: 'answer',
  },
  { rule: RULE, evidence: 'from any other country it costs £25 (or the same in your currency), which we take off your refund.', checker: 'DeepSeek', claim: '2. **Customer pays nothing for the return – Yes**', field: 'answer' },
  {
    rule: RULE,
    evidence:
      'KB-150 body: "The label is free in the UK, the EU and the US; from any other country it costs £25 (or the same in your currency), which we take off your refund." (excerpt: "Return labels are free in the UK, the EU and the US.")',
    checker: 'Mistral',
    claim: '2. **Customer pays nothing for the return – Yes**',
    field: 'answer',
    reason: 'The answer to (2) must be No, not Yes: Switzerland is outside the UK, the EU and the US, so the label costs £25.',
  },
]
const checkers = [
  { checker: 'Moonshot', verdict: 'fail', model: 'kimi-k3.1-pro', cost: 0.031, costs: { USD: 0.031 }, tokens: { input: 2325, output: 2638 } },
  { checker: 'DeepSeek', verdict: 'fail', model: 'deepseek-v4.1-flash:1214', cost: 0.0025, costs: { USD: 0.0025 }, tokens: { input: 2258, output: 1531 } },
  { checker: 'Amazon', verdict: 'pass', model: 'ergo', cost: 0.014, costs: { USD: 0.014 }, tokens: { input: 2350, output: 3508 } },
  { checker: 'Mistral', verdict: 'fail', model: 'mistral-large-4', cost: 0.0077, costs: { USD: 0.0077 }, tokens: { input: 2184, output: 2957 } },
]
const notes = [
  { checker: 'Moonshot', text: "The proposed reply omits KB-150's instruction to clean out the beans and grounds before returning the grinder." },
  {
    checker: 'DeepSeek',
    text: 'the article KB-150 says free labels are only for the UK, the EU and the US; Switzerland is not among them and no article says it counts as the EU region',
    claim: 'Switzerland is part of the EU region for our shipping purposes',
    why: 'it names no value the platform can set against the answer',
    disputes: true,
  },
  {
    checker: 'Amazon',
    text: "The answer to (2) must be No: a return from Switzerland costs £25 or the local equivalent, deducted from Lena Huber's refund.",
    claim: '2. **Customer pays nothing for the return – Yes**',
    why: 'the evidence it quotes is not in the tool results',
    disputes: true,
  },
]
const checkOutput = { verdict: 'fail', reportOnly: true, failures, checkers, notes }
const verifyStep = { type: 'verify', timestamp: '2026-12-23T14:05:30Z', role: { key: 'answer_check', name: 'Answer check', purpose: 'checker', kind: 'model' }, output: checkOutput } as unknown as AgentRunStep
const mainStep = (n: number) =>
  ({ type: 'llm_call', timestamp: `2026-12-23T14:05:0${n}Z`, role: { key: 'main', name: 'Main', purpose: 'main', kind: 'model' }, output: { model: 'gpt-oss:120b' } }) as unknown as AgentRunStep
const run = {
  id: 'f818950d',
  status: 'completed',
  metadata: {
    verify: { verdict: 'fail', reportOnly: true, top: 'correction' },
    roleCosts: {
      main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.001, costs: { USD: 0.001 }, tokens: 4614, calls: 3 },
      answer_check: { name: 'Answer check', purpose: 'checker', kind: 'model', cost: 0.0552, costs: { USD: 0.0552 }, tokens: 19751, calls: 1 },
    },
  },
  steps: [mainStep(1), mainStep(2), verifyStep, mainStep(3)],
} as unknown as AgentRun

describe('the failed claim, once', () => {
  it('names an answered item by number and value', () => {
    expect(claimHeading('2. **Customer pays nothing for the return – Yes**')).toBe('(2) Customer pays nothing for the return: answered Yes')
    expect(claimHeading('(1) Full refund: **No**')).toBe('(1) Full refund: answered No')
    expect(claimHeading('we will send you a prepaid return label at no cost to you')).toBe('“we will send you a prepaid return label at no cost to you”')
  })

  it('groups the three failures under one claim and shows the evidence once', () => {
    const claims = failedClaims(failures)
    expect(claims).toHaveLength(1)
    expect(claims[0].failures).toHaveLength(3)
    expect(claims[0].evidence).toEqual([failures[0].evidence])
  })

  it('keeps evidence that says something else', () => {
    expect(distinctEvidence(['from any other country it costs £25', 'Delivered 12 December 2026', '"from any other country it costs £25."'])).toEqual([
      'from any other country it costs £25',
      'Delivered 12 December 2026',
    ])
  })
})

describe('a row per checker', () => {
  const rows = checkerRows(failedClaims(failures)[0], checkers, notes, true)

  it('lists every checker, name first, with its verdict', () => {
    expect(rows.map((r) => [r.checker, r.verdict])).toEqual([
      ['Moonshot', 'fail'],
      ['DeepSeek', 'fail'],
      ['Mistral', 'fail'],
      ['Amazon', 'pass'],
    ])
  })

  it("leads with a checker's own reason over the template", () => {
    expect(rows.find((r) => r.checker === 'Mistral')!.reason).toMatch(/Switzerland is outside the UK/)
    expect(rows.find((r) => r.checker === 'DeepSeek')!.reason).toMatch(/Switzerland is not among them/)
    expect(rows.find((r) => r.checker === 'Moonshot')!.reason).toBe(RULE)
  })

  it('shows a pass whose own notes dispute the answer as that', () => {
    expect(rows.find((r) => r.checker === 'Amazon')!.reason).toMatch(/^The answer to \(2\) must be No.*\(not counted: the evidence it quotes is not in the tool results\)$/)
  })

  it('counts the panel', () => {
    expect(checkerTally(checkers)).toBe('3 of 4 checkers found an error')
    expect(checkerTally([...checkers, { checker: 'code check', verdict: 'fail' }])).toBe('3 of 4 checkers found an error')
  })
})

describe('the run banner of a failed check', () => {
  it('shows the claim once, the tally, and a row per checker', () => {
    render(<VerifySummary run={run} />)
    const banner = screen.getByTestId('verify-summary')
    expect(banner).toHaveTextContent('Errors found')
    expect(within(banner).getByTestId('verify-tally')).toHaveTextContent('3 of 4 checkers found an error')
    expect(within(banner).getAllByTestId('verify-claim-heading').map((h) => h.textContent)).toEqual(['(2) Customer pays nothing for the return: answered Yes'])
    const rows = within(banner).getAllByTestId('verify-checker-row')
    expect(rows).toHaveLength(4)
    expect(rows[0]).toHaveTextContent(/^Moonshot\s*fail/)
    expect(rows[3]).toHaveTextContent(/^Amazon\s*pass/)
    expect(within(banner).getAllByText(/^Evidence:/)).toHaveLength(1)
    expect(screen.queryByTestId('verify-summary-reason')).toBeNull()
  })

  it('the verify step groups the same way', () => {
    render(<VerifyStepCard step={verifyStep} index={4} />)
    const findings = screen.getByTestId('verify-findings')
    expect(within(findings).getAllByTestId('verify-claim')).toHaveLength(1)
    expect(within(findings).getAllByTestId('verify-checker-row')).toHaveLength(4)
  })
})

describe('Checker notes: disputes first', () => {
  it('orders disputes, then unread sources, then remarks, each in its order', () => {
    const ordered = notesByWeight([
      { checker: 'A', text: 'beans' },
      { checker: 'B', text: 'not read', unread: 'KB-150' },
      { checker: 'C', text: 'must be No', disputes: true },
      { checker: 'D', text: 'reply to this email' },
    ])
    expect(ordered.map((n) => n.checker)).toEqual(['C', 'B', 'A', 'D'])
  })

  it('on the step', () => {
    render(<VerifyStepCard step={verifyStep} index={4} />)
    const items = within(screen.getByTestId('checker-notes')).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Switzerland is not among them')
    expect(items[items.length - 1]).toHaveTextContent('clean out the beans')
  })
})

describe('a check that passed on an answer written from the excerpt (run 7cbe80b6)', () => {
  const unreadNotes = [
    { checker: 'Moonshot', text: 'The agent relied on the KB-150 search excerpt without retrieving or reading the full article as instructed.', unread: 'KB-150' },
    { checker: 'DeepSeek', text: 'Only the search excerpt of KB-150 was available.', unread: 'KB-150' },
    { checker: 'Amazon', text: 'The output relies on the KB-150 search excerpt, with no evidence that the full article was read.', unread: 'KB-150' },
    { checker: 'Mistral', text: 'KB-155 was correctly not applied.' },
  ]
  const passed = { verdict: 'pass', reportOnly: true, failures: [], notes: unreadNotes }

  it('names what was not read and who said so', () => {
    expect(unreadLine(passed)).toBe('The answer was written without reading KB-150 in full (noted by Moonshot, DeepSeek and Amazon).')
  })

  it('is amber "Possible issue" on the step and the banner, not a fail', () => {
    render(<VerifyStepCard step={{ type: 'verify', timestamp: '2026-12-23T13:00:00Z', output: passed } as AgentRunStep} index={2} />)
    expect(screen.getByTestId('verify-step-2').className).toMatch(/bg-warning-subtle/)
    expect(screen.getByTestId('verify-step-2')).toHaveTextContent(CHECK_POSSIBLE_ISSUE)
    expect(screen.getByTestId('verify-unread')).toHaveTextContent('without reading KB-150 in full')
  })

  it('the banner says the same', () => {
    const r = { status: 'completed', metadata: { verify: { verdict: 'pass', reportOnly: true } }, steps: [{ type: 'verify', output: passed }] } as unknown as AgentRun
    render(<VerifySummary run={r} />)
    const banner = screen.getByTestId('verify-summary')
    expect(banner.className).toMatch(/bg-warning-subtle/)
    expect(banner).toHaveTextContent(CHECK_POSSIBLE_ISSUE)
    expect(screen.getByTestId('verify-summary-reason')).toHaveTextContent('The answer was written without reading KB-150 in full')
  })
})

describe('Cost by role', () => {
  it('names the model of the Main row from its steps', () => {
    expect(roleModels(run)).toEqual({ main: 'gpt-oss:120b' })
    render(<RoleCostTable run={run} />)
    expect(within(screen.getByTestId('role-cost-main')).getByTestId('role-cost-model')).toHaveTextContent('gpt-oss:120b')
  })

  it('leaves Purpose and Tokens out on a phone so Cost fits', () => {
    render(<RoleCostTable run={run} />)
    const table = screen.getByTestId('role-costs')
    expect(within(table).getByRole('columnheader', { name: 'Tokens' }).className).toMatch(/hidden sm:table-cell/)
    expect(within(table).getByRole('columnheader', { name: 'Purpose' }).className).toMatch(/hidden sm:table-cell/)
    expect(within(table).getByRole('columnheader', { name: 'Cost' }).className).not.toMatch(/hidden/)
    expect(within(table).getByRole('columnheader', { name: 'Calls' }).className).not.toMatch(/hidden/)
  })
})
