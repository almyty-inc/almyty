import { NodeSandboxService } from '../../tools/node-sandbox/node-sandbox.service';
import { DependencyManagerService } from '../../tools/node-sandbox/dependency-manager.service';
import { getAgentTemplates } from '../agent-templates';
import {
  ARRIVAL_CHECK_CODE,
  ARRIVAL_CHECK_TOOL_NAME,
  ASK_ME_FIRST_INSTRUCTIONS,
  ASK_ME_FIRST_TEMPLATE_ID,
  askMeFirstTemplate,
} from '../ask-me-first.template';

/**
 * The "Ask me first" example: its time check runs in the real JavaScript
 * tool sandbox (worker threads, the same path a JavaScript tool takes), and
 * the numbers it answers are the ones the launch test names: landing 09:20,
 * meeting 10:00, 30 minutes of travel fits, 60 does not, a late enough
 * meeting is no conflict.
 */
let sandbox: NodeSandboxService;

beforeAll(() => {
  const deps = {
    ensureInstalled: jest.fn().mockResolvedValue({ installDir: '/tmp/fake-deps', cached: true, installTimeMs: 0 }),
    listCached: jest.fn().mockReturnValue([]),
    clearCache: jest.fn(),
  } as unknown as DependencyManagerService;
  sandbox = new NodeSandboxService(deps);
});

jest.setTimeout(30_000);

async function check(parameters: Record<string, unknown>) {
  const result = await sandbox.execute({ code: ARRIVAL_CHECK_CODE, parameters, timeoutMs: 10_000, memoryLimitMb: 64 });
  return result;
}

describe('ask-me-first time check (real sandbox)', () => {
  it('09:20 landing, 10:00 meeting, 30 minutes of travel: fits with 10 minutes to spare', async () => {
    const r = await check({ landing: '09:20', meeting: '10:00', travelMinutes: 30, bufferMinutes: 0 });
    // The whole result, so a sandbox refusal shows its error.
    expect({ success: r.success, error: r.error ?? null }).toEqual({ success: true, error: null });
    expect(r.data).toEqual({
      landing: '09:20',
      meeting: '10:00',
      travelMinutes: 30,
      bufferMinutes: 0,
      arriveAt: '09:50',
      latestLandingThatWorks: '09:30',
      spareMinutes: 10,
      conflict: false,
      suggestedMeetingTime: null,
    });
  });

  it('the same flight with 60 minutes of travel: 20 minutes late, latest landing 09:00', async () => {
    const r = await check({ landing: '09:20', meeting: '10:00', travelMinutes: 60, bufferMinutes: 0 });
    expect(r.data).toMatchObject({
      arriveAt: '10:20',
      spareMinutes: -20,
      conflict: true,
      latestLandingThatWorks: '09:00',
      // The proposal the agent asks about: the next quarter hour after arriving.
      suggestedMeetingTime: '10:30',
    });
  });

  it('a second case with a changed rule (45 minutes, 10 minutes buffer): 14:05 landing misses a 15:00 meeting', async () => {
    const r = await check({ landing: '14:05', meeting: '15:00', travelMinutes: 45, bufferMinutes: 10 });
    expect(r.data).toMatchObject({ arriveAt: '14:50', spareMinutes: 0, conflict: false, latestLandingThatWorks: '14:05' });
    const tighter = await check({ landing: '14:06', meeting: '15:00', travelMinutes: 45, bufferMinutes: 10 });
    expect(tighter.data).toMatchObject({ spareMinutes: -1, conflict: true });
  });

  it('counterexample: a late enough meeting is no conflict even at 60 minutes of travel', async () => {
    const r = await check({ landing: '07:45', meeting: '11:30', travelMinutes: 60 });
    expect(r.data).toMatchObject({ arriveAt: '08:45', spareMinutes: 165, conflict: false, bufferMinutes: 0 });
  });

  it('defaults to 30 minutes of travel and no buffer when none are given', async () => {
    const r = await check({ landing: '09:20', meeting: '10:00' });
    expect(r.data).toMatchObject({ travelMinutes: 30, bufferMinutes: 0, spareMinutes: 10 });
  });

  it('refuses a time it cannot read instead of guessing', async () => {
    const r = await check({ landing: 'twenty past nine', meeting: '10:00' });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error)).toMatch(/landing must be a time like 09:20/);
    const bad = await check({ landing: '09:20', meeting: '10:00', travelMinutes: -5 });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error)).toMatch(/travelMinutes must be a whole number/);
  });
});

describe('ask-me-first template', () => {
  it('is listed under its stable id, autonomous, with its tool', () => {
    const listed = getAgentTemplates().find((t) => t.id === ASK_ME_FIRST_TEMPLATE_ID);
    expect(ASK_ME_FIRST_TEMPLATE_ID).toBe('ask-me-first');
    // Listed with its rule filled in at the default; otherwise the template as written.
    expect(listed).toEqual({ ...askMeFirstTemplate(), instructions: askMeFirstTemplate().instructions!.replace('{{travelMinutes}}', '30') });
    expect(listed!.mode).toBe('autonomous');
    expect(listed!.tools!.map((t) => t.name)).toEqual([ARRIVAL_CHECK_TOOL_NAME]);
    expect(listed!.tools![0].parameters.required).toEqual(['landing', 'meeting']);
  });

  it('tells the agent to use the tool for the arithmetic, the visitor settings, and to ask first', () => {
    expect(ASK_ME_FIRST_INSTRUCTIONS).toContain(`call ${ARRIVAL_CHECK_TOOL_NAME}`);
    expect(ASK_ME_FIRST_INSTRUCTIONS).toMatch(/Never do the time arithmetic yourself/);
    expect(ASK_ME_FIRST_INSTRUCTIONS).toMatch(/their settings/);
    expect(ASK_ME_FIRST_INSTRUCTIONS).toMatch(/no calendar or email access/);
    expect(ASK_ME_FIRST_INSTRUCTIONS).toMatch(/propose moving the meeting to the suggestedMeetingTime/);
    expect(ASK_ME_FIRST_INSTRUCTIONS).toMatch(/wait for their OK/);
  });

  it('every template id is unique', () => {
    const ids = getAgentTemplates().map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
