import { AgentVerifierHelper } from '../agent-verifier.helper';
import { splitEvidence } from '../checker-findings';

/**
 * Staging film 2026-12-23: the "Errors found" card showed one passage of
 * KB-150 twice, with JSON leaking into both:
 *   Evidence: excerpt":"Return any grinder…
 *   Evidence: KB-150 "excerpt": "…"
 * A checker's evidence is stored as the quote, with the source it names apart.
 */
const QUOTE = 'Return any grinder within 30 days of delivery for a full refund, even if you have used it.';

describe('splitEvidence', () => {
  it('strips a leaked JSON key from the front of the quote', () => {
    expect(splitEvidence(`excerpt":"${QUOTE}`)).toEqual({ quote: QUOTE });
    expect(splitEvidence(`excerpt":"${QUOTE}"}`)).toEqual({ quote: QUOTE });
  });

  it('takes a leading source id apart from the quote', () => {
    expect(splitEvidence(`KB-150 "excerpt": "${QUOTE}"`)).toEqual({ quote: QUOTE, source: 'KB-150' });
  });

  it('reads JSON and objects, and the way a checker quotes', () => {
    expect(splitEvidence(JSON.stringify({ source: 'KB-150', excerpt: QUOTE }))).toEqual({ quote: QUOTE, source: 'KB-150' });
    expect(splitEvidence({ id: 'KB-150', quote: QUOTE })).toEqual({ quote: QUOTE, source: 'KB-150' });
    expect(splitEvidence(`"source":"KB-150","excerpt":"${QUOTE}"`)).toEqual({ quote: QUOTE, source: 'KB-150' });
    expect(splitEvidence(`body: "${QUOTE}" (KB-150)`)).toEqual({ quote: QUOTE, source: 'KB-150' });
  });

  it('leaves plain evidence alone, collapsing its spacing', () => {
    expect(splitEvidence('COVID-19 cases   rose in May.')).toEqual({ quote: 'COVID-19 cases rose in May.' });
    expect(splitEvidence('')).toEqual({ quote: '' });
  });
});

describe('readFailures stores the quote and its source apart', () => {
  it('for both film shapes, the same quote and no JSON', () => {
    const helper = new AgentVerifierHelper({} as any);
    const { failures } = helper.readFailures(
      {
        verdict: 'fail',
        failures: [
          { rule: 'label not free from Switzerland', claim: '2. Customer pays nothing for the return – Yes', evidence: `excerpt":"${QUOTE}` },
          { rule: 'label not free from Switzerland', claim: '2. Customer pays nothing for the return – Yes', evidence: `KB-150 "excerpt": "${QUOTE}"` },
          { rule: 'label not free from Switzerland', evidence: { source: 'KB-150', excerpt: QUOTE } },
        ],
      } as any,
      'checker-a',
    );
    expect(failures.map((f) => [f.evidence, f.source])).toEqual([
      [QUOTE, undefined],
      [QUOTE, 'KB-150'],
      [QUOTE, 'KB-150'],
    ]);
  });
});
