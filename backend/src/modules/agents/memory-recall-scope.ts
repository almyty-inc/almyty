import type { RankedItem } from '../memory/canonical/canonical.types';

/**
 * What a person's memory gives one agent.
 *
 * An agent that remembers "per person" shares that person's memory with
 * every other per-person agent of theirs: one scope per person. Recall
 * took the nearest memories in it whatever they were, so a contract
 * reviewer was handed "The user wants to keep Fridays free", saved weeks
 * earlier by a scheduling agent, and both reviewers cited it (Second Look
 * test, runs f158c96f and a7ef1293). Nearest is not near: with a handful of
 * memories in the scope the top five are all of them.
 *
 * So, in a person's memory, an agent gets what it saved itself, what the
 * person added on the Memory page (no agent behind it), and documents; a
 * memory another agent saved only when it shares a word that matters with
 * what was asked. A scope that is the agent's own, or the shared
 * organization memory, is left as it was.
 */

/** Words too common to say two texts are about the same thing. */
const STOPWORDS = new Set(
  (
    'a about above after again against all also am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers him his how i if in into is it its just me more most my no nor not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours ' +
    'user users wants want wanted like likes prefer prefers preference preferences please thanks make made keep kept need needs think know tell said says get got use using used one two new good best well way much many any every thing things something time times today really'
  ).split(/\s+/),
);

/** A word's stem, enough to match "decision" with "decisions" or "signing" with "signed". */
function stem(word: string): string {
  return word.length > 5 ? word.slice(0, 5) : word;
}

/** The words of a text that say what it is about. */
export function topicTerms(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || STOPWORDS.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(stem(raw));
  }
  return out;
}

function sharesTopic(content: string, queryTerms: Set<string>): boolean {
  for (const term of topicTerms(content)) if (queryTerms.has(term)) return true;
  return false;
}

/**
 * The recalled memories one agent gets from a person's memory (see
 * above). Order is kept; a scope other than a person's passes through.
 */
export function recallForAgent(
  ranked: RankedItem[],
  context: { scopeType: string; agentId: string; query: string },
): RankedItem[] {
  if (context.scopeType !== 'user') return ranked;
  const queryTerms = topicTerms(context.query);
  return ranked.filter(({ item }) => {
    const savedBy = item?.provenance?.agent_id;
    if (!savedBy || savedBy === context.agentId || item.mode === 'document') return true;
    return sharesTopic(item.content ?? '', queryTerms);
  });
}
