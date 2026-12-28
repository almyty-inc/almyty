/**
 * What a web chat can show a visitor besides the conversation, all opt-in
 * on the channel's own configuration (AgentChannel.configuration):
 *
 *  - `recordedRunId`: one finished run of the agent, shown first and
 *    labelled as a recorded test run with its time and input. Never shown
 *    as an answer the visitor just got; a run that failed shows its error.
 *  - `showSetup`: visitors may read how the agent is set up (instructions,
 *    model, tools with their code, memory, the limits they are under).
 *  - `visitorSettings`: numbers each visitor may set for themselves (a
 *    travel time, a buffer). Kept per visitor (end_users.settings) and
 *    handed to every run that visitor starts, so a changed setting holds
 *    after the page is closed and reopened and for the next message.
 *
 * Pure functions: the channel service checks a write with them, the
 * hosted chat reads with them.
 */

export interface VisitorSettingField {
  /** What the agent and the stored value call it: letters and digits, starting with a letter. */
  key: string;
  /** What the visitor reads next to the field. */
  label: string;
  /** Shown after the number ("minutes"). */
  unit: string | null;
  min: number;
  max: number;
  /** The value until the visitor saves their own. */
  default: number;
}

export interface WebChatExtras {
  recordedRunId: string | null;
  showSetup: boolean;
  visitorSettings: VisitorSettingField[];
  /** Where to go next, shown after the first answer: a line and an https link. */
  nextStep: { text: string; url: string } | null;
}

