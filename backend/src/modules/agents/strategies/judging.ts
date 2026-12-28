/**
 * What a judge is asked, and how its answer is read, for the two judged
 * shapes: best of N (pick one) and consensus (say where they agree).
 *
 * Shared by the workflow `merge` node and the autonomous loop's Best of N
 * and Panel strategies, so the two execution shapes judge the same way
 * and a fix to the parse lands in both.
 */

import { creditProblem } from './attribution';
const asText = (o: unknown): string => (typeof o === 'string' ? o : JSON.stringify(o));

/** The default best-of-N ask: the candidates, numbered from 1, and "answer with the number". */
export function bestOfNJudgePrompt(candidates: unknown[]): string {
  return `You are a judge. Pick the best response from these options:\n\n${candidates
    .map((o, i) => `Option ${i + 1}: ${asText(o)}`)
    .join('\n\n')}\n\nRespond with ONLY the number of the best option.`;
}

/**
 * The 0-based index the judge picked, clamped into range. A reply with no
 * number in front picks the first candidate and says so, so a caller can
 * record that the judge was not read rather than that it chose.
 */
export function parseBestOfNPick(answer: string, count: number): { index: number; read: boolean } {
  const pick = parseInt(answer, 10);
  if (Number.isNaN(pick)) return { index: 0, read: false };
  return { index: Math.max(0, Math.min(pick - 1, count - 1)), read: true };
}

/**
 * The consensus ask: how many agree on the substance, and the whole answer
 * written from what they say.
 *
 * The judge used to be asked for "the answer that group gives" inside a JSON
 * string. Three contract memos came back as "Do not sign as drafted.": the
 * group's bottom line, which then replaced the answer. The judge is now told
 * to write one complete reply, at the length and in the form the question
 * calls for, and to follow its own instructions on how to combine them. It
 * answers in plain text under an `AGREEING: <n>` line, so a long memo is
 * never squeezed into an escaped JSON string. `question` is what was asked,
 * when the caller has it (the autonomous panel does; a workflow merge node
 * sees only its branches).
 *
 * `names` labels each response with who wrote it (a panel's role names, in
 * the order of `responses`). A judged memo said "one reviewer" for every
 * finding, and "all three flagged clause 6.1" when one of the three never
 * mentioned it. The judge is told to say who raised a point, above all a
 * point only one of them raised, and never to claim an agreement the
 * responses do not show. Without names the responses are "Response 1"...,
 * and the judge refers to them by those labels.
 */
export function consensusJudgePrompt(responses: unknown[], question?: string, names?: string[]): string {
  const asked = typeof question === 'string' ? question.trim() : '';
  const labels = responseLabels(responses.length, names);
  return [
    'Several responses to the same question follow, each under the name of who wrote it. Do two things.',
    '',
    '1. Count how many of them agree on the substance of the answer — the',
    '   size of the largest group that says the same thing. Disagreement on',
    '   wording is not disagreement.',
    '2. Write the answer: one complete reply to the question, built from what',
    '   that group says, keeping every point, finding and recommendation any',
    '   response makes that the others do not contradict. Make it as long and',
    '   as detailed as the question needs, in the form it asks for (a memo, a',
    '   list, a table). Do not cut it down to a verdict or a one-line summary.',
    '   If you were given instructions of your own, they say how to combine',
    '   the responses: follow them.',
    '',
    'Say who raised what, by the names given below:',
    '- A point only one response makes: name that one ("Only <name> raised',
    '  this"). Never write "one reviewer" or "another response" instead of the name.',
    '- Where responses disagree, name who holds each position.',
    '- Claim agreement ("all", "both", "every reviewer", "they agreed") only for',
    '  a point each of those responses actually makes. A response that does not',
    '  mention a point did not agree with it: name the ones that made it, and',
    '  say which did not mention it when that matters.',
    '',
    'Reply in exactly this form, with nothing before the first line:',
    'AGREEING: <integer>',
    '<the answer>',
    'FINDINGS:',
    '<a JSON array>',
    '',
    'The FINDINGS line and its JSON array come last, after the whole answer.',
    'The array has one entry for each distinct finding, issue or',
    'recommendation in your answer, in the order the answer gives them:',
    '{"finding": "<a few words>", "source": "<where it is, e.g. a clause number; empty if none>", "priority": "high" or "normal", "raisedBy": [{"name": "<name>", "quote": "<their words>"}, ...]}',
    'priority is "high" for a point the answer says must change or blocks signing, else "normal".',
    'raisedBy holds the responses that make that specific point, and only those,',
    'each by its name exactly as given below and with a quote: 6 to 30 words',
    'copied exactly from that response, that state the point. A response that',
    'touches the same clause but says something else did not raise it: the',
    'other thing is a separate finding. If the finding names a figure or an',
    'abbreviation (EUR 17,100, 12 months, DPA), the quote must contain it; if',
    'that response never wrote it, that response did not make the point.',
    'Credits are checked against the responses word for word, and a credit',
    'whose quote is not there is dropped. A point no response raises, and a',
    'remark about who did not raise something, is not listed.',
    '',
    ...(asked ? ['The question:', asked, ''] : []),
    ...responses.map((o, i) => `Response from ${labels[i]}:\n${asText(o)}`),
  ].join('\n');
}

