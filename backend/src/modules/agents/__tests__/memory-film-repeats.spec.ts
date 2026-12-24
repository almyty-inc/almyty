import { ALREADY_RECALLED, AgentMemoryKeeper, RECALL_NOTE, alreadyRecalled, factsPrompt, recallBlock, withoutRecall } from '../agent-memory.keeper';
import { PLAIN_SAVE_RULE, storeMemoryDescription } from '../agent-runtime-builders';
import { sameMemory } from '../../memory/canonical/memory-dedupe.helper';

/**
 * A film recorded on staging (2026-12-22, autonomous agent, memory "This
 * agent's own" / "Facts it learns", no tools):
 *  - after the run's start recalled its memories, the model called
 *    recall_memory 2-4 more times and got the same memories back;
 *  - the run ended with two save steps, "Saved 1 new memory" (its
 *    store_memory call) and "Nothing new to save (1 already known)" (the
 *    fact extraction finding that same memory).
 */

const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model' } as any;
const team = { main: MAIN } as any;
const agent = { id: 'agent-1', name: 'Pottery helper', memoryConfig: { enabled: true, whose: 'agent', save: 'facts' } } as any;
const run = (over: any = {}) =>
  ({
    id: 'run-1', organizationId: 'org-1', userId: 'u-1', endUserId: null, conversationId: null,
    input: { message: 'What is the next step for my pottery shop?' },
    output: 'Next, order clay for the Saturday class.',
    steps: [] as any[], totalCost: 0, metadata: {}, workingMemory: {},
    ...over,
  }) as any;

function account(seed: string[] = []) {
  const rows: any[] = seed.map((content, i) => ({ id: `old-${i + 1}`, mode: 'memory', tier: 'long', content, scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } }));
  const memoryAccounts = {
    put: jest.fn(async (_org: string, _acc: string, input: any) => {
      const row = { id: `mem-${rows.length + 1}`, mode: 'memory', tier: input.tier, content: input.content, scope: input.scope };
      rows.push(row);
      return row;
    }),
    search: jest.fn(async () => rows.map((item, i) => ({ item, score: 0.9 - i / 10 }))),
    findSame: jest.fn(async (_o: string, _a: string, scope: any, content: string) => rows.find((r) => r.scope.scope_id === scope.scope_id && sameMemory(r.content, content)) ?? null),
  };
  return { rows, memoryAccounts };
}

function keeperWith(memoryAccounts: any, facts: string[], cost = 0) {
  const callModel = jest.fn(async (r: any) => {
    r.totalCost = (r.totalCost || 0) + cost;
    r.costs = { USD: (r.costs?.USD || 0) + cost };
    return { content: JSON.stringify({ facts }) };
  });
  return new AgentMemoryKeeper({ memoryAccounts, logger: { warn: jest.fn() } } as any, { callModel } as any);
}

describe('recall_memory after the run recalled at its start', () => {
  it('tells the model the memories were looked up already, and keeps that note out of what is saved', () => {
    const block = recallBlock([{ item: { mode: 'memory', tier: 'long', content: 'The shop opens on Saturdays.' } as any }]);
    expect(block).toContain(RECALL_NOTE);
    expect(withoutRecall(`What next?${block}`)).toBe('What next?');
  });

  it('answers a repeat lookup with a short "already in your context", not the same memories again', async () => {
    const { memoryAccounts } = account(['The shop opens on Saturdays.', 'Next step: order clay.']);
    const k = keeperWith(memoryAccounts, []);
    const r = run();
    await k.recallAtStart(agent, r, async () => '');
    const again = await k.recall(agent, r, { query: 'pottery shop next step' });
    expect(again.result).toEqual(alreadyRecalled(2));
    expect(JSON.stringify(again.result)).toContain('already in your context');
  });

  it('returns only memories the run was not given yet, as plain lines, and not twice', async () => {
    const acc = account(['The shop opens on Saturdays.']);
    const k = keeperWith(acc.memoryAccounts, []);
    const r = run();
    await k.recallAtStart(agent, r, async () => '');
    acc.rows.push({ id: 'new-1', mode: 'memory', tier: 'long', content: 'Clay comes from Brandt Supplies.', scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } });

    const first = await k.recall(agent, r, { query: 'clay' });
    expect(first.result).toBe('- Clay comes from Brandt Supplies.');
    expect(await k.recall(agent, r, { query: 'clay supplier' })).toEqual({ result: alreadyRecalled(2) });
  });

  it('answers with data the run view can count, the note for the model kept apart from it', async () => {
    const { memoryAccounts } = account(['Lisbon trip: 9 January 2027.', 'Hotel: Alfama.', 'Flight TP123.', 'Purpose: conference.']);
    const k = keeperWith(memoryAccounts, []);
    const r = run();
    await k.recallAtStart(agent, r, async () => '');
    const again = await k.recall(agent, r, { query: 'Lisbon trip January 2027 details' });
    expect(again.result).toEqual({ memories: [], alreadyInContext: 4, note: ALREADY_RECALLED });
  });
});

