/**
 * Talking to a channel's agent as a visitor, the way the web chat does.
 *
 * A terminal app has no almyty account behind it. It uses the same public
 * chat API the hosted web chat page uses (`/public/chat/<slug>/...`, backend
 * gateways/channels/hosted-chat.controller.ts): the server makes an anonymous
 * visitor on the first request and hands back a session cookie, which this
 * keeps in a file instead of a browser's cookie jar. Every rule the channel
 * sets applies as it does on the web: who may use it (an email code here,
 * when the channel asks for one), per-visitor and per-address rate limits,
 * the per-run cost cap and the channel's spend caps, and each run is stamped
 * with the channel and the visitor.
 */

import { promises as fs, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AppConfig } from './app-config.js';

/** The hosted chat's session cookie (HostedChatService.SESSION_COOKIE). */
export const SESSION_COOKIE = 'almyty_chat_session';

/** Where a visitor session is kept between launches. */
export interface SessionStore {
  load(): string | null;
  save(session: string | null): void;
}

/**
 * The per-app session file: `<config dir>/almyty/apps/<channel id>.json`,
 * readable by its owner only. One file per channel, so two apps on one
 * machine are two visitors, as two web chats in one browser are.
 */
export function sessionPath(
  channelId: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const safe = channelId.replace(/[^A-Za-z0-9-]/g, '');
  const base =
    platform === 'win32'
      ? env.APPDATA || join(home, 'AppData', 'Roaming')
      : env.XDG_CONFIG_HOME || join(home, '.config');
  return join(base, 'almyty', 'apps', `${safe}.json`);
}

export function fileSessionStore(path: string): SessionStore {
  return {
    load() {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { session?: unknown };
        return typeof parsed.session === 'string' && parsed.session ? parsed.session : null;
      } catch {
        return null;
      }
    },
    save(session) {
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, JSON.stringify({ session }), { mode: 0o600 });
      } catch {
        // A read-only home still chats; it just starts a new visitor next time.
      }
    },
  };
}

export function memorySessionStore(initial: string | null = null): SessionStore {
  let value = initial;
  return { load: () => value, save: (session) => { value = session; } };
}

/** A refusal from the chat API, with its stable code when it has one. */
export class VisitorError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
    readonly authMode?: string,
  ) {
    super(message);
    this.name = 'VisitorError';
  }
}

/** The session value a response's Set-Cookie headers carry, if any. */
export function sessionFromSetCookie(headers: string[]): string | null {
  for (const header of headers) {
    const first = header.split(';', 1)[0] ?? '';
    const eq = first.indexOf('=');
    if (eq === -1) continue;
    if (first.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const value = first.slice(eq + 1).trim();
    return value ? decodeURIComponent(value) : null;
  }
  return null;
}

function setCookieHeaders(headers: Headers): string[] {
  const all = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.();
  if (all && all.length) return all;
  const one = headers.get('set-cookie');
  return one ? [one] : [];
}

/** One server-sent event. */
export interface SseFrame {
  event: string;
  data: string;
  id?: string;
}

/**
 * Split a server-sent event stream into frames as it arrives.
 *
 * Fed chunks of text, returns the frames each completes and keeps the rest.
 * Comments (`: keep-alive`) are dropped.
 */
export function sseParser(): (chunk: string) => SseFrame[] {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.replace(/\r\n/g, '\n');
    const frames: SseFrame[] = [];
    let at = buffer.indexOf('\n\n');
    while (at !== -1) {
      const raw = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      let event = 'message';
      let id: string | undefined;
      const data: string[] = [];
      for (const line of raw.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
        else if (field === 'id') id = value;
      }
      if (data.length || event !== 'message') frames.push({ event, data: data.join('\n'), ...(id ? { id } : {}) });
      at = buffer.indexOf('\n\n');
    }
    return frames;
  };
}

export interface VisitorBranding {
  appName?: string;
  primaryColor?: string;
  greeting?: string;
  aiDisclosure?: string | null;
  authMode?: string;
}

