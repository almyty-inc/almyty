/**
 * An agent asked for "today's meetings" or to "follow up after three days
 * without a reply" has to know what day it is. The model does not: its
 * system prompt has to say so, on every call, as of that call, on the clock
 * of whoever the run is for.
 *
 * Found on staging: a Berlin user at 00:33 local on Thursday 17 December
 * asked to plan the week and was told "Wednesday 16 December": the date was
 * stated in UTC, since neither the organization nor its owner had set a
 * time zone. The browser's zone now rides with the request (X-Time-Zone).
 */
import { AgentRuntimeBuilders, describeNow } from '../agent-runtime-builders';
import { currentTimeBlock, localTime, withCurrentTime } from '../../../common/utils/current-time';
import { LlmChatHelper } from '../../llm-providers/llm-chat.helper';
import { OrganizationTimeZoneService } from '../../llm-providers/organization-time-zone.service';
import { runWithRequestContext, getRequestContext } from '../../../common/request-context';
import { inboundTimeZone, requestContextMiddleware } from '../../../common/middleware/request-context.middleware';
import { runClock, withAskedTimeZone } from '../run-clock';
import { readFileSync } from 'fs';
import { join } from 'path';

/** 00:33 on Thursday 17 December 2026 in Berlin; still Wednesday in UTC. */
const BERLIN_JUST_AFTER_MIDNIGHT = new Date('2026-12-16T23:33:00Z');

