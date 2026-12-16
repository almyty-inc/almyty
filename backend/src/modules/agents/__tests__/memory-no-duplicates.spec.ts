import { AgentMemoryKeeper, factsPrompt, recallBlock, restatedKnown, withoutRecall } from '../agent-memory.keeper';
import { sameMemory } from '../../memory/canonical/memory-dedupe.helper';

/**
 * Found recording on staging (agent bbe1d7cf "My companion", save: facts):
 *  - run 86b669e3 kept each fact the person stated twice: once from the
 *    model's store_memory call, once from the run's fact extraction;
 *  - run 56b8fdec recalled 4 memories and saved all 4 again as new facts.
 * A memory the scope already holds is not written again.
 */

const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model' } as any;
const team = { main: MAIN } as any;
const agent = (memoryConfig: any = { enabled: true, save: 'facts' }) => ({ id: 'agent-1', name: 'My companion', memoryConfig }) as any;
const run = (over: any = {}) =>
  ({
    id: 'run-1', organizationId: 'org-1', userId: 'u-1', endUserId: null, conversationId: null,
    input: { message: "Hi, I'm Ava. I live in Berlin and I prefer tea over coffee." },
    output: 'Nice to meet you, Ava! Noted: Berlin, and tea over coffee.',
    steps: [] as any[], totalCost: 0, metadata: {}, workingMemory: {},
    ...over,
  }) as any;

/** An account backed by a list, with the real sameMemory behind findSame, as MemoryAccountsService has it. */
function account() {
  const rows: any[] = [];
  const memoryAccounts = {
    put: jest.fn(async (_org: string, _acc: string, input: any) => {
      const row = { id: `mem-${rows.length + 1}`, mode: 'memory', tier: input.tier, content: input.content, scope: input.scope };
      rows.push(row);
      return row;
    }),
    search: jest.fn(async () => rows.map((item) => ({ item, score: 0.9 }))),
    findSame: jest.fn(
      async (_org: string, _acc: string, scope: any, content: string) =>
        rows.find((r) => r.scope.scope_id === scope.scope_id && sameMemory(r.content, content)) ?? null,
    ),
  };
  return { rows, memoryAccounts };
}

function keeperWith(memoryAccounts: any, facts: string[]) {
  const callModel = jest.fn(async () => ({ content: JSON.stringify({ facts }) }));
  const k = new AgentMemoryKeeper({ memoryAccounts, logger: { warn: jest.fn() } } as any, { callModel } as any);
  return { k, callModel };
}

/** A run end to end, as the step processor drives it: recall, the model's saves, prepareSave, afterRun. */
async function finish(k: AgentMemoryKeeper, r: any, a = agent()) {
  const prepared = await k.prepareSave(a, r, team);
  await k.afterRun(a, r, team, prepared);
}

describe('one fact the person states is kept once (run 86b669e3)', () => {
  it("does not write the run's facts that the model saved with store_memory", async () => {
    const { rows, memoryAccounts } = account();
    const { k } = keeperWith(memoryAccounts, ["The user's name is Ava.", 'User prefers tea over coffee', 'Ava lives in Berlin.']);
    const r = run();
    await k.store(agent(), r, team, { content: "User's name is Ava", type: 'fact' });
    await k.store(agent(), r, team, { content: 'The user prefers tea over coffee.', type: 'preference' });

    await finish(k, r);

    expect(rows.map((x) => x.content)).toEqual(["User's name is Ava", 'The user prefers tea over coffee.', 'Ava lives in Berlin.']);
    const saves = r.steps.filter((s: any) => s.type === 'memory_save');
    expect(saves[0].output).toMatchObject({ saved: 2 });
    expect(saves[1].output).toMatchObject({ saved: 1, duplicates: 2 });
  });

  it('tells the fact extraction what the model saved, so it does not pick it again', async () => {
    const { memoryAccounts } = account();
    const { k, callModel } = keeperWith(memoryAccounts, []);
    const r = run();
    await k.store(agent(), r, team, { content: "User's name is Ava" });
    await k.prepareSave(agent(), r, team);
    const [, , req] = callModel.mock.calls[0] as any[];
    expect(req.messages[0].content).toContain("1. User's name is Ava");
  });

  it('dedupes even when afterRun makes the facts call itself, after the model saves were written', async () => {
    const { rows, memoryAccounts } = account();
    const { k } = keeperWith(memoryAccounts, ['User name is Ava']);
    const r = run();
    await k.store(agent(), r, team, { content: "The user's name is Ava." });
    await k.afterRun(agent(), r, team);
    expect(rows).toHaveLength(1);
  });
});

