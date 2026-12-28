/**
 * Checking a panel judge's "who raised what" against the panelists' own
 * answers, so the run view's comparison is checked, not trusted.
 *
 * Run e7ef9c4f's judge listed 31 findings and over-credited about ten: it
 * marked all three reviewers for "no DPA" on clause 6.1 when only Dutch
 * and EU law said so, credited Northgate side's EUR 17,100 figure to
 * everyone, and marked reviewers for clauses they never mentioned. A judge
 * that credits a reviewer must now quote that reviewer's own words, and a
 * credit stands only when:
 *
 * - the quote is in that reviewer's full answer (quoteFound: same words in
 *   the same order once case, quote marks, dashes, markdown and spacing
 *   are set aside; a quote of six or more words may differ by one word in
 *   ten);
 * - every figure and abbreviation the finding names (17,100, 12, DPA,
 *   GDPR...) is in the quote: a reviewer who did not say the figure did
 *   not make that point (anchorsMissing);
 * - a finding that something is missing has a quote that says so
 *   (absenceUnsaid);
 * - when the finding names its clause, the reviewer's answer mentions that
 *   clause somewhere (mentionsClause).
 *
 * A credit that passes is then put to a model, all at once
 * (entailmentPrompt): does the quote state the finding, or only touch the
 * same subject? A "no" drops the credit; a check that could not run leaves
 * the credit unconfirmed, shown but never counted towards "only X caught
 * this". A finding left with no credit that stands is dropped.
 */

/** Lower case, plain quote marks and dashes, no markdown emphasis, single spaces. */
export function normalizeForQuote(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’‚‛′`]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[*_#>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The words of a text: runs of letters and digits, numbers kept whole (17,100 and 6.1 are one word each). */
export function quoteTokens(s: string): string[] {
  return normalizeForQuote(s).match(/\d+(?:[.,]\d+)*|[\p{L}\p{N}]+/gu) ?? [];
}

const MIN_QUOTE_WORDS = 4;
const FUZZY_FROM_WORDS = 6;
const FUZZY_OVERLAP = 0.9;

/**
 * Whether `quote` occurs in `answer`. Four words at least; the words must
 * appear in order and next to each other. From six words on, a stretch of
 * the answer as long as the quote that shares nine in ten of its words
 * (counted with repeats) also counts, so a judge that drops or swaps a
 * word is not punished for it.
 */
export function quoteFound(quote: string, answer: string): boolean {
  const q = quoteTokens(quote);
  if (q.length < MIN_QUOTE_WORDS) return false;
  const a = quoteTokens(answer);
  if (a.length < q.length) return false;
  for (let i = 0; i + q.length <= a.length; i++) {
    let same = true;
    for (let j = 0; j < q.length && same; j++) same = a[i + j] === q[j];
    if (same) return true;
  }
  if (q.length < FUZZY_FROM_WORDS) return false;
  const want = new Map<string, number>();
  for (const t of q) want.set(t, (want.get(t) ?? 0) + 1);
  const need = Math.ceil(q.length * FUZZY_OVERLAP);
  for (let i = 0; i + q.length <= a.length; i++) {
    const left = new Map(want);
    let hit = 0;
    for (let j = 0; j < q.length; j++) {
      const n = left.get(a[i + j]);
      if (n) {
        left.set(a[i + j], n - 1);
        hit++;
      }
    }
    if (hit >= need) return true;
  }
  return false;
}

/** Clause-style references (6.1, 4.2) in a text. */
export function clauseRefs(s: string): string[] {
  return Array.from(new Set(s.match(/(?<![\d.])\d+(?:\.\d+)+/g) ?? []));
}

const CURRENCY_CODES = new Set(['EUR', 'USD', 'GBP', 'CHF']);

/**
 * What the finding names that a reviewer must have said to make that
 * point: its figures (17,100; 12; 9%) and abbreviations (DPA, GDPR, SLA),
 * leaving out the clause numbers in `source` (those are checked against
 * the whole answer) and currency codes (a reviewer may write the sign).
 */
export function findingAnchors(finding: string, source?: string): string[] {
  const clauses = new Set(clauseRefs(source ?? ''));
  const numbers = (finding.match(/\d+(?:[.,]\d+)*/g) ?? []).filter((n) => !clauses.has(n));
  const acronyms = (finding.match(/\b[A-Z]{2,6}s?\b/g) ?? []).map((a) => a.replace(/s$/, '')).filter((a) => !CURRENCY_CODES.has(a));
  return Array.from(new Set([...numbers, ...acronyms.map((a) => a.toLowerCase())]));
}

/** Anchors of the finding that the quote does not contain. */
export function anchorsMissing(finding: string, source: string | undefined, quote: string): string[] {
  const words = new Set(quoteTokens(quote).map((t) => t.replace(/s$/, '')));
  const plain = (n: string) => n.replace(/[.,]/g, '');
  const numbers = new Set(quoteTokens(quote).filter((t) => /^\d/.test(t)).map(plain));
  return findingAnchors(finding, source).filter((a) => (/^\d/.test(a) ? !numbers.has(plain(a)) : !words.has(a)));
}

/**
 * Whether an answer mentions any clause the source names: the clause
 * itself (6.1), or its whole section by number ("Clause 6 – Personal
 * Data", "6. PERSONAL DATA"), as run 11ea349e's Dutch and EU law reviewer
 * wrote it. "4.1 LIEN" is not a mention of 4.2. A source with no clause
 * numbers (a schedule, "the whole agreement") asks nothing.
 */
export function mentionsClause(source: string | undefined, answer: string): boolean {
  const wanted = clauseRefs(source ?? '');
  if (!wanted.length) return true;
  const said = new Set(clauseRefs(answer));
  if (wanted.some((c) => said.has(c))) return true;
  return wanted.some((c) => {
    const section = c.split('.')[0];
    return (
      new RegExp(`\\b(?:clause|section|article|§)\\s*${section}(?!\\.?\\d)`, 'i').test(answer) ||
      // A section heading in capitals; "1. Not yet" is a numbered list, not section 1.
      new RegExp(`^[\\s#*]*${section}\\.?\\s+[A-Z]{3,}\\b`, 'm').test(answer)
    );
  });
}

