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
  // Copied from the tool results, or quoted the way a checker quotes ("body: \"...\" (KB-150)"): evidenceIn reads both.
  if (!tools.trim() || !(quotedIn(snippet, tools, looseData) || evidenceIn(snippet, tools))) return { verified: false, why: 'the evidence it quotes is not in the tool results' };

  // The snippet must be data of the item the claim is about.
  const index = toolItems(evidence);
  let item: ToolItem | undefined;
  if (index.items.length) {
    const first = snippet.split(/\.{3}|…/)[0];
    // The passage inside the checker's quotes and labels when the snippet as written is not: "body: \"...\"".
    const readings = [first, ...readingsOf(first).map((r) => r.text).filter((t) => loose(t).length >= 8)];
    const holding = readings.map((t) => itemsHolding(t, index.items)).find((h) => h.length) ?? [];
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
  // A dispute with nothing the code can set side by side (no date, id, version, DOI, title or name, no stated correction): say that, not that the values agree.
  const comparable = (['doi', 'version', 'id', 'date'] as const).some((t) => fromTool[t].length && fromClaim[t].length) || Array.from(snippet.matchAll(TEXT_FIELD)).length > 0;
  if (!comparable) return { verified: false, why: 'it names no value the platform can set against the answer: no date, id, version, title or stated correction' };
  return { verified: false, why: 'the value it quotes from the tool results does not differ from the answer' };
}

