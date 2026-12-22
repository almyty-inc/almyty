/**
 * The real tool names closest to one a model guessed. A model that called
 * `github_repos_repos_get_content` (no such tool) got "Tool ... not found"
 * and had to search; naming the nearest real tools in the error lets it
 * call the right one on its next step.
 */

/** Edit distance between two strings (insert, delete, replace), bounded by the longer length. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** The words of a tool name: split on _, -, ., spaces and camelCase, lower case. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** How alike two names are, 0 to 1: the better of their spelling and their shared words. */
function similarity(guess: string, real: string): number {
  const a = guess.toLowerCase();
  const b = real.toLowerCase();
  const spelling = 1 - editDistance(a, b) / Math.max(a.length, b.length, 1);
  const ga = new Set(wordsOf(guess));
  const gb = new Set(wordsOf(real));
  const shared = [...ga].filter((w) => gb.has(w)).length;
  const words = ga.size && gb.size ? (2 * shared) / (ga.size + gb.size) : 0;
  return Math.max(spelling, words);
}

/** Below this a name is not offered: it would send the model the wrong way. */
const MIN_SIMILARITY = 0.5;

/**
 * Up to `limit` real names closest to `guess`, closest first; none when
 * nothing is alike enough.
 */
export function closestToolNames(guess: string, names: string[], limit = 3): string[] {
  const g = String(guess ?? '').trim();
  if (!g) return [];
  return [...new Set(names.filter(Boolean))]
    .map((name) => ({ name, score: similarity(g, name) }))
    .filter((c) => c.score >= MIN_SIMILARITY && c.name !== g)
    .sort((x, y) => y.score - x.score || x.name.localeCompare(y.name))
    .slice(0, limit)
    .map((c) => c.name);
}

/** "Tool 'x' not found." with the closest real names, when there are any, so the model can call one next. */
export function toolNotFoundMessage(guess: string, names: string[], fallback = ''): string {
  const near = closestToolNames(guess, names);
  const base = `Tool '${guess}' not found`;
  if (near.length) return `${base}. Did you mean ${near.map((n) => `'${n}'`).join(', ')}?`;
  return fallback ? `${base}. ${fallback}` : base;
}
