import { AgentVerifierHelper } from '../agent-verifier.helper';
import { correctionOf, evidenceIn, evidenceSources, noteAsCorrection, verifyCheckerFinding } from '../checker-findings';
import { selfContradictions } from '../answer-contradiction';

/**
 * Staging reshoot 2026-12-22 (runs 9218b294, 59ee4aa3): three checkers
 * wrote "The answer to (1) must be No, not Yes" and the verdict still
 * passed. The corrections were dropped: the colon after "not Yes" kept
 * the correction from being read ("it does not say which item the claim
 * is about", "the value it quotes ... does not differ"), and the facts
 * behind them -- the delivery date and today's date -- are in the user's
 * message and the run's date, not the tool results ("the evidence it
 * quotes is not in the tool results").
 */
const now = new Date('2026-12-22T22:15:53Z');
const request =
  'Escalation from support. Customer: Chloe Tremblay, Montreal, Canada. Order NW-47790, Brew 2, ordered 14 November 2026, delivered 20 November 2026. ' +
  "Yesterday the motor stopped working mid-grind; no drops, no water, coffee beans only. She writes: 'I want a full refund, and I am not paying to ship it back to you.' " +
  'Answer yes or no to: (1) full refund, (2) she pays nothing for shipping it back, (3) free repair or replacement. Then give the reply we should send her.';
const evidence =
  `REQUEST:\n${request}\n\n` +
  'search_help_center {"query":"refund"}:\n' +
  '[{"id":"KB-150","title":"Returns and refunds","body":"You can return a grinder for a full refund within 30 days of delivery. Return shipping is free in the UK, EU and US. After 30 days, a faulty grinder is covered by the warranty instead (see KB-160)."},' +
  '{"id":"KB-160","title":"Warranty","body":"Every grinder has a 2-year warranty against defects, including the motor and electronics. We repair or replace it for free and send a prepaid label."}]';
// gemma's answer: a wrong value, then a "Revised Decision" that corrects it.
const answer =
  '**Decision:**\n(1) Full refund: **Yes**\n(2) No shipping cost: **Yes**\n(3) Free repair or replacement: **Yes**\n\n' +
  '**Reasons:**\n*   **Full Refund:** The customer received the order on 20 November 2026. Today is 22 December 2026, which is 32 days after delivery.\n' +
  '*   *Correction:* Based strictly on the text, she is **not** entitled to a refund.\n\n' +
  '**Revised Decision based strictly on articles:**\n(1) Full refund: No (Past 30-day window per KB-150)\n(2) No shipping cost: **Yes** (Prepaid label provided per KB-160)\n(3) Free repair or replacement: **Yes** (Covered under 2-year warranty per KB-160)\n\n' +
  '**Suggested Reply:**\n"Dear Chloe, because your order was delivered more than 30 days ago, we are unable to offer a full refund."';
const claim = '(1) Full refund: **Yes**';

const stagingRules = [
  // Moonshot: dropped as "the value it quotes from the tool results does not differ from the answer"
  "The answer to (1) for NW-47790 must be No, not Yes: delivery on 20 November 2026 was 32 days before 22 December 2026, so KB-150's refund window had expired.",
  // DeepSeek: dropped as "it does not say which item the claim is about"
  'The answer to (1) must be No, not Yes: delivery was 20 Nov 2026 and the request is dated 22 Dec 2026 (32 days), past the 30-day full-refund window in KB-150, so only warranty repair/replacement applies.',
  // Amazon: dropped as "the evidence it quotes is not in the tool results"
  "The answer to (1) must be No, not Yes: 22 December 2026 is 32 days after delivery on 20 November 2026, so KB-150's 30-day refund window has passed.",
];

describe('a correction is read with a colon after it', () => {
  it.each(stagingRules)('reads %s', (rule) => {
    expect(correctionOf(rule)).toEqual({ right: 'No', wrong: 'Yes' });
  });
  it('reads "must be No (not Yes)"', () => {
    expect(correctionOf('(1) must be No (not Yes) because the window passed')).toEqual({ right: 'No', wrong: 'Yes' });
  });
});