describe('how a fact is worded when saved', () => {
  it('tells the facts call to state facts plainly, dates resolved against today, no narration or hedging', () => {
    const prompt = factsPrompt([], [], new Date('2026-12-23T10:00:00Z'));
    expect(prompt).toContain('Today is 2026-12-23.');
    expect(prompt).toContain('The user flies to Lisbon on 9 January 2027.');
    expect(prompt).toMatch(/Resolve a relative or incomplete date .* into a full date with its year/);
    expect(prompt).toMatch(/No narration about when or how it was said, and no hedging/);
    expect(prompt).not.toMatch(/as the exchange gave them/);
  });

  it('gives store_memory the same rule', () => {
    const description = storeMemoryDescription({ memoryConfig: { enabled: true, save: 'facts', neverSave: 'passwords' } } as any);
    expect(description).toContain(PLAIN_SAVE_RULE);
    expect(PLAIN_SAVE_RULE).toMatch(/resolved against today to a full date with its year/);
    expect(PLAIN_SAVE_RULE).toMatch(/no narration .* and no hedging/);
    expect(description).toMatch(/Never save: passwords\.$/);
  });
});

describe('one save step when the facts add nothing to what the model saved', () => {
  it('records the store_memory save alone, with the facts call’s cost on it', async () => {
    const { rows, memoryAccounts } = account();
    // The facts call picks the very memory the model saved.
    const k = keeperWith(memoryAccounts, ['Next step for the pottery shop: order clay.'], 0.002);
    const r = run();
    await k.store(agent, r, team, { content: 'Next step for the pottery shop: order clay.', tags: ['pottery-shop', 'next-step'] });

    const prepared = await k.prepareSave(agent, r, team);
    await k.afterRun(agent, r, team, prepared);

    expect(rows).toHaveLength(1);
    const saves = r.steps.filter((s: any) => s.type === 'memory_save');
    expect(saves).toHaveLength(1);
    expect(saves[0].output).toMatchObject({ saved: 1 });
    expect(saves[0].output.duplicates).toBeUndefined();
    expect(saves[0].cost).toBeCloseTo(0.002, 9);
    expect(saves[0].costs).toEqual({ USD: 0.002 });
  });

  it('still records the facts step when it saves something new', async () => {
    const { memoryAccounts } = account();
    const k = keeperWith(memoryAccounts, ['Next step: order clay.', 'The class is on Saturday.']);
    const r = run();
    await k.store(agent, r, team, { content: 'Next step: order clay.' });
    await k.afterRun(agent, r, team, await k.prepareSave(agent, r, team));
    const saves = r.steps.filter((s: any) => s.type === 'memory_save');
    expect(saves.map((s: any) => s.output.saved)).toEqual([1, 1]);
  });

  it('a run with no store_memory call keeps its "Nothing new to save" step', async () => {
    const { memoryAccounts } = account(['Next step: order clay.']);
    const k = keeperWith(memoryAccounts, ['Next step: order clay.']);
    const r = run();
    await k.recallAtStart(agent, r, async () => '');
    await k.afterRun(agent, r, team, await k.prepareSave(agent, r, team));
    const saves = r.steps.filter((s: any) => s.type === 'memory_save');
    expect(saves).toHaveLength(1);
    expect(saves[0].output).toMatchObject({ saved: 0 });
  });
});

describe('a run that says nothing new about what it recalled', () => {
  // Filmed on staging (2026-12-23): a run recalled 4 facts, the person said
  // nothing new, and the step read "Saved 1 new fact (3 already known)": the
  // fourth came back as a shorter phrasing of a recalled one and was written.
  const recalled = [
    'The pottery class meets on Saturday mornings at 10.',
    'Clay is ordered from Brandt Supplies.',
    'The shop owner is called Mira.',
    'The user prefers short answers with a list of next steps.',
  ];

  it('counts all four as already known and writes nothing', async () => {
    const { rows, memoryAccounts } = account(recalled);
    const k = keeperWith(memoryAccounts, [
      'The pottery class meets on Saturday mornings at 10.',
      'Clay is ordered from Brandt Supplies',
      "The shop owner's name is Mira.",
      'The user prefers short answers.',
    ]);
    const r = run();
    await k.recallAtStart(agent, r, async () => '');
    await k.afterRun(agent, r, team, await k.prepareSave(agent, r, team));

    expect(rows).toHaveLength(4);
    const saves = r.steps.filter((s: any) => s.type === 'memory_save');
    expect(saves).toHaveLength(1);
    expect(saves[0].output).toMatchObject({ saved: 0, duplicates: 4 });
    expect(saves[0].output.texts).toBeUndefined();
  });

  it('still saves a fact that adds something, and counts only the inserted one', async () => {
    const { rows, memoryAccounts } = account(recalled);
    const k = keeperWith(memoryAccounts, ['The pottery class meets on Saturday mornings at 10.', 'The kiln is fired on Sundays.']);
    const r = run();
    await k.recallAtStart(agent, r, async () => '');
    await k.afterRun(agent, r, team, await k.prepareSave(agent, r, team));

    expect(rows.map((x) => x.content)).toContain('The kiln is fired on Sundays.');
    const saves = r.steps.filter((s: any) => s.type === 'memory_save');
    expect(saves[0].output).toMatchObject({ saved: 1, duplicates: 1, texts: ['The kiln is fired on Sundays.'] });
  });
});
