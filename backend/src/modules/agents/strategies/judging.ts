/**
 * What a judge is asked, and how its answer is read, for the two judged
 * shapes: best of N (pick one) and consensus (say where they agree).
 *
 * Shared by the workflow `merge` node and the autonomous loop's Best of N
 * and Panel strategies, so the two execution shapes judge the same way
 * and a fix to the parse lands in both.
 */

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
 */
export function consensusJudgePrompt(responses: unknown[], question?: string): string {
  const asked = typeof question === 'string' ? question.trim() : '';
  return [
    'Several responses to the same question follow. Do two things.',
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
    'Reply in exactly this form, with nothing before the first line:',
    'AGREEING: <integer>',
    '<the answer>',
    '',
    ...(asked ? ['The question:', asked, ''] : []),
    ...responses.map((o, i) => `Response ${i + 1}: ${asText(o)}`),
  ].join('\n');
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
 * Read a consensus judge's reply: the `AGREEING: <n>` line and the answer
 * under it, or the older `{"agreeing": n, "answer": "..."}` JSON. A reply in
 * neither shape keeps its text as the answer and leaves `agreement`
 * undefined, because "we could not tell" must not read as "they agreed".
 */
export function parseConsensus(
  raw: string,
  responses: number,
  threshold: number,
): { answer: string; agreement: number | undefined; consensusReached: boolean } {
  let agreeing: number | undefined;
  let answer: string = raw;
  const line = agreeingLine(raw);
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
  return { answer, agreement, consensusReached: agreement !== undefined && agreement >= threshold };
}