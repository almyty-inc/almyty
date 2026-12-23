/**
 * Whether a checker's finding is one the platform can verify.
 *
 * A checker finding decides the verdict only when it cites tool data and
 * the code confirms it: the claim it quotes is in the answer, the evidence
 * it quotes is in the tool results, that evidence belongs to the item the
 * claim is about, and where the field is one that can be compared (a
 * date, version, DOI, id, title, name or label) the two values really
 * differ. A correction ("must be No, not Yes") may take its evidence from
 * the request, the tool results or the run's date (verifyCorrection).
 * Anything else the checker says is a checker note: shown on the
 * run, never deciding the verdict. In six rounds of real runs the
 * checker's rule and selection judgements were unreliable, and filtering
 * them by their wording (relevance, quoted rules, "qualifies it") kept
 * failing on the next phrasing; this asks for proof instead.
 */

import { falseVersionOrder } from './version-order';
import { falseDateArithmetic } from './date-arithmetic';
import { doiKey, itemsOfEntry, parseAnswer, plain, toolItems, type ToolItem } from './answer-checks';

export interface CheckerFindingInput {
  claim?: string;
  evidence?: string;
  rule?: string;
}

export interface VerifiedFinding {
  /** The item the finding is about, as a person knows it. */
  item?: string;
  /** The field that differs ("publication date", "DOI", "version"). */
  field: string;
  /** The value the answer gives, and the one the tool results give. */
  answerValue: string;
  toolValue: string;
}

/** Verified, with what differs; or not, with why (said on the checker note). */
export interface FindingCheck {
  verified: boolean;
  finding?: VerifiedFinding;
  why?: string;
}

