import * as fs from 'fs';
import * as path from 'path';

import { AutonomousStrategyRunner } from '../autonomous-strategy.runner';
import { checkMemo, creditProblem, parseRecall, recallPrompt, type RecallEntry } from '../strategies/attribution';
import { applyRecall, confirmFindings, creditsToConfirm, markExclusive, splitFindings, type JudgedFinding } from '../strategies/judging';

/**
 * Who caught what, read from every answer whole (the recall pass).
 *
 * Staging run 8399e189 ("Contract review panel": Main, Northgate side,
 * Dutch and EU law, a judge) credited every figure correctly but missed
 * reviewers who did raise a point: the DPA row said "Only Dutch and EU law
 * caught this" while Northgate side had written "Add a data processing
 * agreement (DPA) as a schedule -- this is a legal requirement under GDPR
 * Article 28 anyway", and the memo rewrite turned "All three reviewers
 * raised the lien risk" into "Only Northgate side raised the lien risk".
 * Runs e7ef9c4f and 11ea349e are the counter-cases: there Northgate side
 * only forecast that the other side would accept a DPA, or asked that
 * sub-processors be bound by one, and the DPA stays Dutch and EU law's
 * alone. The answers are those runs' own, whole
 * (fixtures/panel-contract-review.json); the recall replies are what a
 * reader of each answer returns, with every quote copied from it.
 */

interface Panel {
  labels: string[];
  answers: string[];
  judgeFindings?: unknown[];
  judgeAnswer?: string;
}
const fixture: Record<'e7ef9c4f' | '11ea349e' | '8399e189', Panel> = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'panel-contract-review.json'), 'utf8'),
);

const q = (quote: string): RecallEntry => ({ quote });
const reply = (listed: unknown[]) => `AGREEING: 3\nThe memo.\nFINDINGS:\n${JSON.stringify(listed)}`;
/** The judge's list read with every finding kept, the recall pass folded in, every credit confirmed, "only" marked. */
function attribute(panel: Panel, listed: unknown[], recall: Array<RecallEntry[] | null>, verdict: (item: { name: string; finding: string }) => boolean = () => true): JudgedFinding[] {
  const judged = splitFindings(reply(listed), panel.labels, panel.answers, { keepUncredited: true }).findings ?? [];
  const recalled = applyRecall(judged, panel.labels, panel.answers, recall);
  return markExclusive(confirmFindings(recalled, creditsToConfirm(recalled).map(verdict)), panel.labels);
}
const row = (findings: JudgedFinding[], start: string) => findings.find((f) => f.finding.startsWith(start));

describe('the "missing" rule: an ask to add X raises "X is missing"; a forecast or an ask of a third party does not', () => {
  const [, northgate8399] = fixture['8399e189'].answers;
  const [, northgateE7ef] = fixture.e7ef9c4f.answers;
  const [, northgate11ea] = fixture['11ea349e'].answers;

  it('run 8399e189: "Add a data processing agreement (DPA) as a schedule" says the DPA is missing', () => {
    expect(
      creditProblem(
        'Clause 6.1 no GDPR data processing agreement',
        '6.1',
        'Add a data processing agreement (DPA) as a schedule — this is a legal requirement under GDPR Article 28 anyway.',
        northgate8399,
      ),
    ).toBeNull();
  });

  it('run 8399e189: "adding a formal DPA is likely already on their compliance team\'s list" is a forecast', () => {
    expect(
      creditProblem(
        'Clause 6.1 no data processing agreement (DPA)',
        '6.1',
        "adding a formal DPA is likely already on their compliance team's list; they may just not have attached it yet.",
        northgate8399,
      ),
    ).toBe('quote does not say it is missing');
  });

  it('run e7ef9c4f: "they will likely accept a standard DPA" is a forecast', () => {
    expect(creditProblem('Clause 6.1 no data processing agreement (DPA)', '6.1', 'they will likely accept a standard DPA', northgateE7ef)).toBe(
      'quote does not say it is missing',
    );
  });

  it('run 11ea349e: sub-processors bound by a data processing agreement is a requirement on a third party', () => {
    expect(
      creditProblem('Data processing agreement missing', '6.1', 'A requirement that every sub-processor is bound by a GDPR-compliant data processing agreement', northgate11ea),
    ).toBe('quote does not say it is missing');
  });

  it('run 11ea349e: an ask to add something else ("adding a sub-processor list") does not say the DPA is missing', () => {
    expect(
      creditProblem('Data processing agreement missing', '6.1', 'adding a sub-processor list is now standard practice and they will have one ready', northgate11ea),
    ).toBe('quote does not say it is missing');
  });

  it('a DPA that "is attached" is not an ask to add one', () => {
    expect(creditProblem('Data processing agreement missing', '6.1', 'A Data Processing Agreement (DPA) is attached as Schedule 3', 'Clause 6.1: A Data Processing Agreement (DPA) is attached as Schedule 3.')).toBe(
      'quote does not say it is missing',
    );
  });
});