/** The most settings one web chat offers. */
export const MAX_VISITOR_SETTINGS = 5;

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fieldProblems(raw: unknown, index: number): string[] {
  const at = `Visitor setting ${index + 1}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [`${at} must be an object`];
  const f = raw as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof f.key !== 'string' || !KEY_PATTERN.test(f.key)) {
    problems.push(`${at} needs a key of letters and digits that starts with a letter`);
  }
  if (typeof f.label !== 'string' || !f.label.trim() || f.label.length > 120) {
    problems.push(`${at} needs a label of up to 120 characters`);
  }
  if (f.unit !== undefined && f.unit !== null && (typeof f.unit !== 'string' || f.unit.length > 20)) {
    problems.push(`${at}: the unit is a word of up to 20 characters`);
  }
  const nums = ['min', 'max', 'default'] as const;
  for (const n of nums) {
    if (typeof f[n] !== 'number' || !Number.isFinite(f[n] as number)) problems.push(`${at} needs a number for ${n}`);
  }
  if (!problems.length) {
    const { min, max } = f as { min: number; max: number };
    if (min > max) problems.push(`${at}: min is above max`);
    else if ((f.default as number) < min || (f.default as number) > max) problems.push(`${at}: the default is outside min and max`);
  }
  return problems;
}

/** Everything wrong with the web chat extras in a configuration a caller is saving; [] when fine. */
export function webChatExtrasProblems(configuration: Record<string, any> | null | undefined): string[] {
  const c = configuration ?? {};
  const problems: string[] = [];
  if (c.recordedRunId !== undefined && c.recordedRunId !== null && c.recordedRunId !== '') {
    if (typeof c.recordedRunId !== 'string' || !UUID_PATTERN.test(c.recordedRunId)) {
      problems.push('The recorded run must be the id of one of this agent\'s runs');
    }
  }
  if (c.showSetup !== undefined && typeof c.showSetup !== 'boolean') {
    problems.push('Showing the setup is on or off');
  }
  if (c.visitorSettings !== undefined && c.visitorSettings !== null) {
    if (!Array.isArray(c.visitorSettings)) {
      problems.push('Visitor settings are a list');
    } else {
      if (c.visitorSettings.length > MAX_VISITOR_SETTINGS) {
        problems.push(`A web chat offers at most ${MAX_VISITOR_SETTINGS} visitor settings`);
      }
      c.visitorSettings.forEach((f: unknown, i: number) => problems.push(...fieldProblems(f, i)));
      const keys = c.visitorSettings.map((f: any) => f?.key).filter((k: unknown) => typeof k === 'string');
      if (new Set(keys).size !== keys.length) problems.push('Each visitor setting needs its own key');
    }
  }
  problems.push(...nextStepProblems(c.nextStep));
  return problems;
}

/** What is wrong with a next-step link; [] for a good one or none. */
function nextStepProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['The next step is a text and a link'];
  const n = raw as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof n.text !== 'string' || !n.text.trim() || n.text.length > 160) problems.push('The next step needs a text of up to 160 characters');
  if (typeof n.url !== 'string' || !/^https:\/\/[^\s]+$/.test(n.url.trim()) || n.url.length > 2048) {
    problems.push('The next step needs an https link');
  }
  return problems;
}

/** The extras a stored configuration holds. Lenient: anything malformed is left out, never thrown. */
export function webChatExtrasFrom(configuration: Record<string, any> | null | undefined): WebChatExtras {
  const c = configuration ?? {};
  const fields: VisitorSettingField[] = [];
  if (Array.isArray(c.visitorSettings)) {
    for (const [i, raw] of c.visitorSettings.slice(0, MAX_VISITOR_SETTINGS).entries()) {
      if (fieldProblems(raw, i).length) continue;
      if (fields.some((f) => f.key === raw.key)) continue;
      fields.push({
        key: raw.key,
        label: raw.label.trim(),
        unit: typeof raw.unit === 'string' && raw.unit.trim() ? raw.unit.trim() : null,
        min: raw.min,
        max: raw.max,
        default: raw.default,
      });
    }
  }
  return {
    recordedRunId: typeof c.recordedRunId === 'string' && UUID_PATTERN.test(c.recordedRunId) ? c.recordedRunId : null,
    showSetup: c.showSetup === true,
    visitorSettings: fields,
    nextStep: nextStepProblems(c.nextStep).length || !c.nextStep ? null : { text: c.nextStep.text.trim(), url: c.nextStep.url.trim() },
  };
}

/** A visitor's values, with the default for every setting they have not saved. */
export function visitorSettingValues(
  fields: VisitorSettingField[],
  stored: Record<string, unknown> | null | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of fields) {
    const v = stored?.[f.key];
    out[f.key] = typeof v === 'number' && Number.isFinite(v) && v >= f.min && v <= f.max ? v : f.default;
  }
  return out;
}

/**
 * The values a visitor sent, checked against the settings: only known keys,
 * numbers within min and max. Throws an Error whose message says what is
 * wrong, one sentence per problem.
 */
export function checkVisitorSettingValues(
  fields: VisitorSettingField[],
  input: unknown,
): Record<string, number> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Send the settings as an object');
  const problems: string[] = [];
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const field = fields.find((f) => f.key === key);
    if (!field) {
      problems.push(`This chat has no setting called ${key}`);
      continue;
    }
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      problems.push(`${field.label}: enter a number`);
    } else if (value < field.min || value > field.max) {
      problems.push(`${field.label}: enter a number from ${field.min} to ${field.max}`);
    } else {
      out[key] = value;
    }
  }
  if (problems.length) throw new Error(problems.join('. '));
  return out;
}

/** One setting as a run carries it (run.metadata.visitorSettings). */
export interface RunVisitorSetting {
  key: string;
  label: string;
  unit: string | null;
  value: number;
  /** `saved` when the visitor set it, `default` when they have not. */
  source: 'saved' | 'default';
}

/** What a run started by this visitor is told about their settings. */
export function visitorSettingsForRun(
  fields: VisitorSettingField[],
  stored: Record<string, unknown> | null | undefined,
): RunVisitorSetting[] {
  const values = visitorSettingValues(fields, stored);
  return fields.map((f) => ({
    key: f.key,
    label: f.label,
    unit: f.unit,
    value: values[f.key],
    source: typeof stored?.[f.key] === 'number' && stored?.[f.key] === values[f.key] ? 'saved' : 'default',
  }));
}