/**
 * The label each response goes under: its name when one is given, else
 * "Response <n>". Two responses with the same name are told apart by number.
 */
export function responseLabels(count: number, names?: string[]): string[] {
  const raw = Array.from({ length: count }, (_, i) => {
    const n = names?.[i];
    return typeof n === 'string' && n.trim() ? n.trim() : `Response ${i + 1}`;
  });
  return raw.map((label, i) =>
    raw.filter((l) => l === label).length > 1 ? `${label} (${raw.slice(0, i + 1).filter((l) => l === label).length})` : label,
  );
}

/**
 * One finding of a judged answer and the responses that raised it, by
 * label. Read against the answers (splitFindings with `answers`), every
 * credit carries the reviewer's own words in `quotes`; a credit whose quote
 * passed the word checks but has not been confirmed by the entailment check
 * (confirmFindings) is in `unconfirmed`, not `raisedBy`, so it never makes
 * a finding read as "only X caught this".
 */
export interface JudgedFinding {
  finding: string;
  source?: string;
  priority?: 'high';
  raisedBy: string[];
  unconfirmed?: string[];
  quotes?: Record<string, string>;
}

/** A `FINDINGS:` line on its own (bold marks allowed), upper case as the prompt asks. */
const FINDINGS_LINE = /^[ \t]*\**FINDINGS:\**[ \t]*$/gm;

/**
 * Split a judge's reply into the answer and its findings list. Only the
 * last `FINDINGS:` line followed by a JSON array (fenced or not) counts,
 * so a memo with a "FINDINGS:" heading of its own is left whole. The list
 * is kept only when it is an array whose entries name responses that were
 * given (`labels`, matched without regard to case); an entry naming none
 * of them is dropped, and a list that cannot be read is no list
 * (undefined), so the run view hides the comparison rather than guess.
 * The block is taken off the answer either way.
 *
 * With `answers` (each response whole, in the order of `labels`) a credit
 * stands only with a quote that passes creditProblem (attribution.ts)
 * against that response; it goes into `unconfirmed` until confirmFindings
 * has had the entailment check's verdict. A name without a quote is no
 * credit.
 */