describe('run 8399e189: credits read from every answer, not the judge\'s memory', () => {
  const panel = fixture['8399e189'];
  // One reader per reviewer, one entry per finding, in the judge's order.
  const recall: RecallEntry[][] = [
    // Main
    [
      q('1. Not yet. 2. Must change before signing'),
      q('We indemnify Provider for all claims arising from our products, packaging, or labeling.'),
      'not_raised',
      'not_raised',
      'not_raised',
      'not_raised',
      'unsure',
      q("Provider can increase fees by up to 9% with 30 days' notice each year."),
      'unsure',
      'not_raised',
      'not_raised',
    ],
    // Northgate side
    [
      q('Do not sign as drafted. Several clauses expose Larkspur to uncapped or disproportionate financial and data risk.'),
      q('This is completely open-ended. A single product liability claim or customs dispute could wipe out far more than the contract is worth.'),
      q('At 6,000 orders × EUR 0.95 = roughly EUR 5,700/month in pick-and-pack alone, the cap sits around EUR 17,100.'),
      q('Cap at 12 months of fees, or at the value of stock held, whichever is higher.'),
      q('Add a right for Larkspur to pay the disputed sum into escrow to release the stock while the dispute is resolved.'),
      q('Add a data processing agreement (DPA) as a schedule — this is a legal requirement under GDPR Article 28 anyway.'),
      q("give Larkspur 14 days' notice before adding a new one"),
      q("Northgate can raise all fees by up to 9% once per contract year with only 30 days' notice."),
      q('Add a right to terminate for convenience without the clause 7.2 fee if Northgate misses the SLA for three consecutive months.'),
      q('EUR 39,600 is a large deterrent to leaving'),
      q('Litigating in London post-Brexit is slower and more expensive for us.'),
    ],
    // Dutch and EU law
    [
      q('Not yet. Significant risks in liability, GDPR, fees, and governing law.'),
      q('Unlimited indemnity is high risk, especially with no carve-outs for Northgate’s own mistakes'),
      // Says the cap is three months' fees, never the EUR 17,100 figure.
      q("Northgate’s total liability capped at 3 months' fees per claim per year."),
      q('Cap at higher of 12 months’ fees or insured value of stock.'),
      'not_raised',
      q('Missing a GDPR-compliant data processing agreement (DPA).'),
      'not_raised',
      q('Northgate can raise all fees once a year by up to 9% with 30 days’ notice.'),
      q('Higher credits for frequent or major failures, or right to terminate for repeated SLA misses.'),
      // Raises the exit fee, never the EUR 39,600 figure.
      q('If we end early for convenience, owe 6 months’ minimum fees.'),
      q('Brexit makes UK judgments harder to enforce in the EU.'),
    ],
  ];
  const findings = attribute(panel, panel.judgeFindings!, recall);
  const all = ['Main', 'Northgate side', 'Dutch and EU law'];

  it('the judge listed 11 findings and every one is still there', () => {
    expect(panel.judgeFindings).toHaveLength(11);
    expect(findings).toHaveLength(11);
  });

  it('credits the missing DPA to Dutch and EU law AND Northgate side, with no "only"', () => {
    const dpa = row(findings, 'Clause 6.1 no GDPR data processing agreement')!;
    expect(dpa.raisedBy).toEqual(['Northgate side', 'Dutch and EU law']);
    expect(dpa.quotes?.['Northgate side']).toMatch(/^Add a data processing agreement \(DPA\) as a schedule/);
    expect(dpa.exclusive).toBeUndefined();
  });

  it('adds the credits the judge missed: Main on "not yet" and 3.3, Northgate side on 3.3', () => {
    expect(row(findings, 'Sign or not')?.raisedBy).toEqual(all);
    expect(row(findings, 'Clause 3.3')?.raisedBy).toEqual(all);
  });

  it('still credits a figure only to the reviewer who worked it out, and then says "only"', () => {
    for (const start of ['Clause 5.1 liability cap too low', 'Clause 7.2 early termination fee EUR 39,600']) {
      expect(row(findings, start)).toMatchObject({ raisedBy: ['Northgate side'], exclusive: true });
    }
    expect(row(findings, 'Clause 4.1 escrow')).toMatchObject({ raisedBy: ['Northgate side'], exclusive: true });
  });

  it('says no "only" when another reader was unsure', () => {
    // Main asks for "notification of changes" to sub-processors: maybe the 14-day point, maybe not.
    const notice = row(findings, 'Clause 6.1 14-day notice')!;
    expect(notice.raisedBy).toEqual(['Northgate side']);
    expect(notice.exclusive).toBeUndefined();
  });

  it('marks exactly the findings one reviewer raised and every other was checked for', () => {
    expect(findings.filter((f) => f.exclusive).map((f) => f.finding)).toEqual([
      'Clause 5.1 liability cap too low, approx EUR 17,100',
      'Clause 4.1 escrow mechanism to release stock during dispute',
      'Clause 7.2 early termination fee EUR 39,600',
    ]);
  });

  it('keeps every standing credit\'s quote with the finding', () => {
    for (const f of findings) expect(Object.keys(f.quotes ?? {}).sort()).toEqual([...f.raisedBy].sort());
  });

  describe('the memo', () => {
    const { memo, notes } = checkMemo(panel.judgeAnswer!, findings, panel.labels, panel.answers);

    it('writes no "Only" of its own: every "only" sentence is one the judge wrote', () => {
      const onlySentences = (text: string) => text.split(/\n|(?<=[.!?])\s+/).filter((s) => /\bonly\b/i.test(s));
      const before = new Set(onlySentences(panel.judgeAnswer!));
      for (const s of onlySentences(memo)) expect(before.has(s)).toBe(true);
      expect(memo).not.toContain('Only Northgate side raised the lien risk');
      expect(memo).not.toContain('Only Northgate side raised the exit fee');
    });

    it('keeps "all three" where every reviewer raised the clause: 4.1 lien, 3.3, 1.2, 6.1', () => {
      expect(memo).toContain('*(All three reviewers raised the lien risk; only Northgate side raised the escrow mechanism specifically.)*');
      expect(memo).toMatch(/### Clause 3\.3[\s\S]*?\*\(All three reviewers raised this\.\)\*/);
      expect(memo).toContain('*(All three reviewers raised the inadequacy of the 2% credit.');
      expect(memo).toContain('*(All three reviewers raised this. Only Northgate side mentioned the 14-day notice period specifically.)*');
      // And does not list them as going further than the answers.
      for (const source of ['4.1', '6.1', '3.3', '1.2', '2.2']) expect(notes.filter((n) => n.source === source)).toEqual([]);
    });

    it('names who raised the exit fee where Main never mentions 7.2, in plain form', () => {
      expect(memo).toContain('*(Northgate side and Dutch and EU law raised the exit fee.');
    });

    it('takes out "agreed on the substance of every major risk", and notes it', () => {
      expect(panel.judgeAnswer).toContain('The three reviewers agreed on the substance of every major risk.');
      expect(memo).not.toContain('every major risk');
      expect(memo).toContain('Their differences were matters of emphasis');
      expect(notes).toContainEqual(expect.objectContaining({ said: 'The three reviewers agreed on the substance of every major risk.', backedBy: [] }));
    });

    it('notes the made-up claim about Main on clause 5.1', () => {
      expect(notes).toContainEqual(expect.objectContaining({ source: '5.1', said: expect.stringContaining('Main listed it implicitly') }));
    });
  });
});

describe('run 8399e189: three kinds of DPA statement, where the judge lists them apart', () => {
  const panel = fixture['8399e189'];
  const missingDutch = 'Missing a GDPR-compliant data processing agreement (DPA).';
  const askDutch = 'Add a GDPR-compliant DPA.';
  const askNorthgate = 'Add a data processing agreement (DPA) as a schedule — this is a legal requirement under GDPR Article 28 anyway.';
  const forecastNorthgate = "adding a formal DPA is likely already on their compliance team's list; they may just not have attached it yet.";
  // (a) found missing, (b) asked for as a schedule, (c) what the other side would do.
  const listed = [
    { finding: 'No GDPR data processing agreement in the draft', source: '6.1', raisedBy: [{ name: 'Dutch and EU law', quote: missingDutch }] },
    { finding: 'Ask for a GDPR DPA as a schedule', source: '6.1', raisedBy: [{ name: 'Northgate side', quote: askNorthgate }] },
    { finding: 'Northgate likely to accept adding a DPA', source: '6.1', raisedBy: [{ name: 'Northgate side', quote: forecastNorthgate }] },
  ];
  const recall = (mainOnForecast: RecallEntry = 'not_raised'): RecallEntry[][] => [
    ['not_raised', 'not_raised', mainOnForecast],
    [q(askNorthgate), q(askNorthgate), q(forecastNorthgate)],
    [q(missingDutch), q(askDutch), 'not_raised'],
  ];

  it('(a) "missing" counts, and so does (b) an ask to add it, for both reviewers: no "only"', () => {
    const [missing, ask] = attribute(panel, listed, recall());
    expect(missing).toMatchObject({ raisedBy: ['Northgate side', 'Dutch and EU law'], quotes: { 'Northgate side': askNorthgate, 'Dutch and EU law': missingDutch } });
    expect(ask).toMatchObject({ raisedBy: ['Northgate side', 'Dutch and EU law'], quotes: { 'Northgate side': askNorthgate, 'Dutch and EU law': askDutch } });
    expect(missing.exclusive).toBeUndefined();
    expect(ask.exclusive).toBeUndefined();
  });

  it('(c) the forecast never counts as "missing", only as its own finding', () => {
    // It names the DPA and says "not", but forecasts what the other side has done.
    expect(creditProblem('No data processing agreement (DPA) in the draft', '6.1', forecastNorthgate, panel.answers[1])).toBe('quote does not say it is missing');
    expect(creditProblem(listed[0].finding, '6.1', forecastNorthgate, panel.answers[1])).not.toBeNull();
    const forecast = attribute(panel, listed, recall())[2];
    expect(forecast).toMatchObject({ raisedBy: ['Northgate side'], quotes: { 'Northgate side': forecastNorthgate } });
  });

  it('"only" on the forecast row needs every other reviewer checked: yes when both said "not raised", no when one was unsure', () => {
    expect(attribute(panel, listed, recall())[2].exclusive).toBe(true);
    expect(attribute(panel, listed, recall('unsure'))[2].exclusive).toBeUndefined();
  });
});

describe('runs e7ef9c4f and 11ea349e: the DPA stays Dutch and EU law\'s alone', () => {
  const listed = (dutchQuote: string) => [{ finding: 'Data processing agreement missing', source: '6.1', priority: 'high', raisedBy: [{ name: 'Dutch and EU law', quote: dutchQuote }] }];

  it('11ea349e: Northgate side\'s sub-processor requirement is refused, and "only" stands', () => {
    const [f] = attribute(fixture['11ea349e'], listed('No Data Processing Agreement (DPA) or GDPR protections'), [
      ['not_raised'],
      [q('A requirement that every sub-processor is bound by a GDPR-compliant data processing agreement')],
      [q('No Data Processing Agreement (DPA) or GDPR protections')],
    ]);
    expect(f).toMatchObject({ raisedBy: ['Dutch and EU law'], exclusive: true });
  });

  it('11ea349e: so is "adding a sub-processor list"', () => {
    const [f] = attribute(fixture['11ea349e'], listed('No Data Processing Agreement (DPA) or GDPR protections'), [
      ['not_raised'],
      [q('adding a sub-processor list is now standard practice and they will have one ready')],
      ['not_raised'],
    ]);
    // The recall reader missed Dutch and EU law; the judge's checked credit stands for it.
    expect(f).toMatchObject({ raisedBy: ['Dutch and EU law'], exclusive: true });
  });

  it('e7ef9c4f: Northgate side\'s forecast is refused, and "only" stands', () => {
    const [f] = attribute(fixture.e7ef9c4f, listed('This clause gives no data processing agreement (DPA)'), [
      ['not_raised'],
      [q('they will likely accept a standard DPA')],
      [q('This clause gives no data processing agreement (DPA), no limits on sub-processors')],
    ]);
    expect(f).toMatchObject({ raisedBy: ['Dutch and EU law'], exclusive: true });
  });

  it('no "only" when a reader was unsure, or its check failed', () => {
    const unsure = attribute(fixture.e7ef9c4f, listed('This clause gives no data processing agreement (DPA)'), [['not_raised'], ['unsure'], ['not_raised']]);
    expect(unsure[0]).toMatchObject({ raisedBy: ['Dutch and EU law'] });
    expect(unsure[0].exclusive).toBeUndefined();
    const failed = attribute(fixture.e7ef9c4f, listed('This clause gives no data processing agreement (DPA)'), [['not_raised'], null, ['not_raised']]);
    expect(failed[0].exclusive).toBeUndefined();
  });

  it('no "only" for a quote that is not in the answer at all: the reader may have misquoted a real point', () => {
    const [f] = attribute(fixture.e7ef9c4f, listed('This clause gives no data processing agreement (DPA)'), [
      ['not_raised'],
      [q('There is no data processing agreement in this draft at all')],
      ['not_raised'],
    ]);
    expect(f.exclusive).toBeUndefined();
  });

  it('an entailment "no" counts as checked and not raised', () => {
    const panel = fixture.e7ef9c4f;
    const [f] = attribute(
      panel,
      listed('This clause gives no data processing agreement (DPA)'),
      // Passes the word checks (it says "not", names no figure), but is about another point.
      [['not_raised'], [q("Using an unapproved sub-processor is our breach, not Northgate's.")], ['not_raised']],
      ({ name }) => name === 'Dutch and EU law',
    );
    expect(f).toMatchObject({ raisedBy: ['Dutch and EU law'], exclusive: true });
  });
});

describe('the recall prompt and its reply', () => {
  it('asks one reviewer about every finding, over its whole answer, with the missing rule', () => {
    const prompt = recallPrompt('Northgate side', 'THE WHOLE ANSWER', [
      { finding: 'No DPA', source: '6.1', hint: 'Add a data processing agreement' },
      { finding: 'Cap too low' },
    ]);
    expect(prompt).toContain('"Northgate side"');
    expect(prompt).toContain('1. No DPA (6.1)\n   (Another reader quoted: "Add a data processing agreement". Check it; it may be wrong.)');
    expect(prompt).toContain('2. Cap too low');
    expect(prompt).toMatch(/A recommendation to add something \("Add a DPA as a schedule"\) does say that thing is missing\./);
    expect(prompt).toMatch(/forecast of what the other side will do/);
    expect(prompt).toMatch(/"not raised"/);
    expect(prompt).toMatch(/"unsure"/);
    expect(prompt.endsWith('The answer of Northgate side:\nTHE WHOLE ANSWER')).toBe(true);
  });

  it('reads a quote, "not raised" or "unsure" for each finding, and nothing else', () => {
    expect(parseRecall('```json\n[{"quote": "Add a DPA as a schedule"}, "not raised", "Unsure", {"status": "not_raised"}]\n```', 4)).toEqual([
      { quote: 'Add a DPA as a schedule' },
      'not_raised',
      'unsure',
      'not_raised',
    ]);
    expect(parseRecall('["not raised"]', 2)).toBeNull();
    expect(parseRecall('["maybe"]', 1)).toBeNull();
    expect(parseRecall('[{"quote": ""}]', 1)).toBeNull();
    expect(parseRecall('no list here', 1)).toBeNull();
  });
});

describe('an autonomous panel runs the recall pass', () => {
  const role = (key: string, name: string) =>
    ({ key, name, purpose: key === 'judge' ? 'judge' : key === 'main' ? 'main' : 'panelist', kind: 'model', providerId: `p-${key}`, model: `m-${key}` }) as any;
  const answers: Record<string, string> = {
    main: 'Clause 6.1: personal data goes to sub-processors at their discretion. Clause 4.1: the lien over stored goods has no cap.',
    'p-panelist_1': 'Clause 6.1: Add a data processing agreement (DPA) as a schedule, this is a legal requirement under GDPR.',
    'p-panelist_2': 'Clause 6.1: Missing a GDPR-compliant data processing agreement (DPA) for buyer data.',
  };
  const listed = [{ finding: 'No GDPR data processing agreement', source: '6.1', raisedBy: [{ name: 'Dutch and EU law', quote: 'Missing a GDPR-compliant data processing agreement (DPA)' }] }];
  const recallReply: Record<string, string> = {
    Main: '["not raised"]',
    'Northgate side': '[{"quote": "Add a data processing agreement (DPA) as a schedule, this is a legal requirement under GDPR"}]',
    'Dutch and EU law': '[{"quote": "Missing a GDPR-compliant data processing agreement (DPA) for buyer data"}]',
  };

  async function run(opts: { cheapFails?: boolean } = {}) {
    const sent: Array<{ providerId: string | undefined; request: any }> = [];
    const chatStream = jest.fn(async (providerId: string | undefined, request: any) => {
      sent.push({ providerId, request });
      const text = String(request.messages.at(-1)?.content);
      const reviewer = /^Below is the full answer of one reviewer, "([^"]+)"/.exec(text)?.[1];
      if (reviewer && !providerId && opts.cheapFails) throw new Error('no route');
      const content = reviewer
        ? recallReply[reviewer]
        : text.startsWith('Each item is a finding')
          ? '["yes", "yes"]'
          : providerId === 'p-judge'
            ? `AGREEING: 2\nThe memo.\nFINDINGS:\n${JSON.stringify(listed)}`
            : answers[providerId!];
      return { message: { content }, cost: 0.001, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    });
    const runner = new AutonomousStrategyRunner({ llmProvidersService: { chatStream } } as any, {} as any);
    const r: any = { id: 'run-r', organizationId: 'org-1', input: 'q', steps: [], totalCost: 0, totalTokens: 0, metadata: {} };
    await runner.panel({
      run: r,
      main: role('main', 'Main'),
      panelists: [role('panelist_1', 'Northgate side'), role('panelist_2', 'Dutch and EU law')],
      judge: role('judge', 'Judge'),
      loopRequest: { messages: [{ role: 'user', content: 'q' }] } as any,
      first: answers.main,
      limits: {} as any,
    });
    return { run: r, sent };
  }

  it('asks the cheapest routable model once per reviewer, records each call with its cost, and credits what it found', async () => {
    const { run: r, sent } = await run();
    const recallCalls = sent.filter((s) => /^Below is the full answer/.test(String(s.request.messages.at(-1)?.content)));
    expect(recallCalls).toHaveLength(3);
    for (const c of recallCalls) {
      expect(c.providerId).toBeUndefined();
      expect(c.request.routing).toMatchObject({ objective: 'cheapest' });
      expect(c.request.routing.minContextLength).toBeGreaterThanOrEqual(16_000);
    }
    const steps = r.steps.filter((s: any) => s.output?.pass === 'recall');
    expect(steps.map((s: any) => s.output.reviewer)).toEqual(['Main', 'Northgate side', 'Dutch and EU law']);
    for (const s of steps) expect(s).toMatchObject({ role: { key: 'attribution_check' }, cost: 0.001, output: { status: 'attribution_check' } });
    expect(r.metadata.roleCosts.attribution_check).toMatchObject({ name: 'Attribution check', calls: 3 });
    const judged = r.steps.find((s: any) => s.type === 'judge');
    expect(judged.output.findings).toEqual([
      {
        finding: 'No GDPR data processing agreement',
        source: '6.1',
        raisedBy: ['Northgate side', 'Dutch and EU law'],
        quotes: {
          'Northgate side': 'Add a data processing agreement (DPA) as a schedule, this is a legal requirement under GDPR',
          'Dutch and EU law': 'Missing a GDPR-compliant data processing agreement (DPA) for buyer data',
        },
      },
    ]);
  });

  it('tries the judge\'s model when the cheap call fails', async () => {
    const { run: r, sent } = await run({ cheapFails: true });
    const onJudge = sent.filter((s) => s.providerId === 'p-judge' && /^Below is the full answer/.test(String(s.request.messages.at(-1)?.content)));
    expect(onJudge).toHaveLength(3);
    expect(r.steps.filter((s: any) => s.output?.pass === 'recall' && s.output.unread)).toHaveLength(3);
    expect(r.steps.find((s: any) => s.type === 'judge').output.findings[0].raisedBy).toEqual(['Northgate side', 'Dutch and EU law']);
  });
});
