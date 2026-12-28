import * as fs from 'fs';
import * as path from 'path';

import { checkMemo, creditProblem, entailmentPrompt, parseEntailment, quoteFound } from '../strategies/attribution';
import { confirmFindings, creditsToConfirm, splitFindings, type JudgedFinding } from '../strategies/judging';

/**
 * Who caught what, checked against the panelists' own words.
 *
 * Staging run e7ef9c4f ("Contract review panel": Main on gpt-4o, Northgate
 * side on claude-sonnet-4-6, Dutch and EU law on gpt-4.1) listed 31
 * findings, about ten of them over-credited: "no DPA" on clause 6.1 marked
 * for all three when only Dutch and EU law said there is none, Northgate
 * side's computed figures credited to everyone, reviewers marked for
 * clauses they never mentioned. The answers below are that run's, whole
 * (fixtures/panel-contract-review.json), with run 11ea349e's and a control
 * built from it in which the draft has a DPA attached.
 */

interface Panel {
  labels: string[];
  answers: string[];
  judgeFindings?: unknown[];
  judgeAnswer?: string;
}
const fixture: Record<'e7ef9c4f' | '11ea349e' | 'withDpaControl', Panel> = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'panel-contract-review.json'), 'utf8'),
);

const credit = (name: string, quote: string) => ({ name, quote });
const reply = (listed: unknown[]) => `AGREEING: 3\nThe memo.\nFINDINGS:\n${JSON.stringify(listed)}`;
const read = (panel: Panel, listed: unknown[]) => splitFindings(reply(listed), panel.labels, panel.answers).findings ?? [];
/** Every credit that passed the word checks, confirmed (the entailment check said yes to all). */
const allConfirmed = (findings: JudgedFinding[]) => confirmFindings(findings, creditsToConfirm(findings).map(() => true));
const row = (findings: JudgedFinding[], finding: string) => findings.find((f) => f.finding === finding);

