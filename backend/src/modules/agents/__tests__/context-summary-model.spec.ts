import { AgentContextCompactor } from '../agent-context-compactor.helper';
import { CONTEXT_SUMMARY_ROLE, chargeRole } from '../autonomous-strategy.runner';

/**
 * "Cost by role" named no model on its "Context summaries" row: the
 * summary's calls have no step of their own. The compactor says which
 * model wrote the summary, and the role's line keeps it.
 */
describe('the model of a context summary', () => {
  const LONG = 'x'.repeat(4000);
  const messages = [
    { role: 'system', content: 'SYSTEM' },
    ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ${LONG}` })),
  ];
  const config = { enabled: true, providerId: 'p', maxContextTokens: 6000, keepRecentMessages: 2 };

  it('is the model that answered the summary call', async () => {
    const llm = { chat: jest.fn(async () => ({ message: { content: 'SUMMARY' }, model: 'gpt-oss:20b', usage: { totalTokens: 10 }, cost: 0.001 })) };
    const out = await new AgentContextCompactor(llm as any).compact(messages, { id: 'r', workingMemory: {} } as any, config, 'o');
    expect(out.folded).toBeGreaterThan(0);
    expect(out.model).toBe('gpt-oss:20b');
  });

  it('falls back to the model asked for, and is absent for a truncation', async () => {
    const llm = { chat: jest.fn(async () => ({ message: { content: 'SUMMARY' }, usage: { totalTokens: 10 }, cost: 0 })) };
    const asked = await new AgentContextCompactor(llm as any).compact(messages, { id: 'r', workingMemory: {} } as any, { ...config, model: 'mistral-small' }, 'o');
    expect(asked.model).toBe('mistral-small');
    const cut = await new AgentContextCompactor(llm as any).compact(messages, { id: 'r', workingMemory: {} } as any, { ...config, strategy: 'truncate' as const }, 'o');
    expect(cut.model).toBeUndefined();
  });

  it('is kept on the role line, each model once', () => {
    const run: any = { metadata: {} };
    chargeRole(run, CONTEXT_SUMMARY_ROLE, { cost: 0.001 } as any, 10, 1, 'gpt-oss:20b');
    chargeRole(run, CONTEXT_SUMMARY_ROLE, { cost: 0.001 } as any, 10, 1, 'gpt-oss:20b');
    expect(run.metadata.roleCosts.context_summary).toMatchObject({ name: 'Context summaries', purpose: 'summariser', calls: 2, model: 'gpt-oss:20b' });
    chargeRole(run, CONTEXT_SUMMARY_ROLE, { cost: 0.001 } as any, 10, 1, 'mistral-small');
    expect(run.metadata.roleCosts.context_summary.model).toBe('gpt-oss:20b, mistral-small');
  });
});
