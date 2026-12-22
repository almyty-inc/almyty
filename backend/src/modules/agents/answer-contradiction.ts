/**
 * An answer that contradicts itself: the same question answered both Yes
 * and No. A model that writes "(1) Full refund: Yes", reasons on, and then
 * gives a "Revised Decision" with "(1) Full refund: No" leaves both in the
 * reply a customer reads (run 9218b294). Whichever is right, the reply is
 * wrong to send as it stands, so the code fails it on its own, beside the
 * checkers. Nothing here knows any domain: it reads lines of the form
 * "(1) Label: Yes" / "1. **Label:** No" / "- Label: yes".
 */

import { CODE_CHECKER, type CodeFinding } from './answer-checks';

/** Labels that name no question of their own: two of them may answer different questions. */
const GENERIC = new Set(['answer', 'decision', 'result', 'verdict', 'status', 'response', 'reply', 'conclusion', 'outcome', 'final answer', 'final decision', 'summary']);

/** A line of the answer, without markdown marks: "**(1) Full refund:** **Yes**." reads "(1) Full refund: Yes." */
function bare(line: string): string {
  return line
    .replace(/[*_`]/g, '')
    .replace(/^\s*(?:#{1,6}|>)\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

type Said = { key: string; label: string; value: 'yes' | 'no'; line: string };

/** What a line answers, when it answers a question Yes or No: "(1) Full refund: Yes". */
function answerOfLine(raw: string): Said | null {
  const line = bare(raw);
  const m = /^(?:[-•]\s*)?(?:\(?(\d{1,2})[).:]\s*)?([A-Za-z][A-Za-z0-9 '/&-]{1,80}?)\s*:\s*(yes|no)(?=\s*(?:$|[.,;:!()\-–—]))/i.exec(line)
    ?? /^(?:[-•]\s*)?\(?(\d{1,2})[).:]\s*()(yes|no)(?=\s*(?:$|[.,;:!()\-–—]))/i.exec(line);
  if (!m) return null;
  const num = m[1] ?? '';
  const label = (m[2] ?? '').trim();
  const name = label.toLowerCase().replace(/\s+/g, ' ');
  if (!label && !num) return null;
  if (!num && GENERIC.has(name)) return null;
  const key = label ? `${GENERIC.has(name) ? num : ''}|${name}` : `${num}|`;
  return { key, label: label || `(${num})`, value: m[3].toLowerCase() as 'yes' | 'no', line };
}

/** Each question the answer answers both Yes and No, as a finding that names it. */
export function selfContradictions(answer: string): CodeFinding[] {
  const first = new Map<string, Said>();
  const out: CodeFinding[] = [];
  const reported = new Set<string>();
  for (const raw of String(answer ?? '').split('\n')) {
    const said = answerOfLine(raw);
    if (!said) continue;
    const before = first.get(said.key);
    if (!before) {
      first.set(said.key, said);
      continue;
    }
    if (before.value === said.value || reported.has(said.key)) continue;
    reported.add(said.key);
    const [yes, no] = before.value === 'yes' ? [before, said] : [said, before];
    out.push({
      rule: `the answer contradicts itself: it answers "${before.label}" both Yes and No`,
      evidence: `"${yes.line}" and "${no.line}"`,
      checker: CODE_CHECKER,
      claim: before.line.length > 300 ? `${before.line.slice(0, 299)}…` : before.line,
      code: 'self_contradiction',
      kind: 'deterministic',
      item: before.label,
      field: 'answer',
    });
  }
  return out;
}
