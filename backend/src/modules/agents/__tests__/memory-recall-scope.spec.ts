import { recallForAgent, visibleToAgent } from '../memory-recall-scope';

const item = (id: string, content: string, agentId: string | null, mode: 'memory' | 'document' = 'memory') => ({
  item: { id, content, mode, provenance: agentId ? { agent_id: agentId } : null } as any,
  score: 0.5,
  signal: 'hybrid' as const,
});

/**
 * Second Look test: a contract reviewer remembering per person was handed
 * "keep Fridays free", saved weeks earlier by a scheduling agent. Second
 * Look 2: asked what was decided, an agent listed a decision another agent
 * of the same person had saved, because the two shared the word "decision".
 */
describe('recallForAgent', () => {
  const query = 'What did we decide about Northgate? Review the contract: no DPA in 6.1.';
  const ranked = [
    item('own', 'Decision 27 Dec: we do not sign Northgate until they sign a DPA for 6.1.', 'second-look-2'),
    item('other-decision', 'Decision: we do not sign Northgate until they sign a DPA.', 'second-look-chat'),
    item('fridays', 'The user wants to keep Fridays free.', 'scheduler'),
    item('typed', 'Ava works at Northwind.', null),
    item('doc', 'Standard DPA template v3', 'importer', 'document'),
  ];

  it("keeps this agent's own memories, the person's own and documents, never another agent's", () => {
    const kept = recallForAgent(ranked, { scopeType: 'user', agentId: 'second-look-2', query }).map((r) => r.item.id);
    expect(kept).toEqual(['own', 'typed', 'doc']);
  });

  it("does not bring another agent's memory back even when the request is about it", () => {
    const kept = recallForAgent(ranked, { scopeType: 'user', agentId: 'second-look-2', query: 'Can we move the review to Friday?' }).map((r) => r.item.id);
    expect(kept).not.toContain('fridays');
    expect(kept).not.toContain('other-decision');
  });

  it('leaves an agent scope and the shared organization memory as they were', () => {
    expect(recallForAgent(ranked, { scopeType: 'agent', agentId: 'second-look-2', query })).toBe(ranked);
    expect(recallForAgent(ranked, { scopeType: 'workspace', agentId: 'second-look-2', query })).toBe(ranked);
  });

  it('visibleToAgent: own, unattributed and documents only', () => {
    expect(visibleToAgent(ranked[0].item, 'second-look-2')).toBe(true);
    expect(visibleToAgent(ranked[1].item, 'second-look-2')).toBe(false);
    expect(visibleToAgent(ranked[3].item, 'second-look-2')).toBe(true);
    expect(visibleToAgent(ranked[4].item, 'second-look-2')).toBe(true);
  });
});