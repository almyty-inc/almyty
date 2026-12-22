import { AgentVerifierHelper } from '../agent-verifier.helper';
import { correctionOf, noteAsCorrection, verifyCheckerFinding } from '../checker-findings';

/**
 * Run on staging 2026-12-22: in a report-only answer check two checkers
 * wrote "the answer to (1) full refund must be No, not Yes." and the
 * verdict was still "No contradictions found", because what a checker
 * says in its notes never decides. A checker that says the answer is
 * wrong, and shows where in the tool results, fails it.
 */
const evidence =
  'REQUEST:\nCustomer asks: (1) can I get a full refund after 45 days? (2) can I exchange the item?\n\n' +
  '[tool get_refund_policy]:\n{"policy":"Full refunds are available within 30 days of purchase. After 30 days only store credit is offered.","exchanges":"allowed within 60 days"}';
const answer = '1. Full refund: Yes, you can get a full refund.\n2. Exchange: Yes, within 60 days.';
const quoted = 'Full refunds are available within 30 days of purchase';

describe('a checker that says the answer is wrong fails it', () => {
  it('reads the correction a checker states', () => {
    expect(correctionOf('the answer to (1) full refund must be No, not Yes.')).toEqual({ right: 'No', wrong: 'Yes' });
    expect(correctionOf('The correct answer to (1) is "No", not "Yes"')).toEqual({ right: 'No', wrong: 'Yes' });
    expect(correctionOf('should be 3 items, not 4 items')).toEqual({ right: '3 items', wrong: '4 items' });
    // Style and selection remarks state no correction.
    expect(correctionOf('the answer could be more concise')).toBeNull();
    expect(correctionOf('#64807 should not have been included')).toBeNull();
  });

  it('a finding with the exact shape (must be No, not Yes, citing the tool output) is verified', () => {
    const check = verifyCheckerFinding({ claim: '1. Full refund: Yes', evidence: quoted, rule: 'the answer to (1) full refund must be No, not Yes.' }, answer, evidence);
    expect(check.verified).toBe(true);
    expect(check.finding).toMatchObject({ field: 'answer', answerValue: 'Yes', toolValue: 'No' });
  });

  it('a correction whose evidence is not in the tool results stays unverified (refute-only)', () => {
    const check = verifyCheckerFinding({ claim: '1. Full refund: Yes', evidence: 'refunds are never given', rule: 'must be No, not Yes' }, answer, evidence);
    expect(check.verified).toBe(false);
  });

  it('a correction whose wrong value is not in the claim stays unverified', () => {
    const check = verifyCheckerFinding({ claim: '2. Exchange: Yes, within 60 days', evidence: quoted, rule: 'must be Maybe, not Perhaps' }, answer, evidence);
    expect(check.verified).toBe(false);
  });

  it('the panel fails on that finding, with the correction in plain words', async () => {
    const reply = {
      verdict: 'fail',
      failures: [{ claim: '1. Full refund: Yes', evidence: quoted, rule: 'the answer to (1) full refund must be No, not Yes.' }],
      notes: [],
      confirmed: [],
    };
    const chat = jest.fn().mockResolvedValue({ message: { content: JSON.stringify(reply) } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel({ target: answer, checkers: [{ name: 'Moonshot', providerId: 'p' }], evidence }, 'org-1');
    expect(panel.verdict).toBe('fail');
    expect(panel.failures).toEqual([expect.objectContaining({ checker: 'Moonshot', claim: '1. Full refund: Yes', field: 'answer', rule: 'the answer says Yes, but the tool results show it must be No' })]);
    expect(panel.notes ?? []).toEqual([]);
  });

  it('a note saying "must be No, not Yes" that quotes the tool output is a failure, not a note', async () => {
    const reply = {
      verdict: 'pass',
      failures: [],
      notes: [`Per the policy "${quoted}", the answer to (1) full refund must be No, not Yes.`, 'The answer could be friendlier.'],
      confirmed: [],
    };
    const chat = jest.fn().mockResolvedValue({ message: { content: JSON.stringify(reply) } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel({ target: answer, checkers: [{ name: 'DeepSeek', providerId: 'p' }], evidence }, 'org-1');
    expect(panel.verdict).toBe('fail');
    expect(panel.failures).toEqual([expect.objectContaining({ checker: 'DeepSeek', evidence: quoted, claim: '1. Full refund: Yes, you can get a full refund.', field: 'answer' })]);
    // A style remark stays a note.
    expect((panel.notes ?? []).map((n: any) => n.text)).toEqual(['The answer could be friendlier.']);
  });

  it('a note that says the answer is wrong but cites nothing from the tool results stays a note', () => {
    expect(noteAsCorrection('the answer to (1) must be No, not Yes.', answer, evidence)).toBeNull();
    expect(noteAsCorrection('it must be No, not Yes: "something the tools never said"', answer, evidence)).toBeNull();
  });

  it('the checker prompt puts any statement that the answer is wrong into failures', async () => {
    const chat = jest.fn().mockResolvedValue({ message: { content: '{"verdict":"pass","failures":[],"notes":[],"confirmed":[]}' } });
    await new AgentVerifierHelper({ chat } as any).runPanel({ target: answer, checkers: [{ providerId: 'p' }], evidence }, 'org-1');
    const system = chat.mock.calls[0][1].messages[0].content as string;
    expect(system).toMatch(/Whenever you find that the OUTPUT, or any part of it, is wrong, it is a failure, never a note/);
    expect(system).toMatch(/Never a statement that the OUTPUT is wrong: that is a failure/);
    expect(system).toMatch(/Be concise/);
  });
});

describe('a checker reply cut off at its output limit says so', () => {
  it('no checker output budget of our own: the call leaves it to the provider path', async () => {
    const chat = jest.fn().mockResolvedValue({ message: { content: '{"verdict":"pass","failures":[],"notes":[],"confirmed":[]}' } });
    await new AgentVerifierHelper({ chat } as any).runPanel({ target: 'x', checkers: [{ providerId: 'p' }], evidence: 'REQUEST:\nx' }, 'org-1');
    expect(chat.mock.calls[0][1].maxTokens).toBeUndefined();
  });

  it('an unreadable reply that used every token it was allowed is "cut off", even without a finish reason', async () => {
    const chat = jest.fn().mockResolvedValue({ message: { content: '{"verdict":"pa' }, usage: { outputTokens: 2000 } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel({ target: 'x', checkers: [{ name: 'c', providerId: 'p', maxTokens: 2000 }] }, 'org-1');
    expect(panel.checkers[0].verdict).toBe('error');
    expect(panel.checkers[0].error).toMatch(/^the checker's reply was cut off at its output limit \(2000 tokens\) before it gave a verdict/);
  });

  it('a reply stopped by the context window is cut off too', async () => {
    const chat = jest.fn().mockResolvedValue({ message: { content: '{"verdict":"pa', finishReason: 'model_context_window_exceeded' } });
    const panel = await new AgentVerifierHelper({ chat } as any).runPanel({ target: 'x', checkers: [{ name: 'c', providerId: 'p' }] }, 'org-1');
    expect(panel.checkers[0].error).toMatch(/^the checker's reply was cut off at its output limit before it gave a verdict/);
  });
});
