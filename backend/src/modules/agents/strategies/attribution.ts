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
 * The judge's credits are only hints. Run 8399e189's judge got every
 * figure right but missed reviewers who did raise a point (Northgate
 * side's "Add a data processing agreement (DPA) as a schedule"), and the
 * "Only Dutch and EU law caught this" it then showed was false. So after
 * the judge lists its findings, one cheap call per reviewer reads that
 * reviewer's whole answer against the whole list (recallPrompt): a quote,
 * "not raised" or "unsure" for each finding, every quote put through the
 * checks above.
 *
 * A credit that passes is then put to a model, all at once
 * (entailmentPrompt): does the quote state the finding, or only touch the
 * same subject? A "no" drops the credit; a check that could not run leaves
 * the credit unconfirmed, shown but never counted towards "only X caught
 * this". A finding left with no credit that stands is dropped. A finding
 * says "only X" only when every other reviewer was checked and did not
 * raise it (judging.ts markExclusive).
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
/** A recommendation to add the thing: "Add a DPA as a schedule", "include a cap". Base forms only, so "is attached" is not one. */
const ADD = /\b(add|adding|insert|include|attach|append|put in place|needs? an?)\b/i;
/** What the other side will probably do: "they will likely accept", "is likely already on their list". */
const FORECAST =
  /\b(?:they|northgate|provider|the other side|their (?:compliance|legal) team)\b[^.;]{0,30}?\b(?:will|would|may|might|should|can|could)\b(?:\s+\w+){0,3}?\s+(?:accept|agree|giv|attach|add|conced|mov|offer|push)\w*|\bis (?:likely|probably) already\b|\b(?:likely|probably) (?:to )?(?:accept|agree|give way)\b/i;
/** A requirement put on someone else: "every sub-processor is bound by a data processing agreement". */
const THIRD_PARTY = /\b(?:sub-?processors?|subcontractors?|carriers?|third[- ]part(?:y|ies)|vendors?|suppliers?)\b[^.;]{0,60}?\b(?:bound|binds?)\b/i;

/**
 * A finding that says something is missing ("no DPA") is made only by a
 * quote that says so too: in words ("missing", "no", "without"), or by
 * asking to add it. Run 8399e189's Northgate side wrote "Add a data
 * processing agreement (DPA) as a schedule -- this is a legal requirement
 * under GDPR Article 28 anyway": that raises the missing DPA. Northgate
 * side's "they will likely accept a standard DPA" (a forecast, run
 * e7ef9c4f), "adding a formal DPA is likely already on their compliance
 * team's list" (a forecast, run 8399e189) and "every sub-processor is
 * bound by a GDPR-compliant data processing agreement" (an ask of a third
 * party, run 11ea349e) name the DPA without saying the contract has none.
 * Each sentence of the quote is read on its own.
 */
export function absenceUnsaid(finding: string, quote: string): boolean {
  if (!ABSENCE.test(normalizeForQuote(finding))) return false;
  const subject = contentWords(finding);
  const sentences = normalizeForQuote(quote).split(/[.;!?]\s+|[.;!?]$/);
  return !sentences.some(
    (s) =>
      (ABSENCE.test(s) || (ADD.test(s) && contentWords(s).some((w) => subject.includes(w)))) && !FORECAST.test(s) && !THIRD_PARTY.test(s),
  );
}

const FUNCTION_WORDS = new Set([
  ...['the', 'and', 'for', 'not', 'any', 'our', 'are', 'was', 'its', 'but', 'all', 'has', 'one', 'can', 'may', 'add', 'new', 'who', 'how', 'per'],
  ...['that', 'this', 'with', 'from', 'have', 'will', 'they', 'their', 'there', 'which', 'what', 'when', 'must', 'should', 'would', 'could', 'into'],
  ...['than', 'then', 'also', 'only', 'clause', 'missing', 'without', 'none', 'never', 'lacks', 'lacking', 'absent', 'nothing', 'adding', 'include', 'insert', 'attach'],
]);

/**
 * The words of a text that carry its subject, plural "s" off: an ask to
 * add something raises "X is missing" only when it is about X ("adding a
 * sub-processor list" is not about a data processing agreement).
 */
function contentWords(s: string): string[] {
  return quoteTokens(s)
    .filter((t) => t.length >= 3 && !/^\d/.test(t) && !FUNCTION_WORDS.has(t))
    .map((t) => t.replace(/s$/, ''));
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
    'something related, forecasts what the other side will do, puts a requirement',
    'on a third party (sub-processors bound by an agreement), or makes a',
    'different point. A quote that asks to add something ("Add a DPA as a',
    'schedule") does state that it is missing.',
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
 * The recall pass: what one reviewer's answer says about each finding,
 * read by a model over that whole answer, not from the judge's memory.
 * Run 8399e189's judge credited the missing DPA to Dutch and EU law alone
 * while Northgate side had written "Add a data processing agreement (DPA)
 * as a schedule"; a judge writing a long memo does not go back to every
 * answer for every row. One call per reviewer, on a cheap model, with the
 * whole findings list: for each finding a verbatim quote, "not raised", or
 * "unsure" when the answer touches the finding's clause or subject but the
 * reader cannot tell whether it makes the point. Every quote is then put
 * through creditProblem like the judge's; "not raised" is what lets a
 * finding say "only X caught this" (judging.ts markExclusive).
 *
 * `hint` is the judge's own quote for this reviewer, when it had one that
 * passed the checks: a pointer, not a verdict.
 */
export type RecallEntry = { quote: string } | 'not_raised' | 'unsure';

export function recallPrompt(name: string, answer: string, findings: Array<{ finding: string; source?: string; hint?: string }>): string {
  return [
    `Below is the full answer of one reviewer, "${name}", and a numbered list of findings from a combined review.`,
    'For each finding, say whether THIS answer makes that point:',
    '- It does: copy 6 to 30 consecutive words from the answer, exactly as written, that state the point.',
    '- It does not: "not raised".',
    '- The answer touches the same clause or subject, but you cannot tell whether it makes this point: "unsure".',
    '',
    'A recommendation to add something ("Add a DPA as a schedule") does say that thing is missing.',
    'A forecast of what the other side will do ("they will likely accept a standard DPA"), or a',
    'requirement placed on someone else ("every sub-processor is bound by a data processing',
    'agreement"), does not. If the finding names a figure or an abbreviation (EUR 17,100, 12 months,',
    'DPA), the quote must contain it; an answer that never wrote it did not make that point.',
    '',
    'Reply with only a JSON array, one entry per finding, in order: {"quote": "<the words>"}, "not raised" or "unsure".',
    '',
    'Findings:',
    ...findings.map(
      (f, i) =>
        `${i + 1}. ${f.finding}${f.source ? ` (${f.source})` : ''}${f.hint ? `\n   (Another reader quoted: "${f.hint}". Check it; it may be wrong.)` : ''}`,
    ),
    '',
    `The answer of ${name}:`,
    answer,
  ].join('\n');
}

/** The recall pass's entries, one per finding, or null when the reply cannot be read as exactly that. */
export function parseRecall(raw: string, count: number): RecallEntry[] | null {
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
  const out: RecallEntry[] = [];
  for (const v of parsed) {
    const word = typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as any).status === 'string' ? (v as any).status : null;
    const quote = v && typeof v === 'object' && typeof (v as any).quote === 'string' ? (v as any).quote.trim() : '';
    if (quote) out.push({ quote: quote.slice(0, 600) });
    else if (word !== null && /^\s*(not[ _-]?raised|no|none)\s*$/i.test(word)) out.push('not_raised');
    else if (word !== null && /^\s*(unsure|uncertain|unclear)\s*$/i.test(word)) out.push('unsure');
    else return null;
  }
  return out;
}

/**
 * Memo sentences that claim agreement ("All three reviewers flagged this")
 * for a clause fewer reviewers back. A reviewer backs a clause when a
 * checked credit on a finding there names it, or, given `answers`, when
 * its answer mentions the clause (mentionsClause): the judge's findings are
 * details ("escrow to release the stock"), and run 8399e189's memo said
 * "all three raised the lien risk" for clause 4.1, which all three did,
 * while the one detail on 4.1 was Northgate side's alone. Narrowing that
 * to the detail's reviewer wrote "Only Northgate side raised the lien
 * risk", which was false.
 *
 * So: the phrase naming everyone is replaced by the reviewers that back
 * the clause, in plain form ("Northgate side and Dutch and EU law raised
 * this"), never "Only ...": that needs the recall pass's "not raised" for
 * every other reviewer, which only the findings table has. "All three"
 * for a clause every answer mentions stands. A claim that cannot be
 * rewritten simply (a "both", a reviewer named for a clause it never
 * mentions) is returned as a note so the run view can say the memo goes
 * further than the answers. A universal claim ("agreed on the substance
 * of every major risk", "all reviewers agreed") is taken out unless every
 * finding is credited to every reviewer, and noted.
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

// Agreement on everything: "agreed on the substance of every major risk", "all reviewers agreed."
const UNIVERSAL =
  /\bagreed on (?:the substance of )?(?:every|all|each)\b|\bevery (?:major |key |main |significant )?(?:risk|issue|point|finding)s? (?:was |were )?(?:agreed|shared|raised by all)\b|\b(?:all|the|both) (?:(?:three|four|five|six) )?(?:reviewers|readers|panelists|responses) (?:all )?agreed\s*(?:[.;:,]|$|on (?:everything|every|all|the substance))/i;

// A sentence that says what a named reviewer did.
const CLAIM_VERB = /\b(both|agreed|flagged|raised|noted|treated|placed|said|listed|mentioned|caught|identified|covered|addressed)\b/i;

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * How a memo may refer to a reviewer: its label, and for a two-word label
 * its first word ("Northgate" for "Northgate side"), as judges shorten it,
 * unless the answers use that word for something else: in run 8399e189
 * "Northgate" is also the other side of the contract.
 */
function nameMatcher(label: string, answers?: string[]): RegExp {
  const words = label.trim().split(/\s+/);
  const short =
    words.length === 2 &&
    words[0].length >= 4 &&
    !(answers ?? []).some((a) => new RegExp(`\\b${escapeRe(words[0])}\\b(?!\\s+${escapeRe(words[1])}\\b)`).test(a));
  const forms = [label, ...(short ? [words[0]] : [])];
  // Case kept: "Main" the reviewer, not "the main risk".
  return new RegExp(`\\b(?:${forms.map(escapeRe).join('|')})\\b`);
}

export function checkMemo(
  memo: string,
  findings: Array<{ source?: string; raisedBy: string[] }>,
  labels: string[],
  answers?: string[],
): { memo: string; notes: MemoNote[] } {
  const notes: MemoNote[] = [];
  const matchers = labels.map((l) => {
    const re = nameMatcher(l, answers);
    return { label: l, re, negated: new RegExp(`${re.source}[^.;:]{0,40}?\\b(?:not|never|nothing|no)\\b|${re.source}[^.;:]{0,40}?n't\\b`) };
  });
  const everyoneEverywhere = findings.length > 0 && findings.every((f) => labels.every((l) => f.raisedBy.includes(l)));
  let headed: string[] = [];
  const out = memo.split('\n').map((line) => {
    if (/^\s*(#{1,6}\s|\*\*[^*]+\*\*\s*$|\*\*clause\b)/i.test(line)) {
      headed = clauseRefs(line);
      return line;
    }
    if (!line.trim()) return line;
    // Under a clause heading, that clause; elsewhere ("Where the reviewers
    // disagreed"), the clauses the line itself names.
    const clauses = headed.length ? headed : clauseRefs(line);
    const quoted = clauses.length
      ? labels.filter((l) => findings.some((f) => f.raisedBy.includes(l) && clauseRefs(f.source ?? '').some((c) => clauses.includes(c))))
      : [];
    const backed = clauses.length
      ? labels.filter((l, i) => quoted.includes(l) || (typeof answers?.[i] === 'string' && mentionsClause(clauses.join(' '), answers[i])))
      : [];
    const source = clauses.join(', ');
    let changed = false;
    // A sentence ends at . ! or ?, with closing quotes, brackets or bold marks after it.
    const sentences = line.split(/(?<=[.!?][)"'”’*\]]{0,3})\s+/).flatMap((sentence) => {
      if (!everyoneEverywhere && UNIVERSAL.test(sentence)) {
        notes.push({ source: source || 'whole answer', said: sentence.trim(), backedBy: [] });
        changed = true;
        return [];
      }
      if (!backed.length) return [sentence];
      const all = ALL_PHRASE.exec(sentence);
      if (all && backed.length < labels.length) {
        notes.push({ source, said: sentence.trim(), backedBy: quoted });
        changed = true;
        return [sentence.slice(0, all.index) + joinNames(backed) + sentence.slice(all.index + all[0].length)];
      }
      // Every reviewer mentions the clause: "all three" stands.
      if (all) return [sentence];
      if (CLAIM_VERB.test(sentence)) {
        // "Main did not mention it" is no claim about Main; "Main listed it ... but did not break it out" is.
        const unbacked = matchers.filter((m) => m.re.test(sentence) && !m.negated.test(sentence) && !backed.includes(m.label));
        if (unbacked.length) notes.push({ source, said: sentence.trim(), backedBy: quoted });
      }
      return [sentence];
    });
    return changed ? sentences.join(' ') : line;
  });
  return { memo: out.join('\n'), notes };
}