const ABSENCE = /\b(no|not|none|never|missing|without|lacks?|lacking|absent|fails?|omits?|nothing)\b|n't\b/i;

/**
 * A finding that says something is missing ("no DPA") is made only by a
 * quote that says so too. Northgate side's "they will likely accept a
 * standard DPA" (a forecast) and "every sub-processor is bound by a
 * GDPR-compliant data processing agreement" (an ask) name the DPA without
 * saying the contract has none.
 */
export function absenceUnsaid(finding: string, quote: string): boolean {
  return ABSENCE.test(normalizeForQuote(finding)) && !ABSENCE.test(normalizeForQuote(quote));
}

/** Why a credit did not stand, or null when it does. */
export function creditProblem(finding: string, source: string | undefined, quote: string, answer: string): string | null {
  if (!quote.trim()) return 'no quote';
  if (!quoteFound(quote, answer)) return 'quote not in the answer';
  const missing = anchorsMissing(finding, source, quote);
  if (missing.length) return `quote does not say ${missing.join(', ')}`;
  if (absenceUnsaid(finding, quote)) return 'quote does not say it is missing';
  if (!mentionsClause(source, answer)) return 'answer does not mention the clause';
  return null;
}

/** A credit with the reviewer's own words behind it. */
export interface Credit {
  name: string;
  quote: string;
}

/**
 * The second check, by a model: does each quote state its finding, or only
 * touch the same clause? A quote can be in the answer, carry the figure and
 * still make another point. One call for every credit that passed the
 * checks above.
 */
export function entailmentPrompt(items: Array<{ finding: string; source?: string; name: string; quote: string }>): string {
  return [
    'Each item is a finding from a contract review and a quote from one reviewer.',
    'For each, answer whether the quote itself states that finding: "yes" only if',
    'someone reading the quote alone would know this reviewer made that point.',
    'Answer "no" when the quote only names the same clause or subject, asks for',
    'something related, forecasts what the other side will do, or makes a',
    'different point.',
    '',
    'Reply with only a JSON array of "yes" or "no", one per item, in order.',
    '',
    ...items.map(
      (it, i) => `${i + 1}. Finding: ${it.finding}${it.source ? ` (${it.source})` : ''}\n   Quote from ${it.name}: "${it.quote}"`,
    ),
  ].join('\n');
}