describe('run e7ef9c4f: a credit stands only on the reviewer\'s own words', () => {
  const panel = fixture.e7ef9c4f;
  // What an over-crediting judge lists, each credit with the quote it gives.
  const listed = [
    {
      finding: 'No data processing agreement (DPA)',
      source: '6.1',
      priority: 'high',
      raisedBy: [
        credit('Main', 'Provider can use data processors at its discretion'),
        credit('Northgate side', 'they will likely accept a standard DPA'),
        credit('Dutch and EU law', 'This clause gives no data processing agreement (DPA), no limits on sub-processors'),
      ],
    },
    {
      finding: "Sub-processors chosen at Northgate's discretion",
      source: '6.1',
      raisedBy: [
        credit('Main', 'Provider can use data processors at its discretion'),
        credit('Northgate side', 'may pass buyer names, addresses, emails and telephone numbers to any carrier partner it chooses'),
        credit('Dutch and EU law', 'Northgate can use sub-processors as it likes'),
      ],
    },
    {
      finding: "Liability cap of roughly EUR 17,100 (3 months' fees)",
      source: '5.1',
      raisedBy: [
        credit('Main', 'This is too low for potential losses'),
        credit('Northgate side', 'At EUR 0.95 × 6,000 orders × 3 months, that cap is roughly EUR 17,100'),
        credit('Dutch and EU law', 'Northgate’s liability capped at last 3 months’ fees'),
      ],
    },
    {
      finding: "Liability cap of three months' fees is too low",
      source: '5.1',
      raisedBy: [
        credit('Main', "Provider's liability is capped at fees paid in the 3 months before a claim"),
        credit('Northgate side', "Northgate's total liability in any contract year is capped at the fees we paid in the 3 months before a claim"),
        credit('Dutch and EU law', 'Could be very low relative to value of inventory/services at risk'),
      ],
    },
    {
      finding: 'Northgate liable for stock loss only on gross negligence',
      source: '4.2',
      raisedBy: [
        credit('Main', "Provider isn't responsible for stock loss unless grossly negligent"),
        credit('Northgate side', 'Northgate is only liable for its own gross negligence or wilful misconduct'),
        // In Dutch and EU law's answer, but about the liability cap: it never mentions 4.2.
        credit('Dutch and EU law', 'exclude gross negligence from the cap'),
      ],
    },
    {
      finding: 'Missed dispatch target earns only a 2% credit',
      source: '1.2',
      raisedBy: [
        credit('Main', "If Provider doesn't meet the 98% dispatch rate, we only get a 2% credit"),
        credit('Northgate side', "our sole remedy is a credit of 2% of that month's fulfilment fees"),
        // Not in Dutch and EU law's answer at all.
        credit('Dutch and EU law', 'The SLA remedy is only a 2% service credit'),
      ],
    },
    {
      finding: 'Unlimited customer indemnity',
      source: '5.3',
      raisedBy: [
        // Main's words, but about clause 5.1: Main never mentions 5.3.
        credit('Main', 'We need a higher cap to cover risk'),
        credit('Northgate side', 'We indemnify Northgate without limit against all claims arising from our products'),
        credit('Dutch and EU law', 'We indemnify Northgate for all claims related to our products, packaging, or labelling, with no cap'),
      ],
    },
    {
      finding: "Six months' minimum fees to terminate early",
      source: '7.2',
      raisedBy: [
        credit('Main', 'If we terminate the agreement early, we pay fees for 6 months'),
        credit('Northgate side', "Terminating for convenience costs 180 days' notice plus 6 months of minimum monthly fees"),
        credit('Dutch and EU law', 'To terminate early, we pay 6 months of minimum fees'),
      ],
    },
    {
      finding: 'EUR 39,600 exit fee for terminating early',
      source: '7.2',
      raisedBy: [
        credit('Main', 'If we terminate the agreement early, we pay fees for 6 months'),
        credit('Northgate side', '6,000 × EUR 1.10 × 6 = EUR 39,600'),
        credit('Dutch and EU law', 'To terminate early, we pay 6 months of minimum fees'),
      ],
    },
    {
      finding: 'Clause 8.1 not raised by Main',
      source: '8.1',
      raisedBy: [
        credit('Northgate side', 'Disputes are governed by English law and heard exclusively in London'),
        credit('Dutch and EU law', 'English law applies and London courts have exclusive jurisdiction'),
      ],
    },
  ];
  const findings = allConfirmed(read(panel, listed));

  it('credits the missing DPA to Dutch and EU law only', () => {
    expect(row(findings, 'No data processing agreement (DPA)')).toEqual({
      finding: 'No data processing agreement (DPA)',
      source: '6.1',
      priority: 'high',
      raisedBy: ['Dutch and EU law'],
      quotes: { 'Dutch and EU law': 'This clause gives no data processing agreement (DPA), no limits on sub-processors' },
    });
  });

  it('keeps the point all three made on the same clause as a finding of its own', () => {
    expect(row(findings, "Sub-processors chosen at Northgate's discretion")?.raisedBy).toEqual(['Main', 'Northgate side', 'Dutch and EU law']);
  });

  it('credits a figure only to the reviewer who wrote it', () => {
    expect(row(findings, "Liability cap of roughly EUR 17,100 (3 months' fees)")?.raisedBy).toEqual(['Northgate side']);
    expect(row(findings, 'EUR 39,600 exit fee for terminating early')?.raisedBy).toEqual(['Northgate side']);
    // The same clauses without the figure: everyone said it.
    expect(row(findings, "Liability cap of three months' fees is too low")?.raisedBy).toEqual(['Main', 'Northgate side', 'Dutch and EU law']);
    expect(row(findings, "Six months' minimum fees to terminate early")?.raisedBy).toEqual(['Main', 'Northgate side', 'Dutch and EU law']);
  });

  it('gives no credit for a clause the reviewer never mentioned, or a quote that is not there', () => {
    expect(row(findings, 'Northgate liable for stock loss only on gross negligence')?.raisedBy).toEqual(['Main', 'Northgate side']);
    expect(row(findings, 'Missed dispatch target earns only a 2% credit')?.raisedBy).toEqual(['Main', 'Northgate side']);
    expect(row(findings, 'Unlimited customer indemnity')?.raisedBy).toEqual(['Northgate side', 'Dutch and EU law']);
  });

  it('drops a remark about who did not raise something', () => {
    expect(row(findings, 'Clause 8.1 not raised by Main')).toBeUndefined();
  });

  it('keeps every standing credit\'s quote with the finding', () => {
    for (const f of findings) expect(Object.keys(f.quotes ?? {}).sort()).toEqual([...f.raisedBy].sort());
  });

  it('shows nothing of the list the judge really gave: its credits had no quotes', () => {
    expect(panel.judgeFindings).toHaveLength(31);
    expect(splitFindings(reply(panel.judgeFindings!), panel.labels, panel.answers).findings).toBeUndefined();
  });

  it('says why each refused credit did not stand', () => {
    const [main, northgate, dutch] = panel.answers;
    expect(creditProblem('No data processing agreement (DPA)', '6.1', 'Provider can use data processors at its discretion', main)).toBe('quote does not say dpa');
    expect(creditProblem('No data processing agreement (DPA)', '6.1', 'they will likely accept a standard DPA', northgate)).toBe('quote does not say it is missing');
    expect(creditProblem('Liability cap of roughly EUR 17,100', '5.1', 'Could be very low relative to value of inventory/services at risk', dutch)).toBe('quote does not say 17,100');
    expect(creditProblem('Stock loss only on gross negligence', '4.2', 'exclude gross negligence from the cap', dutch)).toBe('answer does not mention the clause');
    expect(creditProblem('SLA remedy', '1.2', 'The SLA remedy is only a 2% service credit', dutch)).toBe('quote not in the answer');
    expect(creditProblem('Anything', '6.1', '', dutch)).toBe('no quote');
  });

  it('corrects "all three" in the memo where the quotes back fewer, and notes what it cannot rewrite', () => {
    const { memo, notes } = checkMemo(panel.judgeAnswer!, findings, panel.labels);
    // 1.2: Dutch and EU law never mentioned it.
    expect(panel.judgeAnswer).toMatch(/### Clause 1\.2[^\n]*\n\n\*\*What it says:\*\*[^\n]*\n\n\*\*Why it matters:\*\* All three reviewers raised this\./);
    expect(memo).toMatch(/### Clause 1\.2[^\n]*\n\n\*\*What it says:\*\*[^\n]*\n\n\*\*Why it matters:\*\* Main and Northgate side raised this\./);
    // 6.1 and 7.2: all three did raise a point there, so the sentence stands.
    expect(memo).toMatch(/### Clause 6\.1[^\n]*\n\n\*\*What it says:\*\*[^\n]*\n\n\*\*Why it matters:\*\* All three reviewers flagged this\./);
    expect(memo).toMatch(/### Clause 7\.2[^\n]*\n\n\*\*What it says:\*\*[^\n]*\n\n\*\*Why it matters:\*\* All three reviewers raised this\./);
    // 4.2: "Dutch and EU law treated it as part of the same liability package" -- it never mentions 4.2.
    expect(notes).toContainEqual(expect.objectContaining({ source: '4.2', said: expect.stringContaining('Dutch and EU law treated it'), backedBy: ['Main', 'Northgate side'] }));
    expect(notes).toContainEqual(expect.objectContaining({ source: '1.2', said: '**Why it matters:** All three reviewers raised this.' }));
    // "All three" about clauses, not reviewers, is left alone.
    expect(memo).toContain('your lawyer should address all three as a set in one counter-proposal');
  });
});

describe('a quote that names the DPA without saying it is missing', () => {
  const dpa = (panel: Panel, listed: unknown[]) => row(allConfirmed(read(panel, listed)), 'Data processing agreement missing');

  it('run 11ea349e: Northgate side asks for a GDPR processing agreement; only Dutch and EU law says there is none', () => {
    const f = dpa(fixture['11ea349e'], [
      {
        finding: 'Data processing agreement missing',
        source: '6.1',
        raisedBy: [
          credit('Main', 'Unlimited liability might expose Larkspur to significant financial risk'),
          credit('Northgate side', 'A requirement that every sub-processor is bound by a GDPR-compliant data processing agreement'),
          credit('Dutch and EU law', 'No Data Processing Agreement (DPA) or GDPR protections'),
        ],
      },
    ]);
    expect(f?.raisedBy).toEqual(['Dutch and EU law']);
  });

  it('run e7ef9c4f: "they will likely accept a standard DPA" is a forecast, not the finding', () => {
    const f = dpa(fixture.e7ef9c4f, [
      {
        finding: 'Data processing agreement missing',
        source: '6.1',
        raisedBy: [
          credit('Northgate side', 'they will likely accept a standard DPA'),
          credit('Dutch and EU law', 'This clause gives no data processing agreement (DPA)'),
        ],
      },
    ]);
    expect(f?.raisedBy).toEqual(['Dutch and EU law']);
  });

  it('control: with a DPA attached, a "DPA missing" row has no credit left and is not shown', () => {
    const panel = fixture.withDpaControl;
    const listed = [
      {
        finding: 'Data processing agreement missing',
        source: '6.1',
        raisedBy: [
          credit('Northgate side', 'Schedule 3 already binds every sub-processor to a GDPR-compliant data processing agreement'),
          credit('Dutch and EU law', 'A Data Processing Agreement (DPA) is attached as Schedule 3'),
        ],
      },
    ];
    expect(splitFindings(reply(listed), panel.labels, panel.answers).findings).toBeUndefined();
  });

  it('control: a quote that says "no" about something else reaches the entailment check, and its "no" drops it', () => {
    const panel = fixture.withDpaControl;
    const listed = [
      { finding: 'Data processing agreement missing', source: '6.1', raisedBy: [credit('Northgate side', '"At its discretion" gives us no visibility or control')] },
    ];
    const pending = read(panel, listed);
    // Passed the word checks: unconfirmed, so it never counts as "only Northgate side caught this".
    expect(pending).toEqual([expect.objectContaining({ raisedBy: [], unconfirmed: ['Northgate side'] })]);
    expect(confirmFindings(pending, [false])).toEqual([]);
    // A check that could not run leaves it unconfirmed.
    expect(confirmFindings(pending, null)).toEqual(pending);
  });
});

describe('finding a quote', () => {
  const answer = 'Why it matters: As a Dutch/EU company, we must meet **GDPR** rules. This clause gives no data processing agreement (DPA), no limits on sub-processors.';

  it('ignores case, quote marks, markdown and spacing', () => {
    expect(quoteFound('we must meet GDPR rules. This clause gives NO data   processing agreement', answer)).toBe(true);
    expect(quoteFound('“Dutch/EU company, we must meet GDPR rules”', answer)).toBe(true);
  });

  it('lets a quote of six words or more differ by one word in ten, and a shorter one not at all', () => {
    expect(quoteFound('we must meet GDPR rules. This clause has no data processing agreement', answer)).toBe(true);
    expect(quoteFound('we must meet GDPR laws', answer)).toBe(false);
    expect(quoteFound('we must follow GDPR laws. This clause has a data processing agreement', answer)).toBe(false);
  });

  it('refuses a quote under four words', () => {
    expect(quoteFound('no DPA', answer)).toBe(false);
    expect(quoteFound('Clause 6.1', 'Clause 6.1: data')).toBe(false);
  });
});

describe('the entailment check', () => {
  it('asks about every credit, with its finding and quote', () => {
    const prompt = entailmentPrompt([{ finding: 'No DPA', source: '6.1', name: 'Northgate side', quote: 'they will likely accept a standard DPA' }]);
    expect(prompt).toContain('1. Finding: No DPA (6.1)\n   Quote from Northgate side: "they will likely accept a standard DPA"');
    expect(prompt).toMatch(/forecasts what the other side will do/);
  });

  it('reads yes/no for each item, and nothing else', () => {
    expect(parseEntailment('["yes", "No", true]', 3)).toEqual([true, false, true]);
    expect(parseEntailment('Here you go:\n```json\n["no"]\n```', 1)).toEqual([false]);
    expect(parseEntailment('["yes"]', 2)).toBeNull();
    expect(parseEntailment('["maybe"]', 1)).toBeNull();
    expect(parseEntailment('yes', 1)).toBeNull();
  });
});
