import { readFileSync } from 'fs';
import { join } from 'path';

import { memoryKey, newMemories, sameMemory } from '../memory-dedupe.helper';
import { CanonicalMemoryService } from '../canonical-memory.service';
import { MemoryAccountsService } from '../memory-accounts.service';

describe('sameMemory', () => {
  it('sets case, accents, punctuation and spacing aside', () => {
    expect(memoryKey('  The user’s name is  Ava. ')).toBe('the user s name is ava');
    expect(sameMemory('Zoë lives in Köln.', 'zoe lives in koln')).toBe(true);
  });

  it('takes two phrasings of one fact for one memory', () => {
    expect(sameMemory("The user's name is Ava.", "User's name is Ava")).toBe(true);
    expect(sameMemory('User prefers tea over coffee', 'The user prefers tea over coffee.')).toBe(true);
    expect(sameMemory('The shop owner is called Mira.', "The shop owner's name is Mira.")).toBe(true);
  });

  it('keeps different facts apart', () => {
    expect(sameMemory('Ava prefers tea', 'Ava prefers coffee')).toBe(false);
    expect(sameMemory('Ava prefers tea', 'Ava prefers green tea')).toBe(false);
    expect(sameMemory('Ava lives in Berlin', '')).toBe(false);
  });

  it('never merges facts whose numbers differ, however long they are', () => {
    const a = 'The quarterly renewal meeting with Acme about the analytics contract is on 2026-12-20 in Berlin';
    expect(sameMemory(a, a.replace('2026-12-20', '2026-12-21'))).toBe(false);
    expect(sameMemory('billing-service pins lodash 4.17.21', 'billing-service pins lodash 4.17.20')).toBe(false);
  });

  it('takes a shorter phrasing of a kept memory for that memory, in that direction only', () => {
    const kept = 'The user prefers short answers with a list of next steps.';
    expect(sameMemory(kept, 'The user prefers short answers.')).toBe(true);
    expect(sameMemory(kept, 'User prefer short answers')).toBe(true);
    // The longer one says more than the kept short one: it is new.
    expect(sameMemory('The user prefers short answers.', kept)).toBe(false);
  });

  it('never takes a negated fact, or one with a number of its own, for a kept one', () => {
    expect(sameMemory('Ava does not like tea.', 'Ava likes tea')).toBe(false);
    expect(sameMemory("Ava doesn't like tea", 'Ava likes tea')).toBe(false);
    expect(sameMemory('The class meets on Saturday at 10', 'The class meets on Saturday at 11')).toBe(false);
    expect(sameMemory('The class meets on Saturday at 10', 'The class meets at 10')).toBe(true);
  });

  it('newMemories drops the known and the repeated', () => {
    expect(newMemories(['Ava lives in Berlin.', 'ava lives in berlin', 'Ava has a dog.'], ["The user's name is Ava"])).toEqual([
      'Ava lives in Berlin.',
      'Ava has a dog.',
    ]);
    expect(newMemories(['Ava lives in Berlin'], ['Ava lives in Berlin.'])).toEqual([]);
  });
});

describe('the store finds the same memory in a scope', () => {
  const rows = [
    { id: 'm1', scopeType: 'agent', scopeId: 'org-1:agent:a', mode: 'memory', content: 'Ava lives in Berlin.' },
  ];
  function service() {
    const qb: any = {
      where: jest.fn(() => qb), andWhere: jest.fn(() => qb), orderBy: jest.fn(() => qb), take: jest.fn(() => qb),
      getMany: jest.fn(async () => rows),
    };
    const repo = { createQueryBuilder: jest.fn(() => qb) };
    const svc = Object.create(CanonicalMemoryService.prototype) as CanonicalMemoryService;
    (svc as any).repo = repo;
    return { svc, qb };
  }

  it('returns the live memory that says the same, in that scope and mode only', async () => {
    const { svc, qb } = service();
    const found = await svc.findSameMemory({ scope_type: 'agent', scope_id: 'org-1:agent:a' }, 'ava lives in berlin');
    expect(found?.id).toBe('m1');
    expect(qb.where).toHaveBeenCalledWith('m.scope_type = :st', { st: 'agent' });
    expect(qb.andWhere).toHaveBeenCalledWith('m.scope_id = :sid', { sid: 'org-1:agent:a' });
    expect(qb.andWhere).toHaveBeenCalledWith('m.mode = :mode', { mode: 'memory' });
    expect(qb.andWhere).toHaveBeenCalledWith('m.valid_until IS NULL');
    expect(qb.andWhere).toHaveBeenCalledWith('m.deleted_at IS NULL');
  });

  it('returns null for something new', async () => {
    const { svc } = service();
    expect(await svc.findSameMemory({ scope_type: 'agent', scope_id: 'org-1:agent:a' }, 'Ava has a dog')).toBeNull();
  });

  it('an outside account compares the closest matches the service finds', async () => {
    const svc = Object.create(MemoryAccountsService.prototype) as MemoryAccountsService;
    const searchOn = jest.fn(async () => [
      { item: { id: 'd1', mode: 'document', content: 'Ava lives in Berlin.' }, score: 0.99 },
      { item: { id: 'x1', mode: 'memory', content: 'Ava lives in Berlin' }, score: 0.9 },
    ]);
    (svc as any).router = { searchOn };
    const found = await svc.findSame('org-1', 'mem0', { scope_type: 'agent', scope_id: 'org-1:agent:a' }, 'Ava lives in Berlin.');
    expect(found?.id).toBe('x1');
  });

  it('is what the agent keeper calls before every write', () => {
    const src = readFileSync(join(__dirname, '..', '..', '..', 'agents', 'agent-memory.keeper.ts'), 'utf8');
    const put = src.slice(src.indexOf('private async put('));
    expect(put.indexOf('this.findSame(')).toBeGreaterThan(0);
    expect(put.indexOf('this.findSame(')).toBeLessThan(put.indexOf('memoryAccounts.put('));
  });
});
