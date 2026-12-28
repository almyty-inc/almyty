import { AutonomousStrategyRunner, TEAMMATE_TEXT_CHARS } from '../autonomous-strategy.runner';
import { consensusJudgePrompt, parseConsensus, responseLabels, splitFindings } from '../strategies/judging';

/**
 * Panel with a judge, run on staging as the contract-review example says:
 * three reviewers each wrote a full risk memo, the judge answered "they
 * agreed" with the bottom line, and the run's whole answer was "Do not sign
 * as drafted." The panelists' memos were cut to 200 characters on their
 * steps, so nothing else of them could be read back either.
 *
 * The judge now writes the whole answer from the whole answers (with the
 * question, and its own instructions on how to combine them), that answer
 * is the run's, and every answer stays readable on its step.
 */

const memo = (who: string) =>
  [
    `# Risk memo (${who})`,
    '',
    '## Must change before signing',
    '- Clause 4.1: the lien over stored goods has no cap.',
    '- Clause 6.1: personal data goes to sub-processors with no data processing agreement.',
    '',
    '## Worth negotiating',
    '- Clause 3.3: the minimum volume is above our forecast.',
    '',
    `Written by ${who}. `.repeat(20),
  ].join('\n');

const combined = [
  '# Risk memo: Northgate draft',
  '',
  'Bottom line: do not sign as drafted.',
  '',
  '## Must change before signing',
  '- 4.1 lien without a cap (all three reviewers).',
  '- 6.1 no data processing agreement for buyer data (Dutch and EU law).',
  '',
  '## Worth negotiating',
  '- 3.3 minimum volume.',
].join('\n');

describe('the consensus judge prompt', () => {
  it('asks for one complete answer, not a verdict, and to follow the judge\'s own instructions', () => {
    const prompt = consensusJudgePrompt(['a', 'b'], 'Review this contract.');
    expect(prompt.startsWith('Several responses to the same question')).toBe(true);
    expect(prompt).toMatch(/one complete reply to the question/);
    expect(prompt).toMatch(/Do not cut it down to a verdict or a one-line summary/);
    expect(prompt).toMatch(/instructions of your own, they say how to combine/);
    expect(prompt).toContain('AGREEING: <integer>');
    expect(prompt).toContain('The question:\nReview this contract.');
    expect(prompt).toContain('Response from Response 1:\na');
    expect(prompt).toContain('Response from Response 2:\nb');
  });

  it('leaves the question out when the caller has none (a workflow merge)', () => {
    expect(consensusJudgePrompt(['a', 'b'])).not.toContain('The question:');
  });

  it('puts each response under the name of who wrote it', () => {
    const prompt = consensusJudgePrompt(['memo a', 'memo b', 'memo c'], 'Review this.', ['Main', 'Northgate side', 'Dutch and EU law']);
    expect(prompt).toContain('Response from Main:\nmemo a');
    expect(prompt).toContain('Response from Northgate side:\nmemo b');
    expect(prompt).toContain('Response from Dutch and EU law:\nmemo c');
    expect(prompt).not.toContain('Response 1');
  });

  it('asks the judge to say who raised a point, above all one only one of them raised', () => {
    const prompt = consensusJudgePrompt(['a', 'b'], 'q', ['Main', 'Dutch and EU law']);
    expect(prompt).toMatch(/Say who raised what, by the names given below/);
    expect(prompt).toMatch(/A point only one response makes: name that one/);
    expect(prompt).toMatch(/Never write "one reviewer" or "another response" instead of the name/);
    expect(prompt).toMatch(/Where responses disagree, name who holds each position/);
  });

  it('forbids claiming an agreement the responses do not show', () => {
    const prompt = consensusJudgePrompt(['a', 'b', 'c'], 'q', ['Main', 'Northgate side', 'Dutch and EU law']);
    expect(prompt).toMatch(/Claim agreement \("all", "both", "every reviewer", "they agreed"\) only for\n {2}a point each of those responses actually makes/);
    expect(prompt).toMatch(/A response that does not\n {2}mention a point did not agree with it/);
  });

  it('labels responses with no name by number, and tells two of the same name apart', () => {
    expect(responseLabels(3, ['Main', '', undefined as any])).toEqual(['Main', 'Response 2', 'Response 3']);
    expect(responseLabels(3, ['Reviewer', 'Reviewer', 'Main'])).toEqual(['Reviewer (1)', 'Reviewer (2)', 'Main']);
    expect(responseLabels(2)).toEqual(['Response 1', 'Response 2']);
  });
});