describe('what a run recalled is not saved again (run 56b8fdec)', () => {
  const RECALLED = ["User's name is Ava.", 'Ava lives in Berlin.', 'Ava prefers tea over coffee.', 'Ava works at Northwind AI as a data analyst.'];

  async function seeded() {
    const acc = account();
    for (const content of RECALLED) {
      acc.rows.push({ id: `old-${acc.rows.length + 1}`, mode: 'memory', tier: 'long', content, scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } });
    }
    return acc;
  }

  it('saves none of the 4 recalled memories when the answer says them again', async () => {
    const { rows, memoryAccounts } = await seeded();
    // What the facts call returned on 56b8fdec: the recalled memories, reworded a little.
    const { k, callModel } = keeperWith(memoryAccounts, ["The user's name is Ava", 'ava lives in berlin', 'Ava prefers tea over coffee', 'Ava works at Northwind AI as a data analyst']);
    const r = run({ input: { message: 'What do you remember about me?' }, output: 'You are Ava, you live in Berlin, prefer tea, and work at Northwind AI as a data analyst.' });

    await k.recallAtStart(agent(), r, async () => '');
    await finish(k, r);

    expect(rows).toHaveLength(4);
    const facts = r.steps.find((s: any) => s.type === 'memory_save');
    expect(facts.output).toMatchObject({ saved: 0, duplicates: 4 });
    // The extraction is told what the run was given.
    const [, , req] = callModel.mock.calls[0] as any[];
    RECALLED.forEach((m, i) => expect(req.messages[0].content).toContain(`${i + 1}. ${m}`));
  });

  it('still saves what is new alongside the recalled ones', async () => {
    const { rows, memoryAccounts } = await seeded();
    const { k } = keeperWith(memoryAccounts, ['Ava lives in Berlin', 'Ava has a dog named Pixel.']);
    const r = run({ input: { message: 'I got a dog, his name is Pixel.' }, output: 'Congrats on Pixel!' });
    await k.recallAtStart(agent(), r, async () => '');
    await finish(k, r);
    expect(rows.map((x) => x.content)).toEqual([...RECALLED, 'Ava has a dog named Pixel.']);
  });

  it("answers the model's store_memory of a recalled memory with 'already in memory'", async () => {
    const { rows, memoryAccounts } = await seeded();
    const { k } = keeperWith(memoryAccounts, []);
    const r = run();
    await k.recallAtStart(agent(), r, async () => '');
    const res = await k.store(agent(), r, team, { content: 'Ava lives in Berlin' });
    expect(res.result).toMatch(/already in memory/i);
    await finish(k, r);
    expect(rows).toHaveLength(4);
  });

  it('keeps no recalled-memories block in what the facts are picked from', async () => {
    const block = recallBlock([{ item: { mode: 'memory', tier: 'long', content: 'Ava lives in Berlin.' } as any }]);
    expect(withoutRecall(`What do you know?${block}`)).toBe('What do you know?');
    expect(withoutRecall(`Before${block}\n\nAfter`)).toBe('Before\n\nAfter');

    const { memoryAccounts } = account();
    const { k, callModel } = keeperWith(memoryAccounts, []);
    const r = run({ output: `Here is what I have.${block}` });
    await k.prepareSave(agent(), r, team);
    const [, , req] = callModel.mock.calls[0] as any[];
    expect(req.messages[1].content).not.toContain('Relevant Memories');
  });
});

