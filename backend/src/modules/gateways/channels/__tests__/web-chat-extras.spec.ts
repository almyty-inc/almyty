import { AgentRunStatus } from '../../../../entities/agent-run.entity';
import { visitorSettingsNote } from '../../../agents/visitor-settings-note';
import { recordedRunView } from '../recorded-run';
import {
  checkVisitorSettingValues,
  visitorSettingValues,
  visitorSettingsForRun,
  webChatExtrasFrom,
  webChatExtrasProblems,
  type VisitorSettingField,
} from '../web-chat-extras';
import { webChatSetupView } from '../web-chat-setup';

const TRAVEL: VisitorSettingField = { key: 'travelMinutes', label: 'Travel time from the airport', unit: 'minutes', min: 0, max: 240, default: 30 };
const BUFFER: VisitorSettingField = { key: 'bufferMinutes', label: 'Buffer before the meeting', unit: 'minutes', min: 0, max: 120, default: 0 };
const RUN_ID = '0b6b8c58-7d8a-4f0e-9a4f-3f2b1d9c1e11';

describe('web chat extras', () => {
  it('accepts a well-formed configuration and reads it back', () => {
    const nextStep = { text: 'What if the flight is delayed while you are asleep?', url: 'https://almyty.com/use-cases/personal-assistant' };
    const configuration = { recordedRunId: RUN_ID, showSetup: true, visitorSettings: [TRAVEL, BUFFER], nextStep };
    expect(webChatExtrasProblems(configuration)).toEqual([]);
    expect(webChatExtrasFrom(configuration)).toEqual({ recordedRunId: RUN_ID, showSetup: true, visitorSettings: [TRAVEL, BUFFER], nextStep });
  });

  it('is off when nothing is configured', () => {
    expect(webChatExtrasFrom(null)).toEqual({ recordedRunId: null, showSetup: false, visitorSettings: [], nextStep: null });
    expect(webChatExtrasProblems({ slug: 'x' })).toEqual([]);
  });

  it('refuses a next step that is not an https link', () => {
    expect(webChatExtrasProblems({ nextStep: { text: 'Go', url: 'javascript:alert(1)' } })).toEqual(['The next step needs an https link']);
    expect(webChatExtrasFrom({ nextStep: { text: 'Go', url: 'http://x' } }).nextStep).toBeNull();
  });

  it('says what is wrong with a bad configuration', () => {
    const problems = webChatExtrasProblems({
      recordedRunId: 'not-a-run',
      showSetup: 'yes',
      visitorSettings: [
        { key: '1bad', label: '', min: 0, max: 1, default: 0 },
        { key: 'flip', label: 'Flip', min: 5, max: 1, default: 3 },
        { ...TRAVEL, default: 999 },
        TRAVEL,
      ],
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/recorded run/),
        expect.stringMatching(/on or off/),
        expect.stringMatching(/key of letters/),
        expect.stringMatching(/label/),
        expect.stringMatching(/min is above max/),
        expect.stringMatching(/default is outside/),
        expect.stringMatching(/its own key/),
      ]),
    );
  });

  it('reading leaves out what is malformed instead of throwing', () => {
    const read = webChatExtrasFrom({ recordedRunId: 'x', visitorSettings: [{ key: 'ok' }, TRAVEL, TRAVEL], showSetup: 'yes' });
    expect(read).toEqual({ recordedRunId: null, showSetup: false, visitorSettings: [TRAVEL], nextStep: null });
  });

  it("fills a visitor's values with the defaults and drops values out of range", () => {
    expect(visitorSettingValues([TRAVEL, BUFFER], null)).toEqual({ travelMinutes: 30, bufferMinutes: 0 });
    expect(visitorSettingValues([TRAVEL, BUFFER], { travelMinutes: 60, bufferMinutes: 999, other: 1 })).toEqual({ travelMinutes: 60, bufferMinutes: 0 });
  });

  it('checks values a visitor sends: known keys, numbers, within range', () => {
    expect(checkVisitorSettingValues([TRAVEL, BUFFER], { travelMinutes: 60 })).toEqual({ travelMinutes: 60 });
    expect(checkVisitorSettingValues([TRAVEL], { travelMinutes: '45' })).toEqual({ travelMinutes: 45 });
    expect(() => checkVisitorSettingValues([TRAVEL], { travelMinutes: 500 })).toThrow('from 0 to 240');
    expect(() => checkVisitorSettingValues([TRAVEL], { travelMinutes: 'soon' })).toThrow('enter a number');
    expect(() => checkVisitorSettingValues([TRAVEL], { admin: 1 })).toThrow('no setting called admin');
    expect(() => checkVisitorSettingValues([TRAVEL], [1])).toThrow('as an object');
  });

  it("marks which values a run gets were saved by the visitor and which are defaults", () => {
    expect(visitorSettingsForRun([TRAVEL, BUFFER], { travelMinutes: 60 })).toEqual([
      { key: 'travelMinutes', label: TRAVEL.label, unit: 'minutes', value: 60, source: 'saved' },
      { key: 'bufferMinutes', label: BUFFER.label, unit: 'minutes', value: 0, source: 'default' },
    ]);
  });
});