describe('a run is told the current date and time', () => {
  const builders = new AgentRuntimeBuilders({ find: jest.fn(async () => []) } as any, { listActiveRules: jest.fn(async () => []) } as any);
  const agent: any = { id: 'a1', instructions: 'Write the morning brief.', agentConfig: {}, memoryConfig: {} };
  const run: any = { id: 'r1', organizationId: 'org-1' };

  afterEach(() => jest.useRealTimers());

  it('describes the moment with its weekday, in UTC', () => {
    expect(describeNow(new Date('2026-10-08T07:05:00Z'))).toBe('Today is Thursday, 8 October 2026, 07:05 (UTC).');
  });

  it('describes the moment on the clock of a time zone, and names the zone', () => {
    expect(describeNow(BERLIN_JUST_AFTER_MIDNIGHT, 'Europe/Berlin')).toBe('Today is Thursday, 17 December 2026, 00:33 (Europe/Berlin).');
    // The same instant in UTC is the day the staging run was told.
    expect(describeNow(BERLIN_JUST_AFTER_MIDNIGHT)).toBe('Today is Wednesday, 16 December 2026, 23:33 (UTC).');
    // 23:30 UTC on Thursday is already Friday morning in Tokyo.
    expect(describeNow(new Date('2026-10-08T23:30:00Z'), 'Asia/Tokyo')).toBe('Today is Friday, 9 October 2026, 08:30 (Asia/Tokyo).');
    expect(localTime(new Date('2026-01-15T12:00:00Z'), 'Europe/Berlin').iso).toBe('2026-01-15T13:00:00+01:00');
    expect(localTime(new Date('2026-07-15T12:00:00Z'), 'America/New_York').iso).toBe('2026-07-15T08:00:00-04:00');
  });

  it('says a date up to today is not in the future, with the local timestamp', () => {
    expect(currentTimeBlock(BERLIN_JUST_AFTER_MIDNIGHT, 'Europe/Berlin')).toBe(
      '[CURRENT TIME]\nToday is Thursday, 17 December 2026, 00:33 (Europe/Berlin). As a timestamp: 2026-12-17T00:33:00+01:00. ' +
        'A date on or before 2026-12-17 is not in the future.',
    );
  });

  it('an unknown time zone reads as UTC', () => {
    expect(describeNow(new Date('2026-10-08T07:05:00Z'), 'Mars/Olympus')).toBe('Today is Thursday, 8 October 2026, 07:05 (UTC).');
  });

  it('goes into the system prompt after the instructions, once', async () => {
    const messages = await builders.buildMessages(agent, run, [], '');
    const dated = withCurrentTime(messages, new Date('2026-10-12T06:30:00Z'), 'Europe/Berlin');

    expect(dated[0].role).toBe('system');
    expect(dated[0].content).toContain('[CURRENT TIME]\nToday is Monday, 12 October 2026, 08:30 (Europe/Berlin).');
    expect(dated[0].content.indexOf('[INSTRUCTIONS]')).toBeLessThan(dated[0].content.indexOf('[CURRENT TIME]'));
    // Applied again (chatStream falls through to chat), it is not added twice.
    const again = withCurrentTime(dated, new Date('2026-10-12T06:31:00Z'), 'Europe/Berlin');
    expect(again[0].content.split('[CURRENT TIME]').length).toBe(2);
  });

  it('a prompt with no system message gets one of its own', () => {
    const dated = withCurrentTime([{ role: 'user', content: 'Which day is it?' }], new Date('2026-10-12T06:30:00Z'));
    expect(dated).toHaveLength(2);
    expect(dated[0]).toEqual({ role: 'system', content: expect.stringContaining('Today is Monday, 12 October 2026, 06:30 (UTC).') });
    expect(dated[1]).toEqual({ role: 'user', content: 'Which day is it?' });
  });

  describe('the model call (LlmChatHelper) adds it to a request that asks', () => {
    const helper = (zone?: string): any => {
      const h: any = Object.create(LlmChatHelper.prototype);
      h.timeZones = zone ? { zoneFor: jest.fn(async (_org: string, clock: any) => clock?.timeZone ?? zone) } : undefined;
      return h;
    };
    const request = { messages: [{ role: 'system', content: 'You are a verifier.' }, { role: 'user', content: 'Check this.' }] };

    it('in the zone the time zone service resolves for the call', async () => {
      jest.useFakeTimers({ now: new Date('2026-10-12T23:30:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
      const h = helper('Asia/Tokyo');
      const dated = await h.datedRequest({ ...request, currentTime: true }, 'org-1');
      expect(h.timeZones.zoneFor).toHaveBeenCalledWith('org-1', { timeZone: null, userId: null });
      expect(dated.messages[0].content).toMatch(/^You are a verifier\.\n\n\[CURRENT TIME\]\nToday is Tuesday, 13 October 2026, 08:30 \(Asia\/Tokyo\)\./);
      expect(dated.messages[1]).toEqual(request.messages[1]);
    });

    it("on the clock the scope carries: the run's zone and the person it is for", async () => {
      jest.useFakeTimers({ now: BERLIN_JUST_AFTER_MIDNIGHT, doNotFake: ['nextTick', 'setImmediate'] });
      const h = helper('UTC');
      const dated = await runWithRequestContext({ clock: { timeZone: 'Europe/Berlin', userId: 'u-1' } }, () =>
        h.datedRequest({ ...request, currentTime: true }, 'org-1'),
      );
      expect(h.timeZones.zoneFor).toHaveBeenCalledWith('org-1', { timeZone: 'Europe/Berlin', userId: 'u-1' });
      expect(dated.messages[0].content).toContain('Today is Thursday, 17 December 2026, 00:33 (Europe/Berlin).');
    });

    it('for the signed-in user of a request with no run clock', async () => {
      const h = helper('UTC');
      await runWithRequestContext({ userId: 'u-2' }, () => h.datedRequest({ ...request, currentTime: true }, 'org-1'));
      expect(h.timeZones.zoneFor).toHaveBeenCalledWith('org-1', { timeZone: null, userId: 'u-2' });
    });

    it('in UTC when the time zone service is not wired, unless the scope names a zone', async () => {
      const dated = await helper().datedRequest({ ...request, currentTime: true }, 'org-1');
      expect(dated.messages[0].content).toContain('(UTC).');
      const named = await runWithRequestContext({ clock: { timeZone: 'Asia/Tokyo' } }, () =>
        helper().datedRequest({ ...request, currentTime: true }, 'org-1'),
      );
      expect(named.messages[0].content).toContain('(Asia/Tokyo).');
    });

    it('as of the moment a request names, so two calls of one step say the same', async () => {
      const h = helper('Europe/Berlin');
      const at = new Date('2026-10-12T06:30:00.123Z');
      const draft = await h.datedRequest({ ...request, currentTime: at }, 'org-1');
      await new Promise((r) => setTimeout(r, 5));
      const answer = await h.datedRequest({ ...request, currentTime: at }, 'org-1');
      expect(answer.messages[0].content).toBe(draft.messages[0].content);
      expect(draft.messages[0].content).toContain('As a timestamp: 2026-10-12T08:30:00+02:00.');
      // A moment that went through JSON (a stored step) still reads.
      const stored = await h.datedRequest({ ...request, currentTime: at.toISOString() as any }, 'org-1');
      expect(stored.messages[0].content).toBe(draft.messages[0].content);
    });

    it('and leaves a request that does not ask alone', async () => {
      const plain = { ...request };
      expect(await helper('Asia/Tokyo').datedRequest(plain, 'org-1')).toBe(plain);
    });
  });
});

describe('whose clock: the zone asked in, else the person, else the organization, else UTC', () => {
  const build = (opts: { orgZone?: string | null; ownerZone?: string | null; userZone?: string | null }) => {
    const organizations = { findOne: jest.fn(async () => ({ id: 'org-1', settings: opts.orgZone ? { timezone: opts.orgZone } : {} })) };
    const qb: any = {
      innerJoin: jest.fn(() => qb),
      where: jest.fn(() => qb),
      orderBy: jest.fn(() => qb),
      select: jest.fn(() => qb),
      getOne: jest.fn(async () => (opts.ownerZone ? { id: 'owner', timezone: opts.ownerZone } : null)),
    };
    const users = {
      createQueryBuilder: jest.fn(() => qb),
      findOne: jest.fn(async () => ({ id: 'u-1', timezone: opts.userZone ?? null })),
    };
    return { service: new OrganizationTimeZoneService(organizations as any, users as any), users };
  };

  it('the zone the run was asked in comes first', async () => {
    const { service, users } = build({ orgZone: 'Asia/Tokyo', userZone: 'America/New_York' });
    expect(await service.zoneFor('org-1', { timeZone: 'Europe/Berlin', userId: 'u-1' })).toBe('Europe/Berlin');
    expect(users.findOne).not.toHaveBeenCalled();
  });

  it("then the profile zone of the person the run is for, before the organization's", async () => {
    const { service } = build({ orgZone: 'Asia/Tokyo', userZone: 'America/New_York' });
    expect(await service.zoneFor('org-1', { timeZone: 'Not/AZone', userId: 'u-1' })).toBe('America/New_York');
  });

  it("then the organization's (its own, else its owner's)", async () => {
    expect(await build({ orgZone: 'Asia/Tokyo' }).service.zoneFor('org-1', { userId: 'u-1' })).toBe('Asia/Tokyo');
    expect(await build({ ownerZone: 'Europe/Paris' }).service.zoneFor('org-1', { userId: 'u-1' })).toBe('Europe/Paris');
  });

  it('then UTC', async () => {
    expect(await build({}).service.zoneFor('org-1', { userId: 'u-1' })).toBe('UTC');
    expect(await build({}).service.zoneFor('org-1')).toBe('UTC');
  });

  it("remembers a person's zone for a while", async () => {
    const { service, users } = build({ userZone: 'Europe/Berlin' });
    await service.zoneFor('org-1', { userId: 'u-1' });
    await service.zoneFor('org-1', { userId: 'u-1' });
    expect(users.findOne).toHaveBeenCalledTimes(1);
  });
});

describe('the browser says its time zone, and a run keeps it', () => {
  it('takes a real IANA zone from the X-Time-Zone header and ignores anything else', () => {
    expect(inboundTimeZone('Europe/Berlin')).toBe('Europe/Berlin');
    expect(inboundTimeZone(['America/New_York'])).toBe('America/New_York');
    expect(inboundTimeZone('Mars/Olympus')).toBeUndefined();
    expect(inboundTimeZone('Europe/Berlin\nX-Injected: 1')).toBeUndefined();
    expect(inboundTimeZone(`${'A'.repeat(80)}`)).toBeUndefined();
    expect(inboundTimeZone(undefined)).toBeUndefined();
  });

  it('the request scope carries it', () => {
    const seen: any[] = [];
    const res: any = { setHeader: jest.fn() };
    requestContextMiddleware({ headers: { 'x-time-zone': 'Europe/Berlin' } } as any, res, () => seen.push(getRequestContext()?.clock));
    requestContextMiddleware({ headers: { 'x-time-zone': 'nonsense' } } as any, res, () => seen.push(getRequestContext()?.clock));
    expect(seen).toEqual([{ timeZone: 'Europe/Berlin' }, undefined]);
  });

  it('a run started in that scope stores it, and names its own first', () => {
    runWithRequestContext({ clock: { timeZone: 'Europe/Berlin' } }, () => {
      expect(withAskedTimeZone({ triggerType: 'manual' })).toEqual({ triggerType: 'manual', timeZone: 'Europe/Berlin' });
      expect(withAskedTimeZone(undefined)).toEqual({ timeZone: 'Europe/Berlin' });
      // A schedule's zone (the run's own) wins over the scope's.
      expect(withAskedTimeZone({ timeZone: 'Asia/Tokyo' })).toEqual({ timeZone: 'Asia/Tokyo' });
      // A zone that is not one is not stored.
      expect(withAskedTimeZone({ timeZone: 'Not/AZone' })).toEqual({ timeZone: 'Europe/Berlin' });
    });
    expect(withAskedTimeZone({ timeZone: 'Not/AZone', a: 1 })).toEqual({ a: 1 });
    expect(withAskedTimeZone(null)).toEqual({});
  });

  it("each step's clock is the run's zone and the person it is for", () => {
    expect(runClock({ metadata: { timeZone: 'Europe/Berlin' }, userId: 'u-1' })).toEqual({ timeZone: 'Europe/Berlin', userId: 'u-1' });
    expect(runClock({ metadata: {}, userId: null })).toEqual({ timeZone: null, userId: null });
  });
});
describe('the clock is wired where runs start and step (source guard)', () => {
  const read = (p: string) => readFileSync(join(__dirname, '..', '..', '..', '..', p), 'utf8');

  it('every autonomous step and every workflow run puts the run clock in its scope', () => {
    expect(read('src/modules/agents/agent-step-processor.ts')).toContain('updateRequestContext({ clock: runClock(run) });');
    expect(read('src/modules/agents/agent-execution.engine.ts')).toMatch(/clock: runClock\(\{ metadata: execution\.metadata/);
  });

  it('runs store the zone they were asked in, and a schedule gives its own', () => {
    expect(read('src/modules/agents/agent-runtime.service.ts')).toContain('withAskedTimeZone(options?.metadata)');
    expect(read('src/modules/agents/agent-execution.engine.ts')).toContain('metadata: withAskedTimeZone(options.metadata)');
    expect(read('src/modules/agents/agent-scheduler.service.ts').match(/\{ timeZone: schedule\.timezone \}/g)).toHaveLength(2);
  });

  it('the browser may send the header across origins', () => {
    expect(read('src/main.ts')).toMatch(/allowedHeaders: \[[^\]]*'X-Time-Zone'/);
  });
});