/** Text compared loosely: lower case, typographic quotes and dashes plain, markdown marks dropped, one space. */
function loose(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Text compared as JSON data: also without quotes and escapes, and without the space a writer puts after ":" or ",". */
function looseData(text: string): string {
  // loose() leaves single spaces only, so one space either side is all there is to drop.
  return loose(text)
    .replace(/\\[nrt]/g, ' ')
    .replace(/["\\]/g, '')
    .replace(/ +/g, ' ')
    .replace(/ ([:,{}[\]])/g, '$1')
    .replace(/([:,{}[\]]) /g, '$1')
    .trim();
}

/** Whether `quote` is copied from `text`: each piece between "..." must be in it. */
function quotedIn(quote: string, text: string, norm: (s: string) => string): boolean {
  const haystack = norm(text);
  const pieces = quote
    .split(/\.{3}|…/)
    .map((p) => norm(p))
    .filter((p) => p.length > 0);
  if (!pieces.length) return false;
  return pieces.every((p) => p.length >= 3 && haystack.includes(p));
}

/** The tool results of an evidence text: what follows the request at its head. */
function toolPart(evidence: string): string {
  if (!evidence.startsWith('REQUEST:\n')) return evidence;
  const end = evidence.indexOf('\n\n');
  return end === -1 ? '' : evidence.slice(end + 2);
}

type Values = { doi: string[]; date: string[]; version: string[]; id: string[] };

/** The values in a text that can be compared: DOIs, dates, versions, ids. A range (^1.2.3) is not a version. */
function valuesOf(text: string): Values {
  const doi = Array.from(text.matchAll(/\b10\.\d{4,9}\/[^\s"'<>|,;)\]`*]+/g), (m) => doiKey(m[0]));
  const rest = text.replace(/\b10\.\d{4,9}\/[^\s"'<>|,;)\]`*]+/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  const date = Array.from(rest.matchAll(/\b(\d{4}-\d{2}-\d{2})/g), (m) => m[1]);
  const noDates = rest.replace(/\b\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?/g, ' ');
  const version = Array.from(noDates.matchAll(/(?<![\w.^~<>=])v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?!\w|\.\d)/gi), (m) => m[1].toLowerCase());
  const id = [
    ...Array.from(rest.matchAll(/\bW\d{6,12}\b/g), (m) => m[0].toLowerCase()),
    ...Array.from(rest.matchAll(/#(\d{1,9})\b/g), (m) => `#${m[1]}`),
    ...Array.from(rest.matchAll(/"?number"?\s*:\s*(\d{1,9})\b/g), (m) => `#${m[1]}`),
  ];
  return { doi, date, version, id };
}

/** Which kind of date a label names: published, updated, created; null when it says none. */
function dateKind(label: string): string | null {
  const l = plain(label);
  if (/\bupdat|\bmodif/.test(l)) return 'updated';
  if (/\bcreat|\bopened/.test(l)) return 'created';
  if (/\bpubli|\brelease|\bissued/.test(l)) return 'published';
  return null;
}

/** The label before the first date in a text ("Published at", "publication_date"). */
function labelBeforeDate(text: string): string {
  const m = /\d{4}-\d{2}-\d{2}/.exec(text);
  return m ? text.slice(Math.max(0, m.index - 40), m.index) : '';
}

/** Fields named in an evidence snippet whose values are text: a title, a name, a label. */
const TEXT_FIELD = /"?(title|display_name|name|label|venue)"?\s*:\s*"([^"]{2,300})"/gi;

type TextField = 'title' | 'author' | 'venue' | 'label';

/** The words in a claim that say it gives that field. */
const TEXT_CUE: Record<TextField, RegExp> = {
  title: /\btitle\b/i,
  author: /\bauthors?\b/i,
  venue: /\b(?:venue|journal|source|published in)\b/i,
  label: /\blabels?\b/i,
};

/**
 * Which field of the item a text value is, read from where the item holds
 * it: under `authorships`/`author` an author, under `source`/`venue` a
 * venue, under `labels` a label, `title` the title. Null when the item
 * does not hold the value under that key, or the place says none of these.
 */
function textFieldOf(item: Record<string, unknown>, key: string, value: string): TextField | null {
  const paths: string[][] = [];
  const walk = (v: unknown, path: string[], depth: number) => {
    if (depth > 8 || v === null || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === key && x === value) paths.push([...path, k]);
      else walk(x, [...path, k], depth + 1);
    }
  };
  walk(item, [], 0);
  for (const path of paths) {
    const words = path.join('.').toLowerCase();
    if (/author/.test(words)) return 'author';
    if (/source|venue|journal/.test(words)) return 'venue';
    if (/label/.test(words)) return 'label';
    if (path[path.length - 1] === 'title') return 'title';
  }
  return null;
}

/** What a claim gives after its label: "First Author: Ali Asgari" gives "Ali Asgari"; a claim with no label, all of it. Read without a regex. */
function valueAfterLabel(claim: string): string {
  const colon = claim.indexOf(':');
  let value = claim;
  if (colon !== -1) {
    let label = claim.slice(0, colon).trim();
    while (label && ' -*+.)0123456789'.includes(label[0])) label = label.slice(1);
    while (label.endsWith('*')) label = label.slice(0, -1);
    if (/^[A-Za-z][A-Za-z ]{0,30}$/.test(label.trim())) value = claim.slice(colon + 1);
  }
  return value.replace(/[*_`"“”]/g, '').trim() || claim.trim();
}

function fieldWords(type: keyof Values, snippet: string): string {
  if (type === 'doi') return 'DOI';
  if (type === 'version') return 'version';
  if (type === 'id') return 'id';
  const key = /"?([a-z_]{0,40}(?:date|_at|At))"?[ \t]{0,3}:/.exec(snippet)?.[1];
  return key ? key.replace(/_/g, ' ').replace(/([a-z])At$/, '$1 at') : 'date';
}

/** The items of the tool results whose data holds the snippet. */
function itemsHolding(snippet: string, items: ToolItem[]): ToolItem[] {
  const s = looseData(snippet);
  return items.filter((it) => looseData(JSON.stringify(it.value)).includes(s));
}

/**
 * Whether a checker finding is verified, and if so which field of which
 * item differs and how. `answer` is the text checked; `evidence` what the
 * checker was given (runEvidence); `now` the day for date arithmetic.
 */
export function verifyCheckerFinding(f: CheckerFindingInput, answer: string, evidence: string, now: Date = new Date()): FindingCheck {
  const claim = String(f.claim ?? '').trim();
  const snippet = String(f.evidence ?? '').trim();
  const rule = String(f.rule ?? '');
  if (!claim) return { verified: false, why: 'it quotes no claim from the answer' };
  if (!snippet) return { verified: false, why: 'it cites no tool data' };
  if (!quotedIn(claim, answer, loose)) return { verified: false, why: 'the claim it quotes is not in the answer' };
  const wrongOrder = falseVersionOrder(`${rule}\n${snippet}`);
  if (wrongOrder) return { verified: false, why: wrongOrder };
  const wrongDays = falseDateArithmetic(rule, now);
  if (wrongDays) return { verified: false, why: `its day arithmetic is wrong: ${wrongDays}` };
  // "must be No, not Yes": a correction of the answer, whose evidence may be
  // in the request, the tool results or the run's date (verifyCorrection).
  const correction = verifyCorrection(claim, snippet, rule, answer, evidence, now);
  if (correction) return correction;
  const tools = toolPart(evidence ?? '');
  if (!tools.trim() || !quotedIn(snippet, tools, looseData)) return { verified: false, why: 'the evidence it quotes is not in the tool results' };

  // The snippet must be data of the item the claim is about.
  const index = toolItems(evidence);
  let item: ToolItem | undefined;
  if (index.items.length) {
    const holding = itemsHolding(snippet.split(/\.{3}|…/)[0], index.items);
    if (!holding.length) return { verified: false, why: 'the evidence it quotes is not data of an item the tool returned' };
    const parsed = parseAnswer(answer);
    const claimLoose = loose(claim.split(/\.{3}|…/)[0]);
    const entries = parsed.entries.filter((e) => loose(e.text).includes(claimLoose));
    const about = new Set(entries.flatMap((e) => itemsOfEntry(e, index).items));
    item = holding.find((it) => about.has(it));
    if (!item && entries.length) return { verified: false, why: 'the evidence it quotes is about another item than the claim' };
    if (!item) item = holding.length === 1 ? holding[0] : undefined;
    if (!item) return { verified: false, why: 'it does not say which item the claim is about' };
  }

  const fromClaim = valuesOf(claim);
  const fromTool = valuesOf(snippet);
  // "DOI: none" against a DOI the tool results give (run c62aa29a).
  if (fromTool.doi.length && !fromClaim.doi.length && /\bdoi\b[\s*:=-]*(?:none|null|n\/?a|unknown|not available)\b/i.test(claim)) {
    return { verified: true, finding: { item: item?.label, field: 'DOI', answerValue: 'none', toolValue: fromTool.doi[0] } };
  }
  for (const type of ['doi', 'version', 'id', 'date'] as const) {
    const told = fromTool[type];
    const said = fromClaim[type];
    if (!told.length || !said.length) continue;
    if (told.some((v) => said.includes(v))) continue;
    if (type === 'date') {
      const toolKind = dateKind(labelBeforeDate(snippet));
      const claimKind = dateKind(labelBeforeDate(claim));
      if (toolKind && claimKind && toolKind !== claimKind) continue;
    }
    return { verified: true, finding: { item: item?.label, field: fieldWords(type, snippet), answerValue: said[0], toolValue: told[0] } };
  }
  for (const m of snippet.matchAll(TEXT_FIELD)) {
    const value = m[2];
    // Which field of the item the value is, by where the item holds it.
    const field = item ? textFieldOf(item.value, m[1], value) : m[1].toLowerCase() === 'title' ? 'title' : null;
    if (!field || !TEXT_CUE[field].test(claim)) continue;
    const said = valueAfterLabel(claim);
    const a = plain(said).replace(/ /g, '');
    const b = plain(value).replace(/ /g, '');
    if (b.length < 2 || a.includes(b) || (a.length >= 2 && b.includes(a))) continue;
    return { verified: true, finding: { item: item?.label, field, answerValue: said, toolValue: value } };
  }
  return { verified: false, why: 'the value it quotes from the tool results does not differ from the answer' };
}

/** A verified finding, in plain words that name the item and the field. */
export function verifiedRule(found: VerifiedFinding): string {
  const value = found.answerValue.length > 80 ? `${found.answerValue.slice(0, 79)}…` : found.answerValue;
  const lead = found.item ? `${found.item}: ` : '';
  // A correction the checker states ("must be No, not Yes"): the answer's value against the right one.
  if (found.field === ANSWER_FIELD) return `${lead}the answer says ${value}, but the evidence shows it must be ${found.toolValue}`;
  return `${lead}the answer gives ${found.field} ${value}, but the tool results say ${found.toolValue}`;
}

/** The field of a finding that corrects a value of the answer itself (correctionOf). */
export const ANSWER_FIELD = 'answer';

/**
 * "the answer to (1) full refund must be No, not Yes": a checker stating
 * that the answer (or a part of it) is wrong, with the right value and the
 * wrong one. Only the plain correction phrasings: "must/should be X, not
 * Y", "the correct answer is X, not Y", "X, not Y as the answer says".
 * Null when the text states no correction.
 */
export function correctionOf(text: string): { right: string; wrong: string } | null {
  const t = String(text ?? '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const value = `["']?([^"',;.:()\\n]{1,60}?)["']?`;
  // The wrong value runs to the end of its clause ("not 4 items"); wrongIn keeps what the answer really says of it.
  const wrongValue = `["']?([^"',;.:()\\n]{1,60})["']?`;
  // The wrong value ends at its clause: a space, quote, comma, colon or full stop ("must be No, not Yes: delivery ...").
  const end = `(?=["'\\s,;:.!)]|$)`;
  const patterns = [
    new RegExp(`\\b(?:must|should|would)(?: have)? (?:be|been|read|say) ${value},? (?:and )?(?:not|rather than|instead of) ${wrongValue}${end}`, 'i'),
    new RegExp(`\\bthe (?:correct|right|true) (?:answer|value|response)(?: to [^,;]{1,60})? (?:is|would be) ${value},? (?:not|rather than|instead of) ${wrongValue}${end}`, 'i'),
    // "must be No (not Yes)"
    new RegExp(`\\b(?:must|should|would)(?: have)? (?:be|been|read|say) ${value} \\((?:not|rather than|instead of) ${wrongValue}\\)`, 'i'),
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (!m) continue;
    const right = m[1].trim();
    const wrong = m[2].trim();
    if (right && wrong && plain(right) !== plain(wrong)) return { right, wrong };
  }
  return null;
}

/** Whether `word` stands in `text` as a word of its own, compared loosely. */
function hasWord(text: string, word: string): boolean {
  const w = loose(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return w.length > 0 && new RegExp(`(?:^|[^a-z0-9])${w}(?:$|[^a-z0-9])`, 'i').test(loose(text));
}

/**
 * The longest leading words of a stated wrong value that `text` holds:
 * "not Yes for the refund" names "Yes" when the answer says "Yes". Null
 * when the text holds not even its first word.
 */
function wrongIn(text: string, wrong: string): string | null {
  const words = wrong.trim().split(/\s+/).filter(Boolean);
  for (let n = words.length; n > 0; n--) {
    const candidate = words.slice(0, n).join(' ');
    if (hasWord(text, candidate)) return candidate;
  }
  return null;
}

/** Month names, for dates written in words ("20 November 2026", "Nov 20"). */
const MONTH_WORDS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A date as written, read as month and day, and the year when it gives one. */
type DayRef = { y?: number; m: number; d: number };

/** The dates a text gives: ISO, "20 November 2026", "20 Nov", "November 20, 2026". */
function daysIn(text: string): DayRef[] {
  const out: DayRef[] = [];
  const t = String(text ?? '');
  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.push({ y: +m[1], m: +m[2], d: +m[3] });
  const month = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
  const monthOf = (w: string) => MONTH_WORDS.indexOf(w.slice(0, 3).toLowerCase()) + 1;
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? ${month}(?:,? (\\d{4}))?\\b`, 'gi'))) {
    out.push({ d: +m[1], m: monthOf(m[2]), ...(m[3] ? { y: +m[3] } : {}) });
  }
  for (const m of t.matchAll(new RegExp(`\\b${month} (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?\\b`, 'gi'))) {
    out.push({ d: +m[2], m: monthOf(m[1]), ...(m[3] ? { y: +m[3] } : {}) });
  }
  return out.filter((r) => r.m >= 1 && r.m <= 12 && r.d >= 1 && r.d <= 31);
}

/**
 * The date the run's models were told ("Today is Tuesday, 22 December
 * 2026", common/utils/current-time.ts), in the ways a checker writes it.
 * The day before and after too: the models are told it on the clock of
 * whoever the run is for, which this does not know.
 */
export function runDateLines(now: Date): string {
  const lines: string[] = [];
  for (const shift of [0, -1, 1]) {
    const day = new Date(now.getTime() + shift * 24 * 60 * 60 * 1000);
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth();
    const d = day.getUTCDate();
    const iso = day.toISOString().slice(0, 10);
    lines.push(`Today is ${d} ${MONTH_NAMES[m]} ${y} (${iso}); the current date is ${MONTH_NAMES[m]} ${d}, ${y}; the request is dated ${d} ${MONTH_NAMES[m].slice(0, 3)} ${y}.`);
  }
  return lines.join('\n');
}

/**
 * Everything a checker may read the facts behind a correction from: the
 * run's evidence (the request at its head, the tool results and the
 * articles and sources they hold) and the date the run's models were told.
 * A refund past its window is date arithmetic over the delivery date in
 * the request and today's date: neither is a tool result.
 */
export function evidenceSources(evidence: string, now: Date): string {
  return `${evidence ?? ''}\n\nRUN DATE:\n${runDateLines(now)}`;
}

/** Quote marks a checker puts around what it quotes. */
const QUOTES = '"\'“”‘’';
/** Double quote marks: a passage quoted inside a longer piece is wrapped in these. */
const DOUBLE_QUOTES = '"“”';

/** Words that carry no fact of their own in an evidence piece. */
const FILLER = new Set(['that', 'this', 'with', 'from', 'were', 'have', 'which', 'says', 'said', 'states', 'stated', 'shows', 'show', 'there', 'their', 'than', 'then', 'into', 'only', 'also']);

/** A source label a checker puts after what it quotes: "(KB-150, body)", "(KB-150)." */
const TRAILING_LABEL = /\s*\([^()\n]{1,80}\)[\s.,;:]*$/;
/** A label a checker puts before what it quotes: "KB-150:", "KB-150 (body):", "Source:". */
const LEADING_LABEL = /^[^:"“”\n]{1,40}:\s*/;

/** A piece without the checker's wrapping at its ends: quote marks, ellipses, closing punctuation. */
function unwrap(text: string): string {
  let p = text.trim();
  let before: string;
  do {
    before = p;
    while (p && (QUOTES.includes(p[0]) || p[0] === '…')) p = p.slice(1).trim();
    while (p && (QUOTES.includes(p[p.length - 1]) || '….,;:!?'.includes(p[p.length - 1]))) p = p.slice(0, -1).trim();
  } while (p !== before);
  return p;
}

/** A piece without its wrapping and without a source label after it: what is left to match. */
function bareOf(piece: string): string {
  return unwrap(unwrap(piece).replace(TRAILING_LABEL, ''));
}

/**
 * The readings of an evidence piece, most literal first, each with the
 * length it must have to count: the piece unwrapped; the passage inside
 * its double quotes (`"..." (KB-150, body)`, `KB-150: "..."`); the piece
 * without a source label after it; and without a label before it, which
 * may say something itself, so only a long passage counts that way.
 */
function readingsOf(piece: string): Array<{ text: string; min: number }> {
  const out: Array<{ text: string; min: number }> = [{ text: unwrap(piece), min: 0 }];
  let first = -1;
  let last = -1;
  for (let i = 0; i < piece.length; i++) {
    if (!DOUBLE_QUOTES.includes(piece[i])) continue;
    if (first === -1) first = i;
    last = i;
  }
  if (first !== -1 && last > first) out.push({ text: unwrap(piece.slice(first + 1, last)), min: 8 });
  const bare = bareOf(piece);
  out.push({ text: bare, min: 3 });
  // A label may state the fact itself ("Warranty expired: 20 November 2026"): only a long passage with no date counts without it.
  const unlabelled = unwrap(bare.replace(LEADING_LABEL, ''));
  if (!daysIn(unlabelled).length) out.push({ text: unlabelled, min: 12 });
  return out;
}

/** Whether the sources hold `p` word for word (case, whitespace, markdown and JSON escapes aside). */
function copiedFrom(p: string, sources: string): boolean {
  return loose(sources).includes(loose(p)) || looseData(sources).includes(looseData(p));
}

/**
 * Whether an evidence piece is in the sources: copied from them (case,
 * whitespace and markdown aside, and without the quotes, source label and
 * ellipses the checker wraps a quote in), or, for a piece that gives a
 * date, every date it gives is a date of the sources and every other word
 * it uses is a word of them ("delivery 20 Nov 2026" against "delivered 20
 * November 2026"). A piece without a date must be copied.
 */
function pieceIn(piece: string, sources: string): boolean {
  const [{ text: p }, ...others] = readingsOf(piece);
  if (loose(p).length < 3) return true;
  if (copiedFrom(p, sources)) return true;
  // `"After 30 days, ..." (KB-150, body)`: the passage, without what the checker wrapped it in.
  if (others.some((r) => loose(r.text).length >= Math.max(3, r.min) && copiedFrom(r.text, sources))) return true;
  // "KB-150: full refund within 30 days": a label the sources hold, and a passage of them after it.
  const colon = p.indexOf(':');
  if (colon > 0 && colon <= 40) {
    const label = p.slice(0, colon);
    const rest = p.slice(colon + 1);
    if (loose(label).length >= 2 && loose(sources).includes(loose(label)) && loose(rest).length >= 3 && pieceIn(rest, sources)) return true;
  }
  const days = daysIn(p);
  if (!days.length) return false;
  const known = daysIn(sources);
  const dated = days.every((a) => known.some((b) => a.m === b.m && a.d === b.d && (a.y === undefined || b.y === undefined || a.y === b.y)));
  if (!dated) return false;
  const words = new Set(plain(sources).split(' ').filter((w) => w.length >= 4).map((w) => w.slice(0, 5)));
  const rest = plain(p)
    .split(' ')
    .filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !MONTH_WORDS.includes(w.slice(0, 3)) && !FILLER.has(w));
  return rest.every((w) => words.has(w.slice(0, 5)));
}

/**
 * Whether the evidence a checker quotes is in the sources (evidenceSources):
 * each piece of it, between "...", ";" or line breaks, is. A piece that is
 * only a source label ("(KB-150, body)") says nothing to find; at least one
 * piece must.
 */
export function evidenceIn(snippet: string, sources: string): boolean {
  const pieces = String(snippet ?? '')
    .split(/\.{3}|…|;|\n/)
    .map((p) => p.trim())
    .filter((p) => loose(bareOf(p)).length >= 3);
  return pieces.length > 0 && pieces.every((p) => pieceIn(p, sources));
}

/**
 * A finding the checker states as a correction of the answer, verified by
 * the code: the claim it quotes is in the answer and gives the value it
 * calls wrong, and the evidence it quotes is in the request, the tool
 * results (and the articles they hold) or the run's date. The checker's
 * reading of that evidence decides; a checker that says the answer is
 * wrong, and shows where, fails it (refute-only, never a note).
 */
export function verifyCorrection(claim: string, snippet: string, rule: string, answer: string, evidence: string, now: Date = new Date()): FindingCheck | null {
  const fix = correctionOf(rule);
  if (!fix) return null;
  if (!claim || !quotedIn(claim, answer, loose)) return null;
  const wrong = wrongIn(claim, fix.wrong);
  if (!wrong) return null;
  if (!snippet || !evidenceIn(snippet, evidenceSources(evidence, now))) {
    return { verified: false, why: "the evidence it quotes is not in the request, the tool results or the run's date" };
  }
  return { verified: true, finding: { field: ANSWER_FIELD, answerValue: wrong, toolValue: fix.right } };
}

/**
 * A checker note that says the answer is wrong ("must be No, not Yes") and
 * quotes where it reads that: a finding, not a note. The value it calls
 * wrong must be in the answer, and the evidence it cites (`cited`, the
 * note's own evidence field) or a quoted passage of the note (in quotes,
 * at least 8 characters) in the request, the tool results or the run's
 * date. Anything else stays a note.
 */
export function noteAsCorrection(
  note: string,
  answer: string,
  evidence: string,
  now: Date = new Date(),
  cited = '',
): { claim: string; evidence: string; finding: VerifiedFinding } | null {
  const fix = correctionOf(note);
  const wrong = fix ? wrongIn(answer, fix.wrong) : null;
  if (!fix || !wrong) return null;
  if (!String(evidence ?? '').trim()) return null;
  const sources = evidenceSources(evidence, now);
  const text = String(note).replace(/[“”]/g, '"');
  const candidates = [String(cited ?? '').trim(), ...Array.from(text.matchAll(/"([^"]{8,400})"/g), (m) => m[1])].filter((q) => q.length >= 8);
  const quoted = candidates.find((q) => evidenceIn(q, sources));
  if (!quoted) return null;
  // The answer's line that gives the wrong value: the claim the finding is about.
  const line = answer.split('\n').find((l) => hasWord(l, wrong))?.trim() ?? wrong;
  return { claim: line.length > 200 ? `${line.slice(0, 199)}…` : line, evidence: quoted, finding: { field: ANSWER_FIELD, answerValue: wrong, toolValue: fix.right } };
}

/**
 * Whether a checker's note says the answer is wrong ("must be No, not
 * Yes", "the answer is incorrect", "contradicts itself"). Such a note the
 * platform could not show still decides nothing, but the run view does
 * not show the check green beside it.
 */
export function disputesAnswer(text: string): boolean {
  return correctionOf(text) !== null || /\b(?:wrong|incorrect(?:ly)?|inaccurate|contradict\w*|inconsistent|conflict(?:s|ing)?)\b/i.test(String(text ?? ''));
}