describe('the store boundary', () => {
  it('does not write a memory the scope already holds, whatever path brought it', async () => {
    const { rows, memoryAccounts } = account();
    rows.push({ id: 'old-1', mode: 'memory', content: 'Ava prefers tea over coffee', scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } });
    const { k } = keeperWith(memoryAccounts, ['ava prefers TEA over coffee!']);
    // No recall on this run: only the store boundary sees the old memory.
    const r = run();
    await finish(k, r);
    expect(rows).toHaveLength(1);
    expect(memoryAccounts.findSame).toHaveBeenCalledWith('org-1', 'almyty-native', { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' }, 'ava prefers TEA over coffee!', {});
  });

  it('writes a fact whose number changed: a new budget is a new fact', async () => {
    const { rows, memoryAccounts } = account();
    rows.push({ id: 'old-1', mode: 'memory', content: 'The Q3 budget for the Berlin office is 5000 EUR.', scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } });
    const { k } = keeperWith(memoryAccounts, ['The Q3 budget for the Berlin office is 6000 EUR.']);
    await finish(k, run());
    expect(rows).toHaveLength(2);
  });

  it('only compares within the scope: the same text in another agent is written', async () => {
    const { rows, memoryAccounts } = account();
    rows.push({ id: 'old-1', mode: 'memory', content: 'Ava lives in Berlin.', scope: { scope_type: 'agent', scope_id: 'org-1:agent:other' } });
    const { k } = keeperWith(memoryAccounts, ['Ava lives in Berlin.']);
    await finish(k, run());
    expect(rows).toHaveLength(2);
  });

  it('uses the native store directly when there is no accounts service', async () => {
    const put = jest.fn(async () => ({ id: 'new' }));
    const findSameMemory = jest.fn(async () => ({ id: 'old-1', content: 'Ava lives in Berlin.' }));
    const callModel = jest.fn(async () => ({ content: JSON.stringify({ facts: ['Ava lives in Berlin'] }) }));
    const k = new AgentMemoryKeeper({ memoryService: { put, findSameMemory }, logger: { warn: jest.fn() } } as any, { callModel } as any);
    await finish(k, run());
    expect(findSameMemory).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  });

  it('a lookup that fails does not cost the save', async () => {
    const { rows, memoryAccounts } = account();
    memoryAccounts.findSame.mockRejectedValueOnce(new Error('service down'));
    const { k } = keeperWith(memoryAccounts, ['Ava lives in Berlin.']);
    await finish(k, run());
    expect(rows).toHaveLength(1);
  });

  it('the facts prompt lists nothing extra when nothing is known', () => {
    expect(factsPrompt([])).not.toContain('remembers these already');
    expect(factsPrompt([], ['Ava lives in Berlin.'])).toContain('remembers these already');
  });
});

// The run view lists what a save wrote and says how many it left out as
// already known: the step carries the saved texts and the duplicate count.
describe('a memory_save step says what it saved and what was already known', () => {
  it("records the saved facts' text and counts the recalled ones it skipped", async () => {
    const { rows, memoryAccounts } = account();
    rows.push({ id: 'old-1', mode: 'memory', tier: 'long', content: 'User is vegetarian', scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } });
    const { k } = keeperWith(memoryAccounts, ['User is vegetarian.', 'User is training for a half marathon in April 2027.']);
    const r = run({ input: { message: 'Plan my dinners, I am training for a half marathon in April 2027.' }, output: 'Here is a plan.' });
    await k.recallAtStart(agent(), r, async () => '');
    await finish(k, r);
    const save = r.steps.find((s: any) => s.type === 'memory_save');
    expect(save.output).toMatchObject({ saved: 1, duplicates: 1, texts: ['User is training for a half marathon in April 2027.'] });
  });

  it('records the texts of what the model saved with store_memory', async () => {
    const { memoryAccounts } = account();
    const { k } = keeperWith(memoryAccounts, []);
    const r = run();
    await k.store(agent(), r, team, { content: 'User prefers tea\n  over coffee' });
    await finish(k, r);
    const save = r.steps.find((s: any) => s.type === 'memory_save');
    expect(save.output).toMatchObject({ saved: 1, texts: ['User prefers tea over coffee'] });
  });

  it('carries no texts when nothing was saved', async () => {
    const { memoryAccounts } = account();
    const { k } = keeperWith(memoryAccounts, []);
    const r = run();
    await finish(k, r);
    const save = r.steps.find((s: any) => s.type === 'memory_save');
    expect(save.output).toEqual({ saved: 0 });
  });
});