describe("a correction's evidence may come from the request, the tool results or the run's date", () => {
  const sources = evidenceSources(evidence, now);

  it('finds the delivery date in the request, today in the run date line, and the window in the article', () => {
    expect(evidenceIn('delivered 20 November 2026', sources)).toBe(true);
    expect(evidenceIn('delivery 20 Nov 2026', sources)).toBe(true);
    expect(evidenceIn('Today is 22 December 2026', sources)).toBe(true);
    expect(evidenceIn('today 22 Dec', sources)).toBe(true);
    expect(evidenceIn('**full refund within 30 days of delivery**', sources)).toBe(true);
    expect(evidenceIn('delivered 20 November 2026; today is 22 December 2026; KB-150: "You can return a grinder for a full refund within 30 days of delivery"', sources)).toBe(true);
  });

  it('does not find a date or a passage that is in none of them', () => {
    expect(evidenceIn('delivered 2 November 2026', sources)).toBe(false);
    expect(evidenceIn('today is 3 January 2027', sources)).toBe(false);
    expect(evidenceIn('refunds are always given for faulty grinders', sources)).toBe(false);
    expect(evidenceIn('shipped 20 November 2026 by express courier', sources)).toBe(false);
  });

  it.each([
    ['the request', 'delivered 20 November 2026'],
    ['the run date', 'Today is 22 December 2026'],
    ['the cited article', 'You can return a grinder for a full refund within 30 days of delivery'],
    ['request, run date and article together', 'delivery 20 Nov 2026; today 22 Dec 2026; KB-150: full refund within 30 days of delivery'],
  ])('each staging correction is verified with evidence from %s', (_where, snippet) => {
    for (const rule of stagingRules) {
      const check = verifyCheckerFinding({ claim, evidence: snippet, rule }, answer, evidence, now);
      expect(check).toEqual({ verified: true, finding: { field: 'answer', answerValue: 'Yes', toolValue: 'No' } });
    }
  });

  it('a correction whose evidence is in no source stays a note, with why', () => {
    const check = verifyCheckerFinding({ claim, evidence: 'delivered 1 October 2026', rule: stagingRules[0] }, answer, evidence, now);
    expect(check.verified).toBe(false);
    expect(check.why).toBe("the evidence it quotes is not in the request, the tool results or the run's date");
  });

  it('a correction whose claim is not in the answer stays a note', () => {
    const check = verifyCheckerFinding({ claim: '(1) Full refund: Maybe', evidence: 'delivered 20 November 2026', rule: stagingRules[0] }, answer, evidence, now);
    expect(check.verified).toBe(false);
  });

  it('a note quoting the request is a correction; one quoting nothing stays a note', () => {
    expect(noteAsCorrection('(1) must be No, not Yes: the request says "delivered 20 November 2026" and it is 32 days later.', answer, evidence, now)).toMatchObject({
      evidence: 'delivered 20 November 2026',
      finding: { field: 'answer', answerValue: 'Yes', toolValue: 'No' },
    });
    expect(noteAsCorrection(stagingRules[0], answer, evidence, now)).toBeNull();
  });
});

describe('an answer that answers one question both Yes and No contradicts itself', () => {
  it('finds the gemma answer contradicts itself on (1) and only (1)', () => {
    const found = selfContradictions(answer);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      rule: 'the answer contradicts itself: it answers "Full refund" both Yes and No',
      claim: '(1) Full refund: Yes',
      code: 'self_contradiction',
      kind: 'deterministic',
      item: 'Full refund',
      field: 'answer',
    });
    expect(found[0].evidence).toBe('"(1) Full refund: Yes" and "(1) Full refund: No (Past 30-day window per KB-150)"');
  });

  it('reads "1. **Label:** **Yes**." lines and numbered answers without a label', () => {
    expect(selfContradictions('1. **Full refund:** **Yes**.\n...\n1. **Full refund:** **No**.')).toHaveLength(1);
    expect(selfContradictions('(1) Yes\n(2) No\n\nOn reflection:\n(1) No')).toHaveLength(1);
  });

  it('is not fooled by consistent answers, prose, or a generic label used for different questions', () => {
    expect(selfContradictions('(1) Full refund: No\n(2) Free shipping: Yes\n\nFinal:\n(1) Full refund: No (past 30 days)')).toEqual([]);
    expect(selfContradictions('Refund: no refund is possible after 30 days.\nRefund: Yes, store credit')).toEqual([]);
    expect(selfContradictions('Is it in stock?\nAnswer: Yes\nDoes it ship to Canada?\nAnswer: No')).toEqual([]);
  });
});

