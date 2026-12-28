import type { AgentTemplate } from './agent-templates';

/**
 * "Ask me first": an agent that checks whether a person makes a meeting
 * after their flight lands, and asks before it suggests any change.
 *
 * The first example a visitor can try without signing up: synthetic times
 * only, no calendar, mail or other account. The time arithmetic is a
 * JavaScript tool, so the numbers are computed, never guessed by the
 * model; the travel time and buffer are the person's own rule, which a web
 * chat keeps per visitor (gateways/channels/web-chat-extras.ts).
 *
 * The id is stable: the site, sign-up carry-over and docs refer to it.
 */
export const ASK_ME_FIRST_TEMPLATE_ID = 'ask-me-first';

/** The tool's name, which the instructions call it by. */
export const ARRIVAL_CHECK_TOOL_NAME = 'check_arrival_time';

/** Travel time and buffer when the person has not given their own. */
export const DEFAULT_TRAVEL_MINUTES = 30;
export const DEFAULT_BUFFER_MINUTES = 0;

/**
 * The tool's code, run in the JavaScript tool sandbox: the body of an
 * async function with `params` bound. Plain clock arithmetic on one day.
 */
export const ARRIVAL_CHECK_CODE = [
  '// Clock arithmetic only: no calendar, no network.',
  'function toMinutes(name, value) {',
  "  const m = /^(\\d{1,2}):(\\d{2})$/.exec(String(value == null ? '' : value).trim());",
  '  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {',
  "    throw new Error(name + ' must be a time like 09:20, not \"' + value + '\"');",
  '  }',
  '  return Number(m[1]) * 60 + Number(m[2]);',
  '}',
  'function clock(minutes) {',
  '  const d = ((minutes % 1440) + 1440) % 1440;',
  "  return String(Math.floor(d / 60)).padStart(2, '0') + ':' + String(d % 60).padStart(2, '0');",
  '}',
  'function minutesOf(name, value, fallback) {',
  "  if (value === undefined || value === null || value === '') return fallback;",
  '  const n = Number(value);',
  '  if (!Number.isInteger(n) || n < 0 || n > 600) {',
  "    throw new Error(name + ' must be a whole number of minutes from 0 to 600');",
  '  }',
  '  return n;',
  '}',
  '// The sandbox also binds each argument by its own name (landing, meeting, ...),',
  '// so the working values have names of their own.',
  "const landsAt = toMinutes('landing', params.landing);",
  "const startsAt = toMinutes('meeting', params.meeting);",
  `const travel = minutesOf('travelMinutes', params.travelMinutes, ${DEFAULT_TRAVEL_MINUTES});`,
  `const buffer = minutesOf('bufferMinutes', params.bufferMinutes, ${DEFAULT_BUFFER_MINUTES});`,
  'const arrive = landsAt + travel;',
  'const spare = startsAt - buffer - arrive;',
  '// The earliest meeting start that works, on the next quarter hour.',
  'const earliest = Math.ceil((arrive + buffer) / 15) * 15;',
  'return {',
  '  landing: clock(landsAt),',
  '  meeting: clock(startsAt),',
  '  travelMinutes: travel,',
  '  bufferMinutes: buffer,',
  '  arriveAt: clock(arrive),',
  '  latestLandingThatWorks: clock(startsAt - buffer - travel),',
  '  spareMinutes: spare,',
  '  conflict: spare < 0,',
  '  suggestedMeetingTime: spare < 0 ? clock(earliest) : null,',
  '};',
].join('\n');

export const ARRIVAL_CHECK_PARAMETERS = {
  type: 'object',
  properties: {
    landing: { type: 'string', description: 'When the flight lands, as HH:MM (24-hour), e.g. 09:20' },
    meeting: { type: 'string', description: 'When the meeting starts, as HH:MM (24-hour), e.g. 10:00' },
    travelMinutes: { type: 'integer', minimum: 0, maximum: 600, description: 'Minutes from landing to arriving at the meeting' },
    bufferMinutes: { type: 'integer', minimum: 0, maximum: 600, description: 'Minutes the person wants to be there before the meeting starts' },
  },
  required: ['landing', 'meeting'],
};

export const ASK_ME_FIRST_INSTRUCTIONS = [
  'You check whether a person can make a meeting after their flight lands.',
  '',
  'Use only the times in the message. You have no calendar or email access: never look anything up, and never invent a flight or a meeting.',
  '',
  `For every check, call ${ARRIVAL_CHECK_TOOL_NAME} with the landing time, the meeting time, travelMinutes and bufferMinutes. Never do the time arithmetic yourself; report the numbers the tool returns.`,
  '',
  'My rule: travel time from landing to the first meeting is {{travelMinutes}} minutes, with no buffer before it. A travel time or buffer the message gives comes first, then the person\'s settings when they have any, then this rule. Say which values you used and where they came from (this message, their settings, or the rule).',
  '',
  'Start with the verdict in one short line ("You make it, with 10 minutes to spare." or "You will be 20 minutes late."), then when they would arrive.',
  '',
  'When it does not fit, propose moving the meeting to the suggestedMeetingTime the tool returns, and ask whether you should propose that, for example: "Shall I propose 10:30 instead?". Then wait for their OK. You never move, send or book anything yourself.',
  '',
  'If a time is missing or unclear, ask for it instead of guessing.',
].join('\n');

/**
 * The template as GET /agents/templates lists it, one of the website's
 * launch examples: POST /agents/from-template makes the person's draft of
 * it, with its time check tool (code it ships, no access of anyone's).
 */
export function askMeFirstTemplate(): AgentTemplate {
  return {
    id: ASK_ME_FIRST_TEMPLATE_ID,
    name: 'Ask me first',
    description: 'Spots a clash between a flight and a meeting, suggests one fix, and waits for your OK before anything changes.',
    category: 'example',
    mode: 'autonomous',
    launchExample: true,
    personality: 'Friendly, calm and short. Lead with the news, then one clear question. No filler.',
    instructions: ASK_ME_FIRST_INSTRUCTIONS,
    needs: [{ kind: 'model', label: 'A model' }],
    // The rule a visitor can change on the try page before signing up; it
    // comes into their draft (`settings=travelMinutes:60` or a handoff token).
    settings: [{ key: 'travelMinutes', label: 'Travel time from landing to the first meeting, in minutes', unit: 'minutes', default: DEFAULT_TRAVEL_MINUTES, min: 0, max: 600 }],
    // One call that asks the tool, one that writes the answer.
    typicalRun: { modelCalls: 2, inputTokens: 3_000, outputTokens: 300 },
    pipeline: { nodes: [], edges: [] },
    tools: [
      {
        name: ARRIVAL_CHECK_TOOL_NAME,
        description:
          'Work out when the person arrives after landing, given their travel time and buffer, whether they make the meeting, and the earliest meeting time that would work. Times are HH:MM on one day.',
        code: ARRIVAL_CHECK_CODE,
        parameters: ARRIVAL_CHECK_PARAMETERS,
      },
    ],
    greeting: 'Your flight lands 09:20. Meeting at 10:00. Will you make it?',
    suggestedPrompts: [
      'My flight lands at 09:20 and my meeting is at 10:00. Do I make it?',
      'Landing 14:05, meeting at 15:00.',
      'I land at 07:45. First meeting is at 11:30.',
    ],
  };
}