/** The checker's verdicts, one per item, or null when its reply cannot be read as exactly that. */
export function parseEntailment(raw: string, count: number): boolean[] | null {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== count) return null;
  const out: boolean[] = [];
  for (const v of parsed) {
    if (v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'yes')) out.push(true);
    else if (v === false || (typeof v === 'string' && v.trim().toLowerCase() === 'no')) out.push(false);
    else return null;
  }
  return out;
}

/**
 * Memo sentences that claim agreement ("All three reviewers flagged this")
 * for a clause whose checked credits name fewer reviewers. The phrase
 * naming everyone is replaced by the reviewers the quotes back; a claim
 * that cannot be rewritten that simply (a "both", a reviewer named for a
 * clause no quote backs) is returned as a note, so the run view can say
 * the memo goes further than the answers.
 */
export interface MemoNote {
  source: string;
  said: string;
  backedBy: string[];
}

// "All three reviewers", "every reviewer", or a bare "all three" as the
// subject of a raising verb; "address all three as a set" is about clauses.
const ALL_PHRASE =
  /\b(all (?:three|four|five|six|the|of the)? ?(?:reviewers|readers|responses|panelists)|every (?:reviewer|reader|panelist)|each (?:reviewer|reader|panelist)|all (?:three|four|five)(?= (?:flagged|raised|noted|agreed|mentioned|caught|identified|said|made|saw)\b))\b/i;

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * How a memo may refer to a reviewer: its label, and for a two-word label
 * its first word ("Northgate" for "Northgate side"), as judges shorten it.
 */
function nameMatcher(label: string): RegExp {
  const words = label.trim().split(/\s+/);
  const forms = [label, ...(words.length === 2 && words[0].length >= 4 ? [words[0]] : [])];
  // Case kept: "Main" the reviewer, not "the main risk".
  return new RegExp(`\\b(?:${forms.map(escapeRe).join('|')})\\b`);
}

export function checkMemo(
  memo: string,
  findings: Array<{ source?: string; raisedBy: string[] }>,
  labels: string[],
): { memo: string; notes: MemoNote[] } {
  const notes: MemoNote[] = [];
  const matchers = labels.map((l) => ({ label: l, re: nameMatcher(l) }));
  let clauses: string[] = [];
  const out = memo.split('\n').map((line) => {
    if (/^\s*(#{1,6}\s|\*\*[^*]+\*\*\s*$|\*\*clause\b)/i.test(line)) {
      clauses = clauseRefs(line);
      return line;
    }
    if (!clauses.length || !line.trim()) return line;
    const backed = labels.filter((l) => findings.some((f) => f.raisedBy.includes(l) && clauseRefs(f.source ?? '').some((c) => clauses.includes(c))));
    if (!backed.length) return line;
    const source = clauses.join(', ');
    let changed = false;
    const sentences = line.split(/(?<=[.!?])\s+/).map((sentence) => {
      const all = ALL_PHRASE.exec(sentence);
      if (all && backed.length < labels.length) {
        notes.push({ source, said: sentence.trim(), backedBy: backed });
        const atStart = /^[^a-z]*$/i.test(sentence.slice(0, all.index).replace(/\*\*[^*]*\*\*/g, ''));
        const who = backed.length === 1 ? `${atStart ? 'Only' : 'only'} ${backed[0]}` : joinNames(backed);
        changed = true;
        return sentence.slice(0, all.index) + who + sentence.slice(all.index + all[0].length);
      }
      if (/\b(both|agreed|flagged|raised|noted|treated|placed|said)\b/i.test(sentence) && !/\b(not|never|no)\b/i.test(sentence)) {
        const unbacked = matchers.filter((m) => m.re.test(sentence) && !backed.includes(m.label));
        if (unbacked.length) notes.push({ source, said: sentence.trim(), backedBy: backed });
      }
      return sentence;
    });
    return changed ? sentences.join(' ') : line;
  });
  return { memo: out.join('\n'), notes };
}