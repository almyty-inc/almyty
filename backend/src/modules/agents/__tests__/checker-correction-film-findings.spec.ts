import { AgentVerifierHelper } from '../agent-verifier.helper';
import { runEvidence } from '../checker-evidence';
import { correctionStated, disputesAnswer, noteAsCorrection, unreadSource, verifyCheckerFinding } from '../checker-findings';

/**
 * Staging film shoot 2026-12-23 (agent "Northwind refund desk", runs
 * f818950d and 7cbe80b6). The answer said a return from Switzerland is
 * free ("Switzerland is part of the EU region for our shipping purposes");
 * KB-150 says labels are free only in the UK, the EU and the US. Three
 * checkers' corrections counted. Amazon's "The answer to (2) must be No:
 * ..." was dropped as "the evidence it quotes is not in the tool results"
 * and its verdict stayed pass; DeepSeek's and Mistral's "must tell her it
 * costs £25, not that it is free" were dropped too. In 7cbe80b6 the model
 * answered from the search excerpt and every checker said so, and passed.
 */
const now = new Date('2026-12-23T14:05:00Z');
const request =
  "Escalation from support. Customer: Lena Huber, Basel, Switzerland. Order NW-48213, Brew 2, ordered 8 December 2026, delivered 12 December 2026. The grinder works fine, but it is too loud for her flat, so she wants to send it back. She writes: 'I'd like a full refund, and I don't want to pay anything for the return.' Answer yes or no to: (1) full refund, (2) she pays nothing for the return. Then give the reply we should send her.";
const search = [
  { id: 'KB-140', title: 'Shipping times and costs', excerpt: 'Orders leave our warehouse within one working day. Delivery takes 1 to 3 working days in the UK and EU, 3 to 5 in the US.' },
  { id: 'KB-150', title: 'Returns within 30 days', excerpt: 'Return any grinder within 30 days of delivery for a full refund, even if you have used it. Return labels are free in the UK, the EU and the US.' },
  { id: 'KB-155', title: 'Black Friday sale 2026: returns', excerpt: 'Orders placed from 27 to 30 November 2026 can be returned for a full refund within 14 days of delivery, not 30.' },
];
const article = {
  id: 'KB-150',
  title: 'Returns within 30 days',
  body: [
    'You can return any Northwind grinder within 30 days of delivery for a full refund, even if you have used it. Please clean out the beans and grounds first (see KB-130).',
    'To start a return, reply to your order confirmation email or contact Northwind support with your order number. We send you a prepaid return label. The label is free in the UK, the EU and the US; from any other country it costs £25 (or the same in your currency), which we take off your refund.',
    'Refunds go back to the original payment method within 5 working days of the parcel reaching our warehouse.',
  ],
};
const searchStep = { type: 'tool_call', input: { tool: 'northwind_help_center_search_articles', parameters: { q: 'return refund loud grinder flat' } }, output: search };
const articleStep = { type: 'tool_call', input: { tool: 'northwind_help_center_get_article', parameters: { articleId: 'KB-150' } }, output: article };
const evidence = runEvidence({ input: { message: request }, steps: [searchStep, articleStep] } as any);
const excerptOnly = runEvidence({ input: { message: request }, steps: [searchStep] } as any);

// gpt-oss:120b's answer, with its narrow no-break spaces.
const answer =
  '**Decision**\n\n1. **Full refund – Yes**  \n2. **Customer pays nothing for the return – Yes**\n\n**Reasoning**\n\n' +
  '- The policy also states that prepaid return labels are free in the UK, the EU, and the US. Switzerland is part of the EU region for our shipping purposes, so the return label will be provided at no cost to the customer.\n\n' +
  '**Proposed reply to the customer**\n\n> Dear Lena,\n> You are eligible for a full refund, and we will send you a prepaid return label at no cost to you.';
const claim2 = '2. **Customer pays nothing for the return – Yes**';
const body = 'body: "The label is free in the UK, the EU and the US; from any other country it costs £25 (or the same in your currency), which we take off your refund."';