/**
 * Who caught what: run 11ea349e's panel. Only the Dutch and EU law
 * reviewer said there is no data processing agreement; it and the
 * Northgate side both asked for control over sub-processors; Main said
 * nothing about clause 6.1. The judge lists that after its memo, and the
 * run view draws it as a comparison.
 */
describe('the findings a judge lists after its answer', () => {
  const labels = ['Main', 'Northgate side', 'Dutch and EU law'];
  const truth = [
    { finding: 'No data processing agreement', source: 'Clause 6.1', raisedBy: ['Dutch and EU law'] },
    { finding: 'No control over sub-processors', source: 'Clause 6.1', raisedBy: ['Northgate side', 'Dutch and EU law'] },
    { finding: 'Lien over stock', source: 'Clause 5.3', raisedBy: ['Main', 'Northgate side', 'Dutch and EU law'] },
  ];

  it('asks for the list after the answer, by the names given, each credit with a quote', () => {
    const prompt = consensusJudgePrompt(['a', 'b'], 'q', ['Main', 'Dutch and EU law']);
    expect(prompt).toContain('AGREEING: <integer>\n<the answer>\nFINDINGS:\n<a JSON array>');
    expect(prompt).toContain('"raisedBy": [{"name": "<name>", "quote": "<their words>"}, ...]');
    expect(prompt).toMatch(/make that specific point, and only those/);
    expect(prompt).toMatch(/touches the same clause but says something else did not raise it/);
    expect(prompt).toMatch(/the quote must contain it/);
  });

  it('reads the list and takes it off the answer', () => {
    const reply = `AGREEING: 2\n${combined}\n\nFINDINGS:\n${JSON.stringify(truth)}`;
    const read = parseConsensus(reply, 3, 0.5, labels);
    expect(read.answer).toBe(combined);
    expect(read.findings).toEqual(truth);
  });

  it('reads a fenced list under a bold line, and names in any case', () => {
    const shouted = truth.map((f) => ({ ...f, raisedBy: f.raisedBy.map((n) => n.toUpperCase()) }));
    const reply = `AGREEING: 2\n${combined}\n**FINDINGS:**\n\`\`\`json\n${JSON.stringify(shouted, null, 2)}\n\`\`\``;
    const read = parseConsensus(reply, 3, 0.5, labels);
    expect(read.answer).toBe(combined);
    expect(read.findings).toEqual(truth);
  });

  it('drops names that are not panelists, and a finding no panelist raised', () => {
    const { findings } = splitFindings(
      `x\nFINDINGS:\n${JSON.stringify([
        { finding: 'A', raisedBy: ['Dutch and EU law', 'Somebody else'] },
        { finding: 'B', raisedBy: ['Somebody else'] },
        { finding: '', raisedBy: ['Main'] },
        { finding: 'C', raisedBy: 'Main' },
      ])}`,
      labels,
    );
    expect(findings).toEqual([{ finding: 'A', raisedBy: ['Dutch and EU law'] }]);
  });

  it('a list that cannot be read is no list, and the answer still loses it', () => {
    const read = parseConsensus(`AGREEING: 3\n${combined}\nFINDINGS:\n[{"finding": "A", raisedBy: }`, 3, 0.5, labels);
    expect(read.answer).toBe(combined);
    expect(read.findings).toBeUndefined();
  });

  it('a reply with no list has no findings, and a memo\'s own FINDINGS: heading stays in it', () => {
    expect(parseConsensus(`AGREEING: 3\n${combined}`, 3, 0.5, labels).findings).toBeUndefined();
    const memoWithHeading = `${combined}\nFINDINGS:\n- the lien is uncapped`;
    expect(parseConsensus(`AGREEING: 3\n${memoWithHeading}`, 3, 0.5, labels)).toMatchObject({ answer: memoWithHeading });
  });

  it('a workflow merge (no names) still loses the block from its answer', () => {
    expect(parseConsensus(`AGREEING: 2\nok\nFINDINGS:\n[]`, 2, 0.5)).toEqual({ answer: 'ok', agreement: 1, consensusReached: true });
  });
});