export interface VisitorMe {
  authMode: string;
  available: boolean;
  authenticated: boolean;
  email: string | null;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The public chat API of one app's channel, as one visitor. */
export class VisitorClient {
  private readonly base: string;

  constructor(
    private readonly config: Pick<AppConfig, 'apiUrl' | 'chatSlug' | 'version'>,
    private readonly store: SessionStore,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
  ) {
    this.base = `${config.apiUrl}/public/chat/${encodeURIComponent(config.chatSlug)}`;
  }

  private headers(json: boolean): Record<string, string> {
    const session = this.store.load();
    return {
      accept: json ? 'application/json' : 'text/event-stream',
      'user-agent': `almyty-terminal-app/${this.config.version || '0'}`,
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...(session ? { cookie: `${SESSION_COOKIE}=${encodeURIComponent(session)}` } : {}),
    };
  }

  /** Keep the session the server issued or rotated (a sign-in rotates it). */
  private remember(res: Response): void {
    const issued = sessionFromSetCookie(setCookieHeaders(res.headers));
    if (issued) this.store.save(issued);
  }

  private async refusal(res: Response): Promise<VisitorError> {
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      /* not JSON */
    }
    // The API answers errors as { success: false, message, error: { code, message, ... } }.
    const error = body && typeof body.error === 'object' && body.error ? body.error : {};
    const message =
      (typeof body?.message === 'string' && body.message) ||
      (typeof error.message === 'string' && error.message) ||
      (res.status === 404 ? 'This app is not available right now.' : `The chat answered ${res.status}.`);
    const retry = Number(res.headers.get('retry-after'));
    return new VisitorError(
      message,
      res.status,
      typeof error.code === 'string' ? error.code : undefined,
      Number.isFinite(retry) && retry > 0 ? retry : undefined,
      typeof error.authMode === 'string' ? error.authMode : undefined,
    );
  }

  private async json<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method: init.method ?? 'GET',
      headers: this.headers(true),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    this.remember(res);
    if (!res.ok) throw await this.refusal(res);
    const body = (await res.json()) as { data?: T };
    return (body?.data ?? body) as T;
  }

  /** The channel's live look and greeting. */
  branding(): Promise<VisitorBranding> {
    return this.json<VisitorBranding>('');
  }

  /** Who this visitor is, and whether the channel admits them. */
  me(): Promise<VisitorMe> {
    return this.json<VisitorMe>('/me');
  }

  startEmail(email: string): Promise<{ sent: boolean }> {
    return this.json('/auth/email/start', { method: 'POST', body: { email } });
  }

  verifyEmail(email: string, code: string): Promise<{ authenticated: boolean; email: string }> {
    return this.json('/auth/email/verify', { method: 'POST', body: { email, code } });
  }

  send(message: string, conversationId?: string | null): Promise<{ runId: string; conversationId: string }> {
    return this.json('/messages', {
      method: 'POST',
      body: { message, ...(conversationId ? { conversationId } : {}) },
    });
  }

  messages(conversationId: string): Promise<{ messages: Array<{ role: string; content: string }> }> {
    return this.json(`/conversations/${encodeURIComponent(conversationId)}/messages`);
  }

  /** The reply to one message as it is written; resolves when the stream ends. */
  async stream(
    runId: string,
    onFrame: (frame: SseFrame) => void,
    options: { after?: string; signal?: AbortSignal } = {},
  ): Promise<void> {
    const query = new URLSearchParams({ runId, ...(options.after ? { after: options.after } : {}) });
    const res = await this.fetchImpl(`${this.base}/stream?${query}`, {
      headers: this.headers(false),
      signal: options.signal,
    });
    this.remember(res);
    if (!res.ok) throw await this.refusal(res);
    if (!res.body) return;

    const parse = sseParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const frame of parse(decoder.decode(value, { stream: true }))) onFrame(frame);
    }
  }
}

export interface VisitorTurn {
  status: 'completed' | 'failed' | 'cancelled';
  text: string;
  conversationId: string | null;
  runId?: string;
  error?: string;
}