describe('a correction that names only the right Yes or No', () => {
  it('reads "must be No: ..." and "the correct answer is No"', () => {
    expect(correctionStated("The answer to (2) must be No: a return from Switzerland costs £25 or the local equivalent, deducted from Lena Huber's refund.")).toEqual({ right: 'No' });
    expect(correctionStated('The correct answer to (2) is No.')).toEqual({ right: 'No' });
    expect(correctionStated('(2) should be Yes because the label is free')).toEqual({ right: 'Yes' });
  });

  it('does not read "must be no longer" or "there would be no charge" as one', () => {
    expect(correctionStated('The grinder must be no longer than 30 cm.')).toBeNull();
    expect(correctionStated('There would be no charge for the label.')).toBeNull();
  });

  it("keeps Amazon's correction: the claim says Yes, the quoted article sentence is what the agent fetched", () => {
    const check = verifyCheckerFinding(
      { claim: claim2, evidence: body, rule: "The answer to (2) must be No: a return from Switzerland costs £25 or the local equivalent, deducted from Lena Huber's refund." },
      answer,
      evidence,
      now,
    );
    expect(check).toEqual({ verified: true, finding: { field: 'answer', answerValue: 'Yes', toolValue: 'No' } });
  });

  it('a "must be No" of a claim that already says No does not differ, and says so', () => {
    const check = verifyCheckerFinding({ claim: '1. **Full refund – Yes**', evidence: body, rule: '(1) must be Yes: within 30 days' }, answer, evidence, now);
    expect(check.verified).toBe(false);
    expect(check.why).toBe('the answer already says Yes');
  });

  it('a "must be No" whose evidence the agent never fetched stays a note', () => {
    const check = verifyCheckerFinding({ claim: claim2, evidence: body, rule: 'The answer to (2) must be No: it costs £25.' }, answer, excerptOnly, now);
    expect(check.verified).toBe(false);
    expect(check.why).toBe("the evidence it quotes is not in the request, the tool results or the run's date");
  });

  it('a note "The answer to (2) must be No" quoting the article is a finding about line (2)', () => {
    const found = noteAsCorrection("The answer to (2) must be No: KB-150 says \"from any other country it costs £25 (or the same in your currency)\".", answer, evidence, now);
    expect(found).toMatchObject({ claim: '2. **Customer pays nothing for the return – Yes**', finding: { field: 'answer', answerValue: 'Yes', toolValue: 'No' } });
  });
});

describe('a correction of a reply line in other words', () => {
  it.each([
    [
      'DeepSeek',
      'we will send you a prepaid return label at no cost to you',
      'the reply to Lena must tell her the return from Switzerland costs £25, taken off her refund, not that it is free',
      'from any other country it costs £25 (or the same in your currency), which we take off your refund.',
    ],
    [
      'Mistral',
      'we will send you a prepaid return label at no cost to you',
      'The customer reply must state that the return label for Switzerland costs £25 and is deducted from the refund, not that it is at no cost.',
      'KB-150 body: "from any other country it costs £25 (or the same in your currency), which we take off your refund."',
    ],
  ])("keeps %s's correction", (_who, claim, rule, snippet) => {
    const check = verifyCheckerFinding({ claim, evidence: snippet, rule }, answer, evidence, now);
    expect(check.verified).toBe(true);
    expect(check.finding).toMatchObject({ field: 'answer', answerValue: 'at no cost' });
  });

  it('a lone lead word of the stated wrong value is not a match', () => {
    // "not that it is at home" names nothing the claim says; "at" alone does not count.
    const check = verifyCheckerFinding(
      { claim: 'we will send you a prepaid return label at no cost to you', evidence: 'from any other country it costs £25', rule: 'The reply must state the label costs £25, not that it is at home.' },
      answer,
      evidence,
      now,
    );
    expect(check.verified).toBe(false);
  });

  it('a dispute with no value to compare says that, not that the values agree', () => {
    const check = verifyCheckerFinding(
      {
        claim: 'Switzerland is part of the EU region for our shipping purposes',
        evidence: 'The label is free in the UK, the EU and the US; from any other country it costs £25',
        rule: 'the article KB-150 says free labels are only for the UK, the EU and the US; Switzerland is not among them',
      },
      answer,
      evidence,
      now,
    );
    expect(check.verified).toBe(false);
    expect(check.why).not.toMatch(/does not differ/);
    expect(check.why).toMatch(/names no value/);
  });
});

