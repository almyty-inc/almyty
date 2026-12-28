import { recallForAgent, topicTerms } from '../memory-recall-scope';

const item = (id: string, content: string, agentId: string | null, mode: 'memory' | 'document' = 'memory') => ({
  item: { id, content, mode, provenance: agentId ? { agent_id: agentId } : null } as any,
  score: 0.5,
  signal: 'hybrid' as const,
});

/**
 * Second Look test: a contract reviewer remembering per person was handed
 * "keep Fridays free", saved weeks earlier by a scheduling agent.
 */
describe('recallForAgent', () => {
  const query = 'Review the Northgate contract: EUR 1.4M stock, a EUR 22k cap, no DPA in 6.1, 12-month renewal with 120 days notice.';
  const ranked = [
    item('own', 'Decision 27 Dec: we do not sign Northgate until they sign a DPA for 6.1.', 'second-look'),
    item('fridays', 'The user wants to keep Fridays free.', 'scheduler'),
    item('meetings', 'Meeting preferences: mornings, 30 minutes.', 'scheduler'),
    item('renewals', 'Never accept auto-renewal notice periods longer than 60 days in a contract.', 'legal-helper'),
    item('typed', 'Ava works at Northwind.', null),
    item('doc', 'Standard DPA template v3', 'importer', 'document'),
  ];

  it("keeps this agent's own memories, the person's own, documents, and other agents' only when on topic", () => {
    const kept = recallForAgent(ranked, { scopeType: 'user', agentId: 'second-look', query }).map((r) => r.item.id);
    expect(kept).toEqual(['own', 'renewals', 'typed', 'doc']);
  });

  it('leaves an agent scope and the shared organization memory as they were', () => {
    expect(recallForAgent(ranked, { scopeType: 'agent', agentId: 'second-look', query })).toBe(ranked);
    expect(recallForAgent(ranked, { scopeType: 'workspace', agentId: 'second-look', query })).toBe(ranked);
  });

  it("brings another agent's memory back when the request is about it", () => {
    const kept = recallForAgent(ranked, { scopeType: 'user', agentId: 'second-look', query: 'Can we move the review to Friday?' }).map((r) => r.item.id);
    expect(kept).toContain('fridays');
  });

  it('matches words by stem and ignores filler words', () => {
    expect(topicTerms('The user wants decisions')).toEqual(new Set(['decis']));
    expect(topicTerms('decision')).toEqual(new Set(['decis']));
  });
});