export interface VisitorTurnHooks {
  partial?(text: string): void;
  label?(label: string): void;
}

/** What the stream's ending reasons mean to the person waiting. */
export const ENDINGS: Record<string, string> = {
  'run.failed': 'The agent could not answer that. Try again, or ask differently.',
  'run.cancelled': 'The answer was stopped before it finished.',
  'approval.rejected': 'Someone on the team turned down a step this answer needed.',
  'approval.expired': 'A step this answer needed was not approved in time.',
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });

/**
 * One message and its answer.
 *
 * Sends, then follows the reply stream: `token` frames build the answer as
 * it is written, `reset` takes back text that turned out not to be the
 * answer, `waiting`/`resumed` say a person on the team is approving a step,
 * `retry` asks to wait. On `done` the transcript is the answer of record,
 * as on the web page: a verify panel or a judged strategy sends nothing
 * until the answer is chosen. A stream that ends at its time limit is
 * picked up again from the last frame.
 */
export async function askAsVisitor(
  client: VisitorClient,
  message: string,
  options: { conversationId?: string | null; signal?: AbortSignal; hooks?: VisitorTurnHooks } = {},
): Promise<VisitorTurn> {
  const { hooks, signal } = options;
  hooks?.label?.('Thinking');
  const { runId, conversationId } = await client.send(message, options.conversationId);

  let partial = '';
  let lastId: string | undefined;
  let reason: string | undefined;

  for (let attempt = 0; attempt < 20 && !reason; attempt++) {
    if (signal?.aborted) break;
    let retryMs = 0;
    try {
      await client.stream(
        runId,
        (frame) => {
          if (frame.id) lastId = frame.id;
          let data: any = {};
          try {
            data = frame.data ? JSON.parse(frame.data) : {};
          } catch {
            /* keep-alive or a frame we do not read */
          }
          switch (frame.event) {
            case 'token':
              partial += typeof data.content === 'string' ? data.content : '';
              hooks?.partial?.(partial);
              break;
            case 'reset':
              partial = '';
              hooks?.partial?.(partial);
              break;
            case 'waiting':
              hooks?.label?.('Waiting for someone on the team to approve a step');
              break;
            case 'resumed':
              hooks?.label?.('Thinking');
              break;
            case 'retry':
              retryMs = Number(data.retryAfterMs) || 1000;
              break;
            case 'done':
              reason = typeof data.reason === 'string' ? data.reason : 'run.completed';
              break;
          }
        },
        { after: lastId, signal },
      );
    } catch (err) {
      if (signal?.aborted) break;
      const status = (err as VisitorError)?.status;
      if (status === 429) {
        retryMs = ((err as VisitorError).retryAfterSeconds ?? 2) * 1000;
      } else if (attempt >= 2) {
        throw err;
      } else {
        retryMs = 1000;
      }
    }
    if (reason === 'stream_ended') reason = undefined;
    if (!reason && retryMs) await sleep(retryMs, signal);
  }

  if (signal?.aborted) {
    // Visitors cannot stop a run; it finishes server-side within its cost cap.
    return { status: 'cancelled', text: partial.trim(), conversationId, runId };
  }

  if (reason && reason !== 'run.completed') {
    return { status: 'failed', text: partial.trim(), conversationId, runId, error: ENDINGS[reason] ?? ENDINGS['run.failed'] };
  }

  // The transcript holds the answer of record.
  let text = partial.trim();
  try {
    const { messages } = await client.messages(conversationId);
    const last = [...(messages ?? [])].reverse().find((m) => m.role === 'assistant');
    if (last?.content?.trim()) text = last.content.trim();
  } catch {
    /* the streamed text stands */
  }
  if (!reason && !text) {
    return { status: 'failed', text: '', conversationId, runId, error: 'The answer did not arrive. Try again in a moment.' };
  }
  return { status: 'completed', text, conversationId, runId };
}

/** Removes the stored session, so the next launch starts as a new visitor. */
export async function forgetSession(path: string): Promise<void> {
  await fs.rm(path, { force: true }).catch(() => undefined);
}