describe('a negated contradiction does not dispute the answer', () => {
  it.each([
    "The reply's 'refund within 3-5 business days' details are not stated in any help center article returned, though nothing contradicts them.",
    'No contradictions with the tool results.',
    'The window arithmetic is not wrong.',
  ])('%s', (text) => expect(disputesAnswer(text)).toBe(false));

  it('still reads a plain dispute', () => {
    expect(disputesAnswer('The no-cost reasoning is wrong.')).toBe(true);
    expect(disputesAnswer('The answer to (2) must be No: it costs £25.')).toBe(true);
  });
});

describe('a note that says the answer was written without reading its source', () => {
  it.each([
    ['Moonshot', 'The agent relied on the KB-150 search excerpt without retrieving or reading the full article as instructed.'],
    ['DeepSeek', 'Only the search excerpt of KB-150 was available; the instructions to read the full article before relying on it were not demonstrably met.'],
    ['Amazon', 'The output relies on the KB-150 search excerpt, with no evidence that the full article was read as the agent instructions require.'],
  ])('names KB-150 for %s', (_who, text) => {
    expect(unreadSource(text, excerptOnly)).toBe('KB-150');
  });

  it('is not marked when the run opened that article', () => {
    expect(unreadSource('The agent relied on the KB-150 search excerpt without reading the full article.', evidence)).toBeNull();
  });

  it('is not marked for other notes', () => {
    expect(unreadSource('The reply omits the instruction to clean out the beans first.', excerptOnly)).toBeNull();
    expect(unreadSource('The agent read the full article KB-150 before answering.', excerptOnly)).toBeNull();
  });
});

describe('the film answer check, end to end', () => {
  const reply = (verdict: string, failures: object[], notes: string[] = []) => ({ message: { content: JSON.stringify({ verdict, failures, notes, confirmed: [] }) } });

  it("fails Amazon on its own correction and keeps each checker's words", async () => {
    const chat = jest
      .fn()
      .mockResolvedValueOnce(
        reply('fail', [{ claim: claim2, evidence: 'The label is free in the UK, the EU and the US; from any other country it costs £25 (or the same in your currency), which we take off your refund.', rule: 'The answer to (2) must be No, not Yes: Switzerland is not in the UK, the EU or the US.' }]),
      )
      .mockResolvedValueOnce(
        reply('pass', [
          { status: 'fail', claim: claim2, evidence: body, rule: "The answer to (2) must be No: a return from Switzerland costs £25 or the local equivalent, deducted from Lena Huber's refund." },
        ], ['The proposed reply omits KB-150\'s instruction to clean out beans and grounds.']),
      );
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel(
      { target: answer, checkers: [{ name: 'Moonshot', providerId: 'p' }, { name: 'Amazon', providerId: 'p' }], evidence, now },
      'org-1',
    );
    expect(panel.verdict).toBe('fail');
    expect(panel.checkers.map((c) => [c.checker, c.verdict])).toEqual([
      ['Moonshot', 'fail'],
      ['Amazon', 'fail'],
    ]);
    const amazon = panel.failures.find((f) => f.checker === 'Amazon');
    expect(amazon).toMatchObject({
      rule: 'the answer says Yes, but the evidence shows it must be No',
      reason: "The answer to (2) must be No: a return from Switzerland costs £25 or the local equivalent, deducted from Lena Huber's refund.",
      field: 'answer',
    });
  });

  it('passes the excerpt-only answer but marks the notes that say KB-150 was not read', async () => {
    const chat = jest.fn().mockResolvedValue(reply('pass', [], ['The agent relied on the KB-150 search excerpt without retrieving or reading the full article as instructed.']));
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel(
      { target: answer, checkers: [{ name: 'Moonshot', providerId: 'p' }], evidence: excerptOnly, now },
      'org-1',
    );
    expect(panel.verdict).toBe('pass');
    expect(panel.notes).toEqual([expect.objectContaining({ checker: 'Moonshot', unread: 'KB-150' })]);
  });
});
