import { AgentMemoryKeeper } from '../agent-memory.keeper';
import { BUILT_IN_TOOLS } from '../agent-runtime.service';

/**
 * Second Look 2, run 0e482238: asked to forget a test rule ("at most 10
 * hours a week") it had saved in its owner's memory, the agent said it had
 * "withdrawn" it but could not erase it, and the rule stayed for every
 * later run. forget_memory deletes it, and only what the agent may answer
 * for: never another agent's memory in the same person's scope.
 */
describe('forget_memory', () => {
  const mem = (id: string, content: string, agentId: string | null) => ({
    item: { id, mode: 'memory', tier: 'long', content, provenance: agentId ? { agent_id: agentId } : null },
    score: 0.9,
    signal: 'fts',
  });

  function build(memoryConfig: Record<string, any>, found: any[]) {
    const search = jest.fn(async () => found);
    const deleteInScope = jest.fn(async () => true);
    const keeper = new AgentMemoryKeeper(
      { memoryService: { search, deleteInScope }, logger: { warn: jest.fn() } } as any,
      {} as any,
    );
    const agent: any = { id: 'agent-sl2', name: 'Second Look 2', memoryConfig };
    const run: any = { id: 'run-1', organizationId: 'org-1', userId: 'user-1', endUserId: null, metadata: {}, workingMemory: {} };
    return { keeper, agent, run, search, deleteInScope };
  }

  it("deletes the agent's own memory from the person's scope and says what it deleted", async () => {
    const { keeper, agent, run, search, deleteInScope } = build({ enabled: true, whose: 'person' }, [
      mem('m-test', 'Test rule: at most 10 hours a week.', 'agent-sl2'),
    ]);

    const out = await keeper.forget(agent, run, { query: 'at most 10 hours a week' });

    const scope = { scope_type: 'user', scope_id: 'org-1:user:user-1' };
    expect((search.mock.calls[0] as any[])[0]).toMatchObject({ scope, mode: 'memory' });
    expect(deleteInScope).toHaveBeenCalledWith('m-test', scope, { user_id: 'user-1' });
    expect(out.result).toContain('Deleted from memory');
    expect(out.result).toContain('at most 10 hours a week');
  });

  it("never deletes another agent's memory in the same person's scope", async () => {
    const { keeper, agent, run, deleteInScope } = build({ enabled: true, whose: 'person' }, [
      mem('m-other', 'Decision: do not sign Northgate until the DPA is signed.', 'second-look-chat'),
    ]);

    const out = await keeper.forget(agent, run, { query: 'Northgate decision' });

    expect(deleteInScope).not.toHaveBeenCalled();
    expect(out.result).toMatch(/nothing was forgotten/i);
  });

  it('deletes one match by default, up to five when asked', async () => {
    const found = [1, 2, 3, 4, 5, 6, 7].map((n) => mem(`m${n}`, `rule ${n}`, 'agent-sl2'));
    const one = build({ enabled: true, whose: 'agent' }, found);
    await one.keeper.forget(one.agent, one.run, { query: 'rule' });
    expect(one.deleteInScope).toHaveBeenCalledTimes(1);

    const many = build({ enabled: true, whose: 'agent' }, found);
    await many.keeper.forget(many.agent, many.run, { query: 'rule', limit: 50 });
    expect(many.deleteInScope).toHaveBeenCalledTimes(5);
  });

  it('drops a matching save made earlier in the same run', async () => {
    const { keeper, agent, run } = build({ enabled: true, whose: 'agent' }, []);
    run.workingMemory = { pendingMemories: [{ content: 'Test rule: at most 10 hours a week.', tags: [] }, { content: 'Keep Fridays free.', tags: [] }] };

    const out = await keeper.forget(agent, run, { query: 'at most 10 hours a week' });

    expect(run.workingMemory.pendingMemories).toEqual([{ content: 'Keep Fridays free.', tags: [] }]);
    expect(out.result).toMatch(/Dropped 1/);
  });

  it('has nothing to forget from with memory off, and is offered only with memory on', async () => {
    const { keeper, agent, run } = build({ enabled: false }, []);
    expect((await keeper.forget(agent, run, { query: 'x' })).error).toMatch(/no memory/i);
    expect(BUILT_IN_TOOLS.forget_memory.parameters.required).toEqual(['query']);
  });
});