describe('visitor settings in the prompt', () => {
  it('names each setting with its key, value and whether the visitor saved it', () => {
    const note = visitorSettingsNote({ metadata: { visitorSettings: visitorSettingsForRun([TRAVEL, BUFFER], { travelMinutes: 60 }) } } as any);
    expect(note).toContain('[VISITOR SETTINGS]');
    expect(note).toContain('- Travel time from the airport: 60 minutes (travelMinutes = 60; saved by this person)');
    expect(note).toContain('- Buffer before the meeting: 0 minutes (bufferMinutes = 0; default, not changed by this person)');
  });

  it('is empty for a run without settings and skips a malformed entry', () => {
    expect(visitorSettingsNote({ metadata: {} } as any)).toBe('');
    expect(visitorSettingsNote({ metadata: null } as any)).toBe('');
    expect(visitorSettingsNote({ metadata: { visitorSettings: [{ key: 'x', value: 'ten' }] } } as any)).toBe('');
  });
});

describe('recorded run view', () => {
  const base = {
    id: RUN_ID,
    input: { message: 'My flight lands at 09:20 and my meeting is at 10:00. Do I make it?' },
    createdAt: new Date('2026-12-28T13:02:00Z'),
    steps: [
      { type: 'memory_recall', timestamp: '2026-12-28T13:02:01Z' },
      {
        type: 'tool_call',
        input: { tool: 'check_arrival_time', parameters: { landing: '09:20', meeting: '10:00', travelMinutes: 30 } },
        output: { arriveAt: '09:50', spareMinutes: 10, conflict: false },
        timestamp: '2026-12-28T13:02:03Z',
      },
      { type: 'tool_call', input: { tool: 'store_memory', parameters: {} }, output: 'ok', timestamp: '2026-12-28T13:02:04Z' },
      { type: 'final_answer', timestamp: '2026-12-28T13:02:06Z' },
    ],
  };

  it('shows a completed run with its input, time, tool calls and answer', () => {
    const view = recordedRunView({ ...base, status: AgentRunStatus.COMPLETED, output: { text: 'Yes, you arrive at 09:50.' } } as any);
    expect(view).toEqual({
      status: 'completed',
      input: base.input.message,
      answer: 'Yes, you arrive at 09:50.',
      error: null,
      ranAt: '2026-12-28T13:02:00.000Z',
      finishedAt: '2026-12-28T13:02:06Z',
      toolCalls: [
        {
          tool: 'check_arrival_time',
          arguments: { landing: '09:20', meeting: '10:00', travelMinutes: 30 },
          result: { arriveAt: '09:50', spareMinutes: 10, conflict: false },
          error: null,
        },
      ],
    });
  });

  it('shows a failed run with its error, never as an answer', () => {
    const view = recordedRunView({ ...base, status: AgentRunStatus.FAILED, output: null, error: 'Model refused the key' } as any);
    expect(view).toMatchObject({ status: 'failed', answer: null, error: 'Model refused the key' });
  });

  it('shows nothing for a run that has not finished', () => {
    expect(recordedRunView({ ...base, status: AgentRunStatus.RUNNING } as any)).toBeNull();
    expect(recordedRunView(null)).toBeNull();
  });
});

describe('setup view', () => {
  it('shows instructions, model, tools with JavaScript code and limits, and nothing secret', () => {
    const view = webChatSetupView({
      agent: {
        name: 'Ask me first',
        description: 'Checks a meeting after a flight',
        mode: 'autonomous',
        instructions: 'Use the tool.',
        personality: null as any,
        modelConfig: { providerId: 'prov-secret-id', model: 'claude-haiku-5-5' },
        memoryConfig: null as any,
      },
      tools: [
        { name: 'check_arrival_time', description: 'Time math', executionMethod: 'custom' as any, code: 'return 1', httpConfig: null, parameters: { type: 'object' } },
        { name: 'get_weather', description: null as any, executionMethod: 'http' as any, code: null, httpConfig: { method: 'GET', path: 'https://x?key=SECRET' } as any, parameters: null as any },
      ],
      provider: { name: 'almyty starter' },
      limits: { perUserRateLimit: 20, perIpRateLimit: 60, costCapCents: 5 },
      visitorSettings: [TRAVEL],
    });
    expect(view.model).toEqual({ connection: 'almyty starter', model: 'claude-haiku-5-5' });
    expect(view.tools[0]).toMatchObject({ kind: 'JavaScript', code: 'return 1' });
    expect(view.tools[1]).toMatchObject({ kind: 'HTTP request', code: null });
    expect(view.limits).toEqual({ messagesPerHourPerVisitor: 20, messagesPerHourPerAddress: 60, costCapPerRunCents: 5 });
    expect(view.memory.enabled).toBe(false);
    const text = JSON.stringify(view);
    expect(text).not.toContain('prov-secret-id');
    expect(text).not.toContain('SECRET');
  });
});
