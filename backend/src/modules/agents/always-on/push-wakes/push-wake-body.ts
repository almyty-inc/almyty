/**
 * What a push carried, handed to the woken run (docs/always-on.md, "Push
 * wakes"): the verified body as JSON where it parses, and the headers that
 * say what happened (`x-github-event`), never one that proves who sent it.
 * The agent reads it as data from outside, inside a delimited block
 * (always-on.service.ts, wakeLine), and the wake line can quote it
 * (`{{body.pull_request.number}}`, `{{headers.x-github-event}}`).
 */

/** Bytes of a push body kept between the push and the debounced wake. */
export const MAX_STORED_PUSH_BYTES = 256 * 1024;
/** Pushes of one window kept for the wake (newest last). */
export const MAX_STORED_PUSHES = 3;
/** Bytes of push data one wake carries (inside the wake's own 16 KB bound). */
export const PUSH_DATA_BUDGET = 12 * 1024;

/** Headers that prove who sent a push or carry a key: never kept. */
const SECRET_HEADER = /signature|token|secret|auth|cookie|api-?key|access-key|jwt|hmac|password/i;
/** Headers that say what happened, shown to the agent. */
const EVENT_HEADER = /-(event|event-key|event-type|event-name|delivery|topic|action)$/i;

export interface StoredPush {
  /** Header names lower-cased, secrets left out. */
  headers: Record<string, string>;
  /** The body as it arrived, cut at MAX_STORED_PUSH_BYTES. */
  raw: string;
}

/** The headers a template may read: every one but those carrying a secret. */
export function templateHeaders(headers: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (typeof v !== 'string' || SECRET_HEADER.test(k)) continue;
    out[k.toLowerCase()] = v.slice(0, 500);
  }
  return out;
}

/** The headers the agent is shown: the ones naming the event. */
export function eventHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => EVENT_HEADER.test(k)));
}

/**
 * The body as a value: JSON where it parses (a form post's `payload=`
 * field too, as GitHub sends with that content type), else the text;
 * undefined when there is nothing.
 */
export function parsePushBody(raw: string, headers: Record<string, string> = {}): unknown {
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // not JSON
  }
  if (/application\/x-www-form-urlencoded/i.test(headers['content-type'] ?? '')) {
    try {
      const payload = new URLSearchParams(text).get('payload');
      if (payload) return JSON.parse(payload);
    } catch {
      // not a JSON payload field
    }
  }
  return text;
}

/** Whether a body says anything (`{}`, `[]` and blank do not). */
export function saysSomething(body: unknown): boolean {
  if (body === undefined || body === null || body === '') return false;
  if (Array.isArray(body)) return body.length > 0;
  if (typeof body === 'object') return Object.keys(body as object).length > 0;
  return true;
}

interface Limits {
  depth: number;
  items: number;
  chars: number;
  /** Drop API link templates and `*_url` fields other than html_url and url. */
  dropLinks: boolean;
}

const LADDER: Limits[] = [
  { depth: 8, items: 50, chars: 4000, dropLinks: false },
  { depth: 8, items: 20, chars: 2000, dropLinks: true },
  { depth: 6, items: 10, chars: 1000, dropLinks: true },
  { depth: 5, items: 5, chars: 500, dropLinks: true },
  { depth: 4, items: 3, chars: 240, dropLinks: true },
  { depth: 3, items: 2, chars: 120, dropLinks: true },
];

const LINK_KEY = /_url$/;

function shrink(value: unknown, limits: Limits, depth: number): unknown {
  if (typeof value === 'string') return value.length > limits.chars ? `${value.slice(0, limits.chars)}… (${value.length - limits.chars} more characters)` : value;
  if (value === null || typeof value !== 'object') return value;
  if (depth >= limits.depth) return Array.isArray(value) ? `[${value.length} items]` : '{…}';
  if (Array.isArray(value)) {
    const kept = value.slice(0, limits.items).map((v) => shrink(v, limits, depth + 1));
    if (value.length > limits.items) kept.push(`… ${value.length - limits.items} more`);
    return kept;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (limits.dropLinks && LINK_KEY.test(k) && k !== 'html_url') continue;
    if (limits.dropLinks && typeof v === 'string' && /\{[/?]/.test(v)) continue;
    out[k] = shrink(v, limits, depth + 1);
  }
  return out;
}

/**
 * A value made to fit `budget` bytes of JSON: long arrays and strings cut,
 * link fields and deep levels dropped step by step, so the top-level
 * fields (an action, a number, a title) survive. Last resort, the first
 * `budget` bytes as text.
 */
export function compactJson(value: unknown, budget: number): { value: unknown; truncated: boolean } {
  const whole = JSON.stringify(value) ?? '';
  if (Buffer.byteLength(whole) <= budget) return { value, truncated: false };
  for (const limits of LADDER) {
    const shrunk = shrink(value, limits, 0);
    if (Buffer.byteLength(JSON.stringify(shrunk) ?? '') <= budget) return { value: shrunk, truncated: true };
  }
  return { value: whole.slice(0, Math.max(0, budget - 32)), truncated: true };
}

/** One push as the wake carries it. */
export interface ReceivedPush {
  headers?: Record<string, string>;
  body?: unknown;
  /** Parts were cut to fit. */
  truncated?: true;
}

/**
 * The pushes of a window as the wake carries them, newest last, sharing
 * `budget`: one push gets all of it. Pushes with no body and no event
 * header are left out.
 */
export function receivedPushes(stored: StoredPush[], budget = PUSH_DATA_BUDGET): ReceivedPush[] {
  const kept = stored
    .map((p) => ({ headers: eventHeaders(p.headers ?? {}), body: parsePushBody(p.raw, p.headers ?? {}) }))
    .filter((p) => saysSomething(p.body) || Object.keys(p.headers).length);
  if (!kept.length) return [];
  const each = Math.floor(budget / kept.length);
  return kept.map((p) => {
    const headers = Object.keys(p.headers).length ? p.headers : undefined;
    const room = each - Buffer.byteLength(JSON.stringify(headers ?? {}));
    const body = saysSomething(p.body) ? compactJson(p.body, Math.max(256, room)) : null;
    return {
      ...(headers ? { headers } : {}),
      ...(body ? { body: body.value } : {}),
      ...(body?.truncated ? { truncated: true as const } : {}),
    };
  });
}