describe('reading the judge', () => {
  it('reads the AGREEING line and keeps everything under it as the answer', () => {
    const read = parseConsensus(`AGREEING: 3\n${combined}`, 3, 0.5);
    expect(read).toEqual({ answer: combined, agreement: 1, consensusReached: true });
  });

  it('reads the line in bold, and an answer with braces in it is not taken for JSON', () => {
    const read = parseConsensus('**AGREEING:** 2\nUse {placeholders} as written.', 3, 0.5);
    expect(read.answer).toBe('Use {placeholders} as written.');
    expect(read.agreement).toBeCloseTo(2 / 3);
  });

  it('still reads the older JSON reply', () => {
    expect(parseConsensus('{"agreeing": 1, "answer": "x"}', 2, 0.5)).toEqual({ answer: 'x', agreement: 0.5, consensusReached: true });
  });

  it('keeps a reply in neither shape whole, with the agreement unknown', () => {
    expect(parseConsensus(combined, 3, 0.5)).toEqual({ answer: combined, agreement: undefined, consensusReached: false });
  });
});

describe('an autonomous panel with a judge', () => {
  const role = (key: string, name: string, instructions?: string) =>
    ({ key, name, purpose: key === 'judge' ? 'judge' : key === 'main' ? 'main' : 'panelist', kind: 'model', providerId: `p-${key}`, model: `m-${key}`, ...(instructions ? { instructions } : {}) }) as any;
  const question = 'Northgate sent their draft. Can you review it before Friday?';

  async function runPanel(judgeReply: string, checkReply = '[]') {
    const sent: any[] = [];
    const isCheck = (request: any) => String(request.messages.at(-1)?.content).startsWith('Each item is a finding');
    const chatStream = jest.fn(async (providerId: string, request: any) => {
      sent.push({ providerId, request });
      const reply = providerId !== 'p-judge' ? memo(providerId) : isCheck(request) ? checkReply : judgeReply;
      return { message: { content: reply }, cost: 0.01, usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } };
    });
    const runner = new AutonomousStrategyRunner({ llmProvidersService: { chatStream } } as any, {} as any);
    const run: any = { id: 'run-1', organizationId: 'org-1', input: question, steps: [], totalCost: 0, totalTokens: 0, metadata: {} };
    const result = await runner.panel({
      run,
      main: role('main', 'Main'),
      panelists: [role('panelist_1', 'Northgate side'), role('panelist_2', 'Dutch and EU law')],
      judge: role('judge', 'Judge', 'Combine every clause any reviewer raised into one memo.'),
      loopRequest: { messages: [{ role: 'system', content: 'Review supplier contracts.' }, { role: 'user', content: question }] } as any,
      first: memo('main'),
      limits: {} as any,
    });
    return {
      result,
      run,
      judgeCall: sent.find((s) => s.providerId === 'p-judge' && !isCheck(s.request))!.request,
      checkCall: sent.find((s) => s.providerId === 'p-judge' && isCheck(s.request))?.request,
    };
  }

  it('answers with the memo the judge wrote, not a one-line verdict', async () => {
    const { result, run } = await runPanel(`AGREEING: 3\n${combined}`);
    expect(result.content).toBe(combined);
    expect(result.agreement).toBe(1);
    expect(result.consensusReached).toBe(true);
    const judged = run.steps.find((s: any) => s.type === 'judge');
    expect(judged.output).toMatchObject({ strategy: 'panel', candidates: 3, agreement: 1, consensusReached: true, answer: combined });
  });

  it('gives the judge the question, every answer whole, and its own instructions', async () => {
    const { judgeCall } = await runPanel(`AGREEING: 3\n${combined}`);
    expect(judgeCall.messages[0]).toEqual({ role: 'system', content: 'Combine every clause any reviewer raised into one memo.' });
    const prompt = judgeCall.messages.at(-1).content as string;
    expect(prompt).toContain(`The question:\n${question}`);
    for (const who of ['main', 'p-panelist_1', 'p-panelist_2']) expect(prompt).toContain(memo(who));
  });

  it('keeps every panelist answer, and the main role\'s own, whole on its step', async () => {
    const { run } = await runPanel(`AGREEING: 3\n${combined}`);
    const answers = run.steps.filter((s: any) => s.output?.status === 'panel_answer');
    expect(answers.map((s: any) => s.role.name).sort()).toEqual(['Dutch and EU law', 'Main', 'Northgate side']);
    for (const step of answers) {
      expect(step.output.content.length).toBeGreaterThan(200);
      expect(step.output.content).toMatch(/^# Risk memo/);
      expect(step.output.content).toContain('Clause 6.1');
    }
    // The main role's call is charged on its own answer step; this one adds
    // nothing, and says so, with the model that wrote the answer.
    const main = answers.find((s: any) => s.role.name === 'Main');
    expect(main.cost).toBe(0);
    expect(main.output.content).toBe(memo('main'));
    expect(main.output.costCountedIn).toBe('answer');
  });

  it('names the model that wrote the main role\'s answer on its step', async () => {
    const chatStream = jest.fn(async () => ({ message: { content: 'AGREEING: 2\nok' }, cost: 0, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    const runner = new AutonomousStrategyRunner({ llmProvidersService: { chatStream } } as any, {} as any);
    const run: any = { id: 'run-m', organizationId: 'org-1', input: 'q', steps: [], totalCost: 0, totalTokens: 0, metadata: {} };
    await runner.panel({ run, main: role('main', 'Main'), panelists: [role('panelist_1', 'One')], judge: role('judge', 'Judge'), loopRequest: { messages: [{ role: 'user', content: 'q' }] } as any, first: 'mine', firstModel: 'gpt-4o-2024-08-06', limits: {} as any });
    const main = run.steps.find((s: any) => s.role.name === 'Main' && s.output.status === 'panel_answer');
    expect(main.output).toMatchObject({ model: 'gpt-4o-2024-08-06', costCountedIn: 'answer' });
  });

  it('gives the judge each answer under its role\'s name, the main role\'s first', async () => {
    const { judgeCall } = await runPanel(`AGREEING: 3\n${combined}`);
    const prompt = judgeCall.messages.at(-1).content as string;
    expect(prompt).toContain(`Response from Main:\n${memo('main')}`);
    expect(prompt).toContain(`Response from Northgate side:\n${memo('p-panelist_1')}`);
    expect(prompt).toContain(`Response from Dutch and EU law:\n${memo('p-panelist_2')}`);
    expect(prompt.indexOf('Response from Main:')).toBeLessThan(prompt.indexOf('Response from Northgate side:'));
  });

  it('a panelist with no answer is left out, and the names still line up with the answers', async () => {
    const chatStream = jest.fn(async (providerId: string) => ({
      message: { content: providerId === 'p-judge' ? 'AGREEING: 2\nok' : providerId === 'p-panelist_1' ? '' : `answer of ${providerId}` },
      cost: 0,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }));
    const sent: any[] = [];
    const spy = jest.fn(async (providerId: string, request: any) => {
      sent.push({ providerId, request });
      return chatStream(providerId);
    });
    const runner = new AutonomousStrategyRunner({ llmProvidersService: { chatStream: spy } } as any, {} as any);
    const run: any = { id: 'run-n', organizationId: 'org-1', input: 'q', steps: [], totalCost: 0, totalTokens: 0, metadata: {} };
    await runner.panel({ run, main: role('main', 'Main'), panelists: [role('panelist_1', 'Silent'), role('panelist_2', 'Talker')], judge: role('judge', 'Judge'), loopRequest: { messages: [{ role: 'user', content: 'q' }] } as any, first: 'mine', limits: {} as any });
    const prompt = sent.find((s) => s.providerId === 'p-judge').request.messages.at(-1).content as string;
    expect(prompt).not.toContain('Response from Silent');
    expect(prompt).toContain('Response from Talker:\nanswer of p-panelist_2');
  });

  it('cuts an answer only past TEAMMATE_TEXT_CHARS, and says how much was cut', async () => {
    const huge = 'x'.repeat(TEAMMATE_TEXT_CHARS + 10);
    const chatStream = jest.fn(async (providerId: string) => ({
      message: { content: providerId === 'p-judge' ? 'AGREEING: 2\nok' : huge },
      cost: 0,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }));
    const runner = new AutonomousStrategyRunner({ llmProvidersService: { chatStream } } as any, {} as any);
    const run: any = { id: 'run-2', organizationId: 'org-1', input: 'q', steps: [], totalCost: 0, totalTokens: 0, metadata: {} };
    await runner.panel({ run, main: role('main', 'Main'), panelists: [role('panelist_1', 'One')], judge: role('judge', 'Judge'), loopRequest: { messages: [{ role: 'user', content: 'q' }] } as any, first: 'short', limits: {} as any });
    const cut = run.steps.find((s: any) => s.role.name === 'One').output.content as string;
    expect(cut.startsWith('x'.repeat(TEAMMATE_TEXT_CHARS))).toBe(true);
    expect(cut).toMatch(/\(10 more characters not kept\)$/);
  });

  it('records who answered and who raised each finding on the judge step, each credit quoted and checked, with the list off the answer', async () => {
    const dpaQuote = 'personal data goes to sub-processors with no data processing agreement';
    const lienQuote = 'the lien over stored goods has no cap';
    const listed = [
      { finding: 'No data processing agreement', source: 'Clause 6.1', priority: 'high', raisedBy: [{ name: 'Dutch and EU law', quote: dpaQuote }] },
      {
        finding: 'Lien over stored goods has no cap',
        source: 'Clause 4.1',
        raisedBy: [
          { name: 'Main', quote: lienQuote },
          { name: 'Northgate side', quote: lienQuote },
          { name: 'Dutch and EU law', quote: 'the lien is capped at one month of fees' },
        ],
      },
    ];
    // The checker confirms the first two credits and refutes the third.
    const { result, run, checkCall } = await runPanel(`AGREEING: 2\n${combined}\nFINDINGS:\n${JSON.stringify(listed)}`, '["yes", "yes", "no"]');
    expect(result.content).toBe(combined);
    const judged = run.steps.find((s: any) => s.type === 'judge');
    expect(judged.output.answer).toBe(combined);
    expect(judged.output.findings).toEqual([
      { finding: 'No data processing agreement', source: 'Clause 6.1', priority: 'high', raisedBy: ['Dutch and EU law'], quotes: { 'Dutch and EU law': dpaQuote } },
      { finding: 'Lien over stored goods has no cap', source: 'Clause 4.1', raisedBy: ['Main'], quotes: { Main: lienQuote } },
    ]);
    // The made-up quote never reached the checker; the three real ones did.
    const asked = checkCall.messages.at(-1).content as string;
    expect(asked).toContain(`Quote from Dutch and EU law: "${dpaQuote}"`);
    expect(asked).not.toContain('capped at one month');
    expect(run.steps.find((s: any) => s.output?.pass === 'entailment').output).toMatchObject({ status: 'attribution_check', credits: 3, confirmed: 2 });
    expect(judged.output.reviewers).toEqual([
      { label: 'Main', roleKey: 'main' },
      { label: 'Northgate side', roleKey: 'panelist_1', model: 'm-panelist_1' },
      { label: 'Dutch and EU law', roleKey: 'panelist_2', model: 'm-panelist_2' },
    ]);
  });

  it('a check whose reply cannot be read leaves every credit unconfirmed, never counted as raised', async () => {
    const listed = [{ finding: 'Lien over stored goods has no cap', source: 'Clause 4.1', raisedBy: [{ name: 'Main', quote: 'the lien over stored goods has no cap' }] }];
    const { run } = await runPanel(`AGREEING: 2\n${combined}\nFINDINGS:\n${JSON.stringify(listed)}`, 'I think they are all fine.');
    const judged = run.steps.find((s: any) => s.type === 'judge');
    expect(judged.output.findings).toEqual([
      { finding: 'Lien over stored goods has no cap', source: 'Clause 4.1', raisedBy: [], unconfirmed: ['Main'], quotes: { Main: 'the lien over stored goods has no cap' } },
    ]);
    expect(run.steps.find((s: any) => s.output?.pass === 'entailment').output).toMatchObject({ status: 'attribution_check', credits: 1, unread: true });
  });

  it('a judge with no answer leaves the main role\'s answer, and says so', async () => {
    const { result, run } = await runPanel('');
    expect(result.content).toBe(memo('main'));
    expect(run.steps.find((s: any) => s.type === 'judge').output).toMatchObject({ fallback: 'main answer' });
  });
});

describe('best of N keeps every candidate whole', () => {
  it('records the extra candidates in full', async () => {
    const long = 'candidate text. '.repeat(40);
    const chatStream = jest.fn(async (_p: string, request: any) => ({
      message: { content: String(request.messages.at(-1)?.content).startsWith('You are a judge') ? '1' : long },
      cost: 0,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }));
    const runner = new AutonomousStrategyRunner({ llmProvidersService: { chatStream } } as any, {} as any);
    const run: any = { id: 'run-3', organizationId: 'org-1', input: 'q', steps: [], totalCost: 0, totalTokens: 0, metadata: {} };
    const r = (key: string) => ({ key, name: key, purpose: key, kind: 'model', providerId: 'p', model: 'm' }) as any;
    await runner.bestOfN({ run, main: r('main'), judge: r('checker'), loopRequest: { messages: [{ role: 'user', content: 'q' }] } as any, first: 'first', n: 2, limits: {} as any });
    expect(run.steps.find((s: any) => s.output?.status === 'candidate').output.content).toBe(long);
  });
});