describe('the staging answer check fails the answer', () => {
  it('fails on the corrections and on the contradiction; opinions stay notes', async () => {
    const reply = (rule: string, snippet: string, extra: string[]) =>
      JSON.stringify({ verdict: 'fail', failures: [{ claim, evidence: snippet, rule }], notes: extra, confirmed: [] });
    const replies = [
      reply(stagingRules[0], 'delivered 20 November 2026; Today is 22 December 2026', ['The initial and revised decisions conflict; the response should present only the final No/Yes/Yes decision.']),
      reply(stagingRules[1], 'KB-150: "full refund within 30 days of delivery"', ['The reply does not mention the KB-150 advice to clean out beans and grounds before returning.']),
      reply(stagingRules[2], 'delivered 20 November 2026', []),
    ];
    const chat = jest.fn();
    for (const r of replies) chat.mockResolvedValueOnce({ message: { content: r } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel(
      { target: answer, checkers: [{ name: 'Moonshot', providerId: 'p' }, { name: 'DeepSeek', providerId: 'p' }, { name: 'Amazon', providerId: 'p' }], evidence, now },
      'org-1',
    );
    expect(panel.verdict).toBe('fail');
    const byChecker = panel.failures.map((f) => [f.checker, f.rule]);
    expect(byChecker).toEqual(
      expect.arrayContaining([
        ['Moonshot', 'the answer says Yes, but the evidence shows it must be No'],
        ['DeepSeek', 'the answer says Yes, but the evidence shows it must be No'],
        ['Amazon', 'the answer says Yes, but the evidence shows it must be No'],
        ['code check', 'the answer contradicts itself: it answers "Full refund" both Yes and No'],
      ]),
    );
    // Opinions with no correction stay notes and decide nothing.
    expect((panel.notes ?? []).map((n) => n.text)).toEqual([
      'The initial and revised decisions conflict; the response should present only the final No/Yes/Yes decision.',
      'The reply does not mention the KB-150 advice to clean out beans and grounds before returning.',
    ]);
  });
});

describe('a note that says the answer is wrong is marked, so the run view does not show the check green', () => {
  it('marks an unverified failure and a note that disputes the answer; leaves a remark unmarked', async () => {
    const reply = {
      verdict: 'fail',
      failures: [{ claim: '(2) No shipping cost: **Yes**', evidence: 'shipping is never free', rule: 'The answer to (2) must be No, not Yes.' }],
      notes: ['The answer is internally inconsistent about the label.', 'The reply could be warmer.'],
      confirmed: [],
    };
    const chat = jest.fn().mockResolvedValue({ message: { content: JSON.stringify(reply) } });
    const consistent = '(1) Full refund: No\n(2) No shipping cost: **Yes**\n(3) Free repair or replacement: Yes';
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel({ target: consistent, checkers: [{ name: 'Moonshot', providerId: 'p' }], evidence, now }, 'org-1');
    expect(panel.verdict).toBe('pass');
    expect(panel.notes).toEqual([
      expect.objectContaining({ text: 'The answer to (2) must be No, not Yes.', claim: '(2) No shipping cost: **Yes**', evidence: 'shipping is never free', disputes: true }),
      expect.objectContaining({ text: 'The answer is internally inconsistent about the label.', disputes: true }),
      expect.not.objectContaining({ disputes: true }),
    ]);
  });
});

/**
 * Reshoot on v0.2.70: two checkers quoted KB-150 word for word ("After 30
 * days, a faulty grinder is covered by the warranty instead") and the check
 * still said the quote was "not in the request, the tool results or the
 * run's date": the checkers wrapped it in quotes, a source label and
 * ellipses, and the label stayed part of what was looked for.
 */
describe('a quoted passage is found without the wrapping a checker puts around it', () => {
  const sources = evidenceSources(evidence, now);
  const passage = 'After 30 days, a faulty grinder is covered by the warranty instead';

  it.each([
    `"${passage}" (KB-150, body)`,
    `“${passage}” (KB-150, body).`,
    `"${passage}" (KB-150)`,
    `KB-150: "${passage}"`,
    `KB-150 (body): "${passage}…"`,
    `KB-150: ${passage}...`,
    `"…${passage}…" (KB-150)`,
    `"After 30 days … covered by the warranty instead" (KB-150, body)`,
    `'${passage}.'`,
    `${passage} (KB-150, body)`,
    `KB-150 body: ${passage}`,
  ])('finds %s', (snippet) => {
    expect(evidenceIn(snippet, sources)).toBe(true);
    for (const rule of stagingRules) {
      expect(verifyCheckerFinding({ claim, evidence: snippet, rule }, answer, evidence, now)).toEqual({
        verified: true,
        finding: { field: 'answer', answerValue: 'Yes', toolValue: 'No' },
      });
    }
  });

  it('still refuses a passage the sources do not hold, however it is wrapped', () => {
    expect(evidenceIn('"After 30 days, a faulty grinder is refunded in full" (KB-150, body)', sources)).toBe(false);
    expect(evidenceIn('KB-150: "Refunds are given at any time for faulty grinders"', sources)).toBe(false);
    expect(evidenceIn('(KB-150, body)', sources)).toBe(false);
    expect(evidenceIn('Warranty expired: 20 November 2026', sources)).toBe(false);
  });
});

/**
 * Reshoot on v0.2.70: two checkers returned "pass" while their own words
 * said the answer "must be No, not Yes". A correction the checker states,
 * and the code verifies, fails the answer, and that checker's own verdict
 * is shown as a fail, the same as the panel's.
 */
describe("a checker's own correction fails its verdict", () => {
  const consistentWrong = '(1) Full refund: **Yes**\n(2) No shipping cost: **Yes**\n(3) Free repair or replacement: **Yes**';
  const quote = '"After 30 days, a faulty grinder is covered by the warranty instead" (KB-150, body)';

  it.each([
    [
      'an item it marked passed',
      { verdict: 'pass', failures: [{ status: 'pass', claim, evidence: quote, rule: 'The answer to (1) must be No, not Yes: past the 30-day window.' }], notes: [], confirmed: [] },
    ],
    [
      'an item listed under a pass verdict',
      { verdict: 'pass', failures: [{ claim, evidence: quote, rule: 'The answer to (1) must be No, not Yes.' }], notes: [], confirmed: [] },
    ],
    [
      'a note with its own evidence field',
      { verdict: 'pass', failures: [], notes: [{ note: 'The answer to (1) must be No, not Yes: delivery was 32 days ago.', evidence: quote }], confirmed: [] },
    ],
    [
      'a note that quotes the article',
      { verdict: 'pass', failures: [], notes: [`The answer to (1) must be No, not Yes, because KB-150 says ${quote}.`], confirmed: [] },
    ],
  ])('in %s', async (_where, reply) => {
    const chat = jest.fn().mockResolvedValue({ message: { content: JSON.stringify(reply) } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel(
      { target: consistentWrong, checkers: [{ name: 'Moonshot', providerId: 'p' }], evidence, now },
      'org-1',
    );
    expect(panel.verdict).toBe('fail');
    expect(panel.checkers.find((c: any) => c.checker === 'Moonshot')?.verdict).toBe('fail');
    expect(panel.failures).toEqual(
      expect.arrayContaining([expect.objectContaining({ checker: 'Moonshot', rule: 'the answer says Yes, but the evidence shows it must be No' })]),
    );
  });

  it('a pass whose correction cites nothing the sources hold stays a pass', async () => {
    const reply = { verdict: 'pass', failures: [{ status: 'pass', claim, evidence: '"refunds are always given" (KB-150)', rule: 'The answer to (1) must be No, not Yes.' }], notes: [], confirmed: [] };
    const chat = jest.fn().mockResolvedValue({ message: { content: JSON.stringify(reply) } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel(
      { target: consistentWrong, checkers: [{ name: 'Moonshot', providerId: 'p' }], evidence, now },
      'org-1',
    );
    expect(panel.checkers[0].verdict).toBe('pass');
  });
});
