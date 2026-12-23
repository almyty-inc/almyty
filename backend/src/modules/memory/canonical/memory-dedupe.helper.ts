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

/**
 * Words that tell two phrasings of one fact apart without changing it
 * ("The user's name is Ava" / "User name: Ava" / "The user is called Ava").
 */
const FILLER = new Set([
  'a', 'an', 'the', 's', 'is', 'are', 'was', 'were', 'be', 'of', 'to', 'and',
  'user', 'users', 'person', 'persons', 'their', 'his', 'her', 'my', 'i', 'am',
  'name', 'named', 'called',
]);

/** A word's plain form, so "prefers" and "prefer" are one word; "class" keeps its s. */
const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/** Words that turn a statement around: "likes tea" is not "does not like tea". */
const NEGATIONS = new Set(['not', 'no', 'never', 'nor', 'none', 'nothing', 'cannot', 'without', 't']);

const wordsOf = (key: string) => new Set(key.split(' ').filter((w) => w && !FILLER.has(w)).map(stem));
const hasDigit = (w: string) => /\p{N}/u.test(w);
const negated = (s: Set<string>) => [...s].some((w) => NEGATIONS.has(w));

/** How much of their wording two texts must share to be one memory. */
export const NEAR_SAME_MIN = 0.85;

/**
 * Whether `text` says nothing `kept` does not say already: the same once
 * normalised (memoryKey), near-exact (sharing NEAR_SAME_MIN of their words
 * beyond filler, with every number the same), or a shorter phrasing whose
 * every word is in `kept` ("The user prefers the Saturday digest" after
 * "The user prefers the digest on Saturday mornings"). A changed number,
 * date or version is a new fact, and so is one that negates the other.
 * The order matters for the last case: `kept` is the memory held already
 * (recalled, stored, saved earlier), `text` the one about to be written.
 */
export function sameMemory(kept: string, text: string): boolean {
  const ka = memoryKey(kept);
  const kb = memoryKey(text);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const wa = wordsOf(ka);
  const wb = wordsOf(kb);
  if (wa.size === 0 || wb.size === 0) return false;
  if (negated(wa) !== negated(wb)) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  // Says no word, and so no number, the kept memory does not.
  if (shared === wb.size) return true;
  const numbers = (s: Set<string>) => [...s].filter(hasDigit).sort().join(' ');
  if (numbers(wa) !== numbers(wb)) return false;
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
