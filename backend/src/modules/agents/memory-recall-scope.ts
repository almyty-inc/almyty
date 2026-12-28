import type { RankedItem } from '../memory/canonical/canonical.types';

/**
 * What a person's memory gives one agent.
 *
 * An agent that remembers "per person" keeps its memories in that person's
 * scope, one scope per person. Recall used to take the nearest memories in
 * it whatever they were, so a contract reviewer was handed "The user wants
 * to keep Fridays free", saved weeks earlier by a scheduling agent (Second
 * Look test, runs f158c96f and a7ef1293). Letting another agent's memory
 * through when it shared a word with the request did not hold either: asked
 * "what did we decide?", Second Look 2 listed a decision another agent had
 * saved (Second Look 2, run 6226cde0), and a test rule saved in one agent
 * would have surfaced in every other agent of the same person.
 *
 * So, in a person's memory, an agent gets what it saved itself, what the
 * person added on the Memory page (no agent behind it), and documents.
 * What another agent saved stays with that agent. A scope that is the
 * agent's own, or the shared organization memory, is left as it was.
 */

/** Whether one memory in a person's scope belongs to `agentId`'s view of it. */
export function visibleToAgent(
  item: { mode?: string; provenance?: { agent_id?: string | null } | null } | null | undefined,
  agentId: string,
): boolean {
  const savedBy = item?.provenance?.agent_id;
  return !savedBy || savedBy === agentId || item?.mode === 'document';
}

/**
 * The recalled memories one agent gets from a person's memory (see
 * above). Order is kept; a scope other than a person's passes through.
 */
export function recallForAgent(
  ranked: RankedItem[],
  context: { scopeType: string; agentId: string; query?: string },
): RankedItem[] {
  if (context.scopeType !== 'user') return ranked;
  return ranked.filter(({ item }) => visibleToAgent(item, context.agentId));
}