/**
 * Found on staging (run 0e7e01c7, "Plan my dinners for the rest of this
 * week."): the run recalled 2 facts and its answer was built on both ("all
 * vegetarian", "you're training for a half marathon in April 2027"), yet the
 * save step said only "saved: 0". The facts call is told what is remembered
 * and not to return it, so the filters after it had nothing to count. It now
 * says which remembered items the exchange stated again, and those count.
 */
describe('what the run already knew counts as already known (run 0e7e01c7)', () => {
  const RECALLED = ['User is vegetarian', 'User is training for a half marathon in April 2027'];
  const STAGING_RUN = {
    input: { message: 'Plan my dinners for the rest of this week.' },
    output:
      "I'll create a vegetarian dinner plan for you for the rest of this week (Wednesday through Sunday). Since you're training for a " +
      "half marathon in April 2027, I'll focus on nutritious, protein-rich vegetarian meals that support your training.\n\n" +
      '**Why this plan works:**\n- All vegetarian\n- High protein for marathon training recovery',
  };

  async function seeded() {
    const acc = account();
    for (const content of RECALLED) {
      acc.rows.push({ id: `old-${acc.rows.length + 1}`, mode: 'memory', tier: 'long', content, scope: { scope_type: 'agent', scope_id: 'org-1:agent:agent-1' } });
    }
    return acc;
  }

  function keeperAnswering(memoryAccounts: any, answer: unknown) {
    const callModel = jest.fn(async () => ({ content: typeof answer === 'string' ? answer : JSON.stringify(answer) }));
    return { k: new AgentMemoryKeeper({ memoryAccounts, logger: { warn: jest.fn() } } as any, { callModel } as any), callModel };
  }

  it('says 2 already known when the facts call names both recalled facts as stated again', async () => {
    const { rows, memoryAccounts } = await seeded();
    const { k, callModel } = keeperAnswering(memoryAccounts, { facts: [], known: [1, 2] });
    const r = run(STAGING_RUN);
    await k.recallAtStart(agent(), r, async () => '');
    await finish(k, r);

    expect(rows).toHaveLength(2);
    const save = r.steps.find((s: any) => s.type === 'memory_save');
    // The run view reads this as "Nothing new to save (2 already known)".
    expect(save.output).toEqual({ saved: 0, duplicates: 2 });
    // The call is asked for it, with the recalled facts numbered.
    const [, , req] = callModel.mock.calls[0] as any[];
    expect(req.messages[0].content).toContain('1. User is vegetarian\n2. User is training for a half marathon in April 2027');
    expect(req.messages[0].content).toContain('"known"');
  });

  it('counts nothing it was not told: an answer without "known" says saved 0 and no duplicates', async () => {
    const { memoryAccounts } = await seeded();
    const { k } = keeperAnswering(memoryAccounts, { facts: [] });
    const r = run(STAGING_RUN);
    await k.recallAtStart(agent(), r, async () => '');
    await finish(k, r);
    expect(r.steps.find((s: any) => s.type === 'memory_save').output).toEqual({ saved: 0 });
  });

  it('counts a known fact once when it is both returned anyway and named as known', async () => {
    const { rows, memoryAccounts } = await seeded();
    const { k } = keeperAnswering(memoryAccounts, { facts: ['The user is vegetarian.', 'User runs 40 km a week.'], known: [1, 2] });
    const r = run(STAGING_RUN);
    await k.recallAtStart(agent(), r, async () => '');
    await finish(k, r);
    expect(rows.map((x) => x.content)).toEqual([...RECALLED, 'User runs 40 km a week.']);
    expect(r.steps.find((s: any) => s.type === 'memory_save').output).toMatchObject({ saved: 1, duplicates: 2 });
  });

  it('ignores numbers that name no remembered item, and repeats', async () => {
    expect(restatedKnown(JSON.stringify({ facts: [], known: [0, 2, 2, 3, '1', 'x', 1.5] }), RECALLED)).toEqual([0, 1]);
    expect(restatedKnown('not json', RECALLED)).toEqual([]);
    expect(restatedKnown(JSON.stringify({ facts: [], known: [1] }), [])).toEqual([]);
  });

  it('asks for "known" only when something is remembered', () => {
    expect(factsPrompt([])).not.toContain('"known"');
  });
});
