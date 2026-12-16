/**
 * When two memories say the same thing. An agent's run can arrive at one
 * fact three ways: the model saves it (store_memory), the run's fact
 * extraction picks it out of the exchange, and a later run is given it by
 * recall and says it again. On staging (agent bbe1d7cf, runs 86b669e3 and
 * 56b8fdec) each of those wrote its own copy. A memory already kept in
 * the scope is not written again (AgentMemoryKeeper, findSameMemory).
 */

/** A memory's text as compared: case, accents, punctuation and spacing do not count. */
export function memoryKey(text: string): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Words that tell two phrasings of one fact apart without changing it ("The user's name is Ava" / "User name: Ava"). */
const FILLER = new Set([
  'a', 'an', 'the', 's', 'is', 'are', 'was', 'were', 'be', 'of', 'to', 'and',
  'user', 'users', 'person', 'persons', 'their', 'his', 'her', 'my', 'i', 'am',
]);

const wordsOf = (key: string) => new Set(key.split(' ').filter((w) => w && !FILLER.has(w)));
const hasDigit = (w: string) => /\p{N}/u.test(w);

/** How much of their wording two texts must share to be one memory. */
export const NEAR_SAME_MIN = 0.85;

/**
 * Whether two texts are one memory: the same once normalised (memoryKey),
 * or near-exact, sharing NEAR_SAME_MIN of their words beyond filler with
 * every number the same. A changed number, date or version is a new fact.
 */
export function sameMemory(a: string, b: string): boolean {
  const ka = memoryKey(a);
  const kb = memoryKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const wa = wordsOf(ka);
  const wb = wordsOf(kb);
  if (wa.size === 0 || wb.size === 0) return false;
  const numbers = (s: Set<string>) => [...s].filter(hasDigit).sort().join(' ');
  if (numbers(wa) !== numbers(wb)) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / (wa.size + wb.size - shared) >= NEAR_SAME_MIN;
}

/** `texts` without those that repeat one in `known` or an earlier one of `texts`. */
export function newMemories(texts: string[], known: string[]): string[] {
  const kept: string[] = [];
  for (const t of texts) {
    if (known.some((k) => sameMemory(k, t)) || kept.some((k) => sameMemory(k, t))) continue;
    kept.push(t);
  }
  return kept;
}