/** A verified finding, in plain words that name the item and the field. */
export function verifiedRule(found: VerifiedFinding): string {
  const value = found.answerValue.length > 80 ? `${found.answerValue.slice(0, 79)}…` : found.answerValue;
  const lead = found.item ? `${found.item}: ` : '';
  // A correction the checker states ("must be No, not Yes"): the answer's value against the right one.
  if (found.field === ANSWER_FIELD) {
    // "must tell her it costs £25, taken off her refund, not that it is free": a right value that is a sentence reads badly after "must be".
    if (found.toolValue.length > 40) return `${lead}the answer says ${value}, but the evidence shows otherwise: ${found.toolValue}`;
    return `${lead}the answer says ${value}, but the evidence shows it must be ${found.toolValue}`;
  }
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

/** Words that lead into a value and say nothing of it alone. */
const LEAD_WORDS = new Set(['a', 'an', 'at', 'the', 'to', 'of', 'in', 'on', 'for', 'that', 'it', 'is', 'by', 'with', 'and', 'or', 'as', 'be']);

/**
 * The longest leading words of a stated wrong value that `text` holds:
 * "not Yes for the refund" names "Yes" when the answer says "Yes". Null
 * when the text holds not even its first word.
 */
function wrongIn(text: string, wrong: string): string | null {
  const words = wrong.trim().split(/\s+/).filter(Boolean);
  for (let n = words.length; n > 0; n--) {
    const candidate = words.slice(0, n).join(' ');
    // A lone "at", "the" or "that" is in any line: it names no value.
    if (n === 1 && LEAD_WORDS.has(plain(candidate))) break;
    if (hasWord(text, candidate)) return candidate;
  }
  return null;
}

/** A correction as a checker states it: the right value, and the wrong one when it names it ("must be No" names none). */
export interface StatedCorrection {
  right: string;
  wrong?: string;
}

/**
 * Words that say "this costs nothing" (`free`, `at no cost`, `no charge`):
 * a checker that writes "not that it is free" of an answer that promises
 * a label "at no cost to you" means that line (run f818950d).
 */
const COSTS_NOTHING = ['free of charge', 'free', 'at no cost', 'no cost', 'at no charge', 'no charge', 'without charge', 'costs nothing', 'pays nothing', 'pay nothing', 'nothing'];

/** The way `text` says a stated wrong value: its own words, or the same thing in other words (COSTS_NOTHING). */
function sameValueIn(text: string, wrong: string): string | null {
  const own = wrongIn(text, wrong);
  if (own) return own;
  if (!COSTS_NOTHING.some((p) => hasWord(wrong, p))) return null;
  return COSTS_NOTHING.find((p) => hasWord(text, p)) ?? null;
}

/** The last Yes or No a text gives as a word of its own ("2. Customer pays nothing for the return - **Yes**"). */
function lastYesNo(text: string): string | null {
  const all = Array.from(loose(text).matchAll(/(?:^|[^a-z0-9])(yes|no)(?=$|[^a-z0-9])/g), (m) => m[1]);
  const last = all[all.length - 1];
  return last ? last.charAt(0).toUpperCase() + last.slice(1) : null;
}

/**
 * The value of `text` a correction calls wrong: the wrong value it states,
 * in the text's words; or, when it states only the right one and that is
 * Yes or No, the other one where the text's last Yes/No gives it ("must
 * be No" of "... - Yes"). Null when the text gives no such value.
 */
function givenWrong(text: string, fix: StatedCorrection): string | null {
  if (fix.wrong) return sameValueIn(text, fix.wrong);
  const right = plain(fix.right);
  if (right !== 'yes' && right !== 'no') return null;
  const said = lastYesNo(text);
  return said && plain(said) !== right ? said : null;
}

/** A stated wrong value without the words that lead into it: "that it is at no cost" is "at no cost". */
function wrongValueOf(text: string): string {
  return text
    .trim()
    .replace(/^(?:that\s+)?(?:(?:it|this|that|they|there|the \w+|a \w+)\s+(?:is|are|was|were|will be|would be)\s+)?/i, '')
    .replace(/^(?:promising|saying|stating|claiming|telling her|telling him|telling them)\s+(?:that\s+)?/i, '')
    .trim();
}

/**
 * A correction in any of the plain phrasings a checker writes:
 * correctionOf's "must be X, not Y"; "must be No" / "the correct answer
 * is No" naming only the right Yes or No ("The answer to (2) must be No: a
 * return from Switzerland costs £25", run f818950d); and "must state /
 * tell her X, not (that it is) Y" / "must disclose X rather than Y". Null
 * when the text states none.
 */
export function correctionStated(text: string): StatedCorrection | null {
  const full = correctionOf(text);
  if (full) return full;
  const t = String(text ?? '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[*_`]/g, '');
  const end = `(?=["'\\s,;:.!)]|$)`;
  const told = new RegExp(
    `\\b(?:must|should)(?: have)? (?:state|say|tell(?: \\w+)?|disclose|mention|explain|make clear)(?: that)? ([^;\\n]{3,160}?),? (?:and )?(?:not|rather than|instead of) ([^"',;.:()\\n]{1,80})${end}`,
    'i',
  ).exec(t);
  if (told) {
    const right = told[1].trim();
    const wrong = wrongValueOf(told[2]);
    if (right && wrong && plain(right) !== plain(wrong)) return { right, wrong };
  }
  // Yes or No as the whole value: "must be No: ...", "must be No (KB-150)", "must be No because ..."; not "must be no longer".
  const yesNoEnd = `(?=\\s*(?:$|[:.,;!)"'(—–-])|\\s+(?:because|since|as|for)\\b)`;
  const yesNo =
    new RegExp(`\\b(?:must|should)(?: have)? (?:be|been|read|say) ["']?(yes|no)["']?${yesNoEnd}`, 'i').exec(t) ??
    new RegExp(`\\bthe (?:correct|right|true) (?:answer|value|response)(?: to [^,;]{1,60})? (?:is|would be) ["']?(yes|no)["']?${yesNoEnd}`, 'i').exec(t);
  if (yesNo) return { right: yesNo[1].charAt(0).toUpperCase() + yesNo[1].slice(1).toLowerCase() };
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
const TRAILING_LABEL = /\([^()\n]{1,80}\)[\s.,;:]*$/;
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
 * calls wrong (or, for "must be No", the other of Yes and No), and the
 * evidence it quotes is in the request, the tool results (and the
 * articles they hold) or the run's date. The checker's reading of that
 * evidence decides; a checker that says the answer is wrong, and shows
 * where, fails it (refute-only, never a note).
 */
export function verifyCorrection(claim: string, snippet: string, rule: string, answer: string, evidence: string, now: Date = new Date()): FindingCheck | null {
  const fix = correctionStated(rule);
  if (!fix) return null;
  if (!claim || !quotedIn(claim, answer, loose)) return null;
  const wrong = givenWrong(claim, fix);
  if (!wrong) {
    // "must be No" of a claim that already says No: nothing to correct.
    const said = lastYesNo(claim);
    if (!fix.wrong && said && plain(said) === plain(fix.right)) return { verified: false, why: `the answer already says ${said}` };
    return null;
  }
  if (!snippet || !evidenceIn(snippet, evidenceSources(evidence, now))) {
    return { verified: false, why: "the evidence it quotes is not in the request, the tool results or the run's date" };
  }
  return { verified: true, finding: { field: ANSWER_FIELD, answerValue: wrong, toolValue: fix.right } };
}

/**
 * The item a note names: "(2)", "the answer to 2", "item 2", "question 2".
 * Null when it names none.
 */
function itemNumberIn(text: string): string | null {
  const m = /\((\d{1,2})\)|\b(?:item|question|point|part|answer to|answers? for) \(?(\d{1,2})\b/i.exec(String(text ?? ''));
  return m ? (m[1] ?? m[2]) : null;
}

/** The answer's line for item `n`: "1. Full refund: Yes", "(1) Full refund - Yes", "**2. ...**". */
function itemLine(answer: string, n: string): string | null {
  return (
    answer
      .split('\n')
      .map((l) => l.trim())
      .find((l) => new RegExp(`^(?:[-*>]\\s*)*[*_]*(?:\\(${n}\\)|${n}[.)])\\s`).test(l)) ?? null
  );
}

/**
 * The answer's line a correction is about, and the value it gives that the
 * correction calls wrong: the item the note names, else the line that
 * gives the stated wrong value. Null when the answer gives no such value.
 */
function correctedLine(note: string, answer: string, fix: StatedCorrection): { line: string; wrong: string } | null {
  const n = itemNumberIn(note);
  const numbered = n ? itemLine(answer, n) : null;
  if (numbered) {
    const wrong = givenWrong(numbered, fix);
    return wrong ? { line: numbered, wrong } : null;
  }
  if (!fix.wrong) {
    // "must be No" naming no item: only an answer with a single Yes/No line says which.
    const lines = answer.split('\n').map((l) => l.trim()).filter((l) => lastYesNo(l));
    if (lines.length !== 1) return null;
    const wrong = givenWrong(lines[0], fix);
    return wrong ? { line: lines[0], wrong } : null;
  }
  const wrong = givenWrong(answer, fix);
  if (!wrong) return null;
  const line = answer.split('\n').find((l) => hasWord(l, wrong))?.trim() ?? wrong;
  return { line, wrong };
}

/**
 * A checker note that says the answer is wrong ("must be No, not Yes",
 * "The answer to (2) must be No: ...") and quotes where it reads that: a
 * finding, not a note. The value it calls wrong must be in the answer (for
 * "must be No", the item it names must say Yes), and the evidence it cites
 * (`cited`, the note's own evidence field) or a quoted passage of the note
 * (in quotes, at least 8 characters) in the request, the tool results or
 * the run's date. Anything else stays a note.
 */
export function noteAsCorrection(
  note: string,
  answer: string,
  evidence: string,
  now: Date = new Date(),
  cited = '',
): { claim: string; evidence: string; finding: VerifiedFinding } | null {
  const fix = correctionStated(note);
  const found = fix ? correctedLine(note, answer, fix) : null;
  if (!fix || !found) return null;
  if (!String(evidence ?? '').trim()) return null;
  const sources = evidenceSources(evidence, now);
  const text = String(note).replace(/[“”]/g, '"');
  const candidates = [String(cited ?? '').trim(), ...Array.from(text.matchAll(/"([^"]{8,400})"/g), (m) => m[1])].filter((q) => q.length >= 8);
  const quoted = candidates.find((q) => evidenceIn(q, sources));
  if (!quoted) return null;
  const line = found.line;
  return { claim: line.length > 200 ? `${line.slice(0, 199)}…` : line, evidence: quoted, finding: { field: ANSWER_FIELD, answerValue: found.wrong, toolValue: fix.right } };
}

/**
 * Whether a checker's note says the answer is wrong ("must be No, not
 * Yes", "the answer is incorrect", "contradicts itself"). Such a note the
 * platform could not show still decides nothing, but the run view does
 * not show the check green beside it.
 */
export function disputesAnswer(text: string): boolean {
  if (correctionStated(text) !== null) return true;
  // "though nothing contradicts them", "no contradiction", "is not wrong": said of the answer, these clear it (run 7cbe80b6).
  const cleared = String(text ?? '').replace(
    /\b(?:nothing|no|not|never|none|without|doesn't|does not|do not|don't|isn't|is not|aren't|are not)\b(?:\s+\w+){0,2}?\s+(?:wrong|incorrect(?:ly)?|inaccurate|contradict\w*|inconsistent|conflict(?:s|ing)?)\b/gi,
    ' ',
  );
  return /\b(?:wrong|incorrect(?:ly)?|inaccurate|contradict\w*|inconsistent|conflict(?:s|ing)?)\b/i.test(cleared);
}

/** A source a checker names: an article, page or record id ("KB-150"). */
const SOURCE_ID = /\b[A-Z]{2,6}-\d{1,6}\b/;

/**
 * What a checker says the agent answered without reading: "relied on the
 * KB-150 search excerpt without reading the full article", "only the
 * search excerpt of KB-150 was available" (run 7cbe80b6). The source's id
 * when the note names one, else "the full article"; null when the note
 * says no such thing, or the run's tool calls show the source was opened
 * (its id among a call's arguments).
 */
export function unreadSource(text: string, evidence = ''): string | null {
  const t = loose(text);
  const negated = /\b(?:without|never|not|no evidence (?:that|of)|did not|didn't|wasn't|was not|were not|instead of)\b[^.;]{0,60}?\b(?:read(?:ing)?|retriev\w*|open\w*|fetch\w*|look\w* up|consult\w*)\b[^.;]{0,40}?\b(?:full|whole|complete|entire)\b[^.;]{0,20}?\b(?:article|page|document|text|policy|source)\b/;
  const excerptOnly = /\b(?:only (?:the |a |its )?(?:search )?(?:excerpt|snippet|summary)|rel(?:ied|ies|ying|y) (?:only |solely )?on (?:the |a |its )?[^.;]{0,30}?\b(?:excerpt|snippet|summary)\b)/;
  const negatedFull = /\b(?:full|whole|complete|entire) (?:article|page|document|text)\b[^.;]{0,40}?\b(?:was|were) (?:not|never) (?:read|retrieved|opened|fetched)\b/;
  if (!negated.test(t) && !excerptOnly.test(t) && !negatedFull.test(t)) return null;
  const id = SOURCE_ID.exec(String(text ?? ''))?.[0];
  if (id && openedIn(evidence, id)) return null;
  return id ?? 'the full article';
}

/** Whether a tool call of the run was made with `id` among its arguments: the line naming the call in the evidence holds it. */
function openedIn(evidence: string, id: string): boolean {
  return String(evidence ?? '')
    .split('\n\n')
    .map((part) => part.split('\n')[0])
    .some((head) => /^[\w.-]+ \{/.test(head) && head.includes(`"${id}"`));
}

/** The keys a checker puts a quoted passage under, and the ones it names its source with. */
const QUOTE_KEYS = ['excerpt', 'quote', 'text', 'evidence', 'content', 'snippet', 'passage', 'body'];
const SOURCE_KEYS = ['source', 'id', 'sourceId', 'doc', 'document', 'kb', 'article'];
/** A JSON key a checker's evidence string starts with, the way models leak it: `excerpt":"`, `"excerpt": "`. */
const LEAKED_KEY = new RegExp(`^"?(${[...QUOTE_KEYS, ...SOURCE_KEYS].join('|')})"?\\s*:\\s*`, 'i');
/** A source id in front of a quote: "KB-150", "FAQ-12", "DOC_7-3". */
const LEADING_SOURCE_ID = /^([A-Z][A-Z0-9_]*-\d+(?:[A-Za-z][A-Za-z0-9]*)?)(?=\s*[:"“,—–-]|\s*$)[\s:,—–-]*/;

const EDGE = new Set([...' \t\n\r{}[],"“”\'‘’']);

function tidyQuote(text: string): string {
  const s = text.replace(/\\"/g, '"');
  let start = 0;
  let end = s.length;
  while (start < end && EDGE.has(s[start])) start++;
  while (end > start && EDGE.has(s[end - 1])) end--;
  return s.slice(start, end).replace(/\s+/g, ' ').trim();
}

/**
 * A checker's evidence as the passage it quotes and the source it names,
 * apart. Models hand it over as an object, as JSON, or as a string with
 * JSON leaking into it (`KB-150 "excerpt": "Return any grinder..."`,
 * `excerpt":"Return any grinder...`); the run view shows the quote once,
 * with its source beside it, whichever way it came.
 */
export function splitEvidence(raw: unknown): { quote: string; source?: string } {
  const fromObject = (o: Record<string, unknown>): { quote: string; source?: string } | null => {
    const quoteKey = QUOTE_KEYS.find((k) => typeof o[k] === 'string' && (o[k] as string).trim());
    if (!quoteKey) return null;
    const sourceKey = SOURCE_KEYS.find((k) => (typeof o[k] === 'string' || typeof o[k] === 'number') && String(o[k]).trim());
    const inner = splitEvidence(o[quoteKey]);
    const source = sourceKey ? String(o[sourceKey]).trim() : inner.source;
    return { quote: inner.quote, ...(source ? { source } : {}) };
  };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return fromObject(raw as Record<string, unknown>) ?? { quote: '' };
  let s = String(raw ?? '').trim();
  if (/^\{[\s\S]*\}$/.test(s)) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') {
        const got = fromObject(parsed);
        if (got) return got;
      }
    } catch {
      // Not JSON after all: read it as text.
    }
  }
  let source: string | undefined;
  for (let i = 0; i < 6; i++) {
    s = s.replace(/^[\s{[,]+/, '');
    const id = source ? null : LEADING_SOURCE_ID.exec(s);
    if (id) {
      source = id[1];
      s = s.slice(id[0].length);
      continue;
    }
    const key = LEAKED_KEY.exec(s);
    if (!key) break;
    s = s.slice(key[0].length);
    if (SOURCE_KEYS.some((k) => k.toLowerCase() === key[1].toLowerCase())) {
      const value = /^"([^"]*)"\s*,?\s*/.exec(s);
      if (value) {
        source = source ?? (value[1].trim() || undefined);
        s = s.slice(value[0].length);
      }
    }
  }
  // The way a checker quotes: "the passage" (KB-150).
  const open = s.lastIndexOf('(');
  const tail = open > 0 ? /^\(([A-Z][A-Z0-9_]*-\d+(?:[A-Za-z][A-Za-z0-9]*)?)\)\s*$/.exec(s.slice(open)) : null;
  if (tail && s.slice(0, open).trim()) {
    s = s.slice(0, open).trimEnd();
    source = source ?? tail[1];
  }
  return { quote: tidyQuote(s), ...(source ? { source } : {}) };
}