export function splitFindings(text: string, labels?: string[], answers?: string[]): { answer: string; findings?: JudgedFinding[] } {
  let at = -1;
  let len = 0;
  for (const m of text.matchAll(FINDINGS_LINE)) {
    at = m.index ?? -1;
    len = m[0].length;
  }
  if (at === -1) return { answer: text };
  let block = text
    .slice(at + len)
    .trim()
    .replace(/^```(?:json)?\s*/i, '');
  if (block.endsWith('```')) block = block.slice(0, -3).trimEnd();
  if (!block.startsWith('[')) return { answer: text };
  const answer = text.slice(0, at).trimEnd();
  if (!labels?.length) return { answer };
  let parsed: unknown;
  try {
    parsed = JSON.parse(block);
  } catch {
    return { answer };
  }
  if (!Array.isArray(parsed)) return { answer };
  const byKey = new Map(labels.map((l) => [l.trim().toLowerCase(), l]));
  const answerOf = new Map(labels.map((l, i) => [l, typeof answers?.[i] === 'string' ? answers[i] : '']));
  const checking = Array.isArray(answers);
  const findings: JudgedFinding[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const finding = typeof (item as any).finding === 'string' ? (item as any).finding.trim().slice(0, 200) : '';
    if (!finding) continue;
    const source = typeof (item as any).source === 'string' && (item as any).source.trim() ? (item as any).source.trim().slice(0, 80) : undefined;
    const priority = (item as any).priority === 'high' ? ('high' as const) : undefined;
    const entries: unknown[] = Array.isArray((item as any).raisedBy) ? (item as any).raisedBy : [];
    const credited: string[] = [];
    const quotes: Record<string, string> = {};
    for (const e of entries) {
      const rawName = typeof e === 'string' ? e : e && typeof e === 'object' && typeof (e as any).name === 'string' ? (e as any).name : '';
      const name = byKey.get(rawName.trim().toLowerCase());
      if (!name || credited.includes(name)) continue;
      if (checking) {
        const quote = e && typeof e === 'object' && typeof (e as any).quote === 'string' ? (e as any).quote.trim() : '';
        if (creditProblem(finding, source, quote, answerOf.get(name) ?? '')) continue;
        quotes[name] = quote.slice(0, 400);
      }
      credited.push(name);
    }
    if (!credited.length) continue;
    findings.push({
      finding,
      ...(source ? { source } : {}),
      ...(priority ? { priority } : {}),
      ...(checking ? { raisedBy: [], unconfirmed: credited, quotes } : { raisedBy: credited }),
    });
  }
  return findings.length ? { answer, findings } : { answer };
}

/** Every unconfirmed credit, in order: what the entailment check is asked about. */
export function creditsToConfirm(findings: JudgedFinding[]): Array<{ finding: string; source?: string; name: string; quote: string }> {
  return findings.flatMap((f) => (f.unconfirmed ?? []).map((name) => ({ finding: f.finding, ...(f.source ? { source: f.source } : {}), name, quote: f.quotes?.[name] ?? '' })));
}

/**
 * Apply the entailment check's verdicts, in creditsToConfirm order: a yes
 * moves the credit into `raisedBy`, a no drops it and its quote. Without
 * verdicts (the check failed or could not be read) every credit stays
 * unconfirmed. A finding left with no credit at all is dropped.
 */
export function confirmFindings(findings: JudgedFinding[], verdicts: boolean[] | null): JudgedFinding[] {
  if (!verdicts) return findings;
  let k = 0;
  const out: JudgedFinding[] = [];
  for (const f of findings) {
    const raisedBy = [...f.raisedBy];
    const quotes = { ...(f.quotes ?? {}) };
    for (const name of f.unconfirmed ?? []) {
      if (verdicts[k++]) raisedBy.push(name);
      else delete quotes[name];
    }
    if (!raisedBy.length) continue;
    const { unconfirmed: _unconfirmed, ...rest } = f;
    out.push({ ...rest, raisedBy, quotes });
  }
  return out;
}

/**
 * The count on an `AGREEING: 3` first line (bold marks and spaces
 * allowed), and where the answer under it starts; null for any other reply.
 */
function agreeingLine(raw: string): { agreeing: number; rest: string } | null {
  const text = raw.replace(/^\s+/, '');
  const newline = text.indexOf('\n');
  const first = (newline === -1 ? text : text.slice(0, newline)).replace(/[*\s]/g, '');
  const read = /^AGREEING:(\d+)$/i.exec(first);
  if (!read) return null;
  return { agreeing: Number(read[1]), rest: newline === -1 ? '' : text.slice(newline + 1) };
}

/**
 * Read a consensus judge's reply: the `AGREEING: <n>` line, the answer
 * under it and the `FINDINGS:` list after it (splitFindings, read against
 * `labels`, the names the responses were given under, and `answers`, the
 * responses whole, when the credits are to be checked), or the older
 * `{"agreeing": n, "answer": "..."}` JSON. A reply in neither shape keeps
 * its text as the answer and leaves `agreement` undefined, because "we
 * could not tell" must not read as "they agreed".
 */
export function parseConsensus(
  raw: string,
  responses: number,
  threshold: number,
  labels?: string[],
  answers?: string[],
): { answer: string; agreement: number | undefined; consensusReached: boolean; findings?: JudgedFinding[] } {
  let agreeing: number | undefined;
  const split = splitFindings(raw, labels, answers);
  let answer: string = split.answer;
  const line = agreeingLine(split.answer);
  if (line) {
    agreeing = line.agreeing;
    answer = line.rest.trim();
  } else {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1));
        if (typeof parsed.agreeing === 'number') agreeing = parsed.agreeing;
        if (typeof parsed.answer === 'string') answer = parsed.answer;
      } catch {
        // Keep the raw answer; the agreement is then genuinely unknown.
      }
    }
  }
  const agreement =
    agreeing === undefined ? undefined : Math.max(0, Math.min(agreeing, responses)) / responses;
  return {
    answer,
    agreement,
    consensusReached: agreement !== undefined && agreement >= threshold,
    ...(split.findings ? { findings: split.findings } : {}),
  };
}