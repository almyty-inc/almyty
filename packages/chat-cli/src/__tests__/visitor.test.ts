import { describe, it, expect } from 'vitest';

import { parseInline, plainInline } from '../markdown.js';
import { parseAppConfig, readAppConfig } from '../app-config.js';
import {
  VisitorClient,
  askAsVisitor,
  memorySessionStore,
  sessionFromSetCookie,
  sessionPath,
  sseParser,
} from '../visitor.js';
import { appLook } from '../visitor-app.js';

const CONFIG = {
  v: 1 as const,
  apiUrl: 'https://api.example.com',
  channelId: 'ch-1',
  chatSlug: 'app-ch-1',
  agent: { id: 'ag-1', name: 'Support Bot' },
  branding: { appName: 'Acme Help', primaryColor: '#1469EC' },
};

describe('inline markdown', () => {
  it('reads italic, bold, code, strikethrough and links into spans', () => {
    expect(parseInline('*Source: refund policy*')).toEqual([{ text: 'Source: refund policy', italic: true }]);
    expect(parseInline('a **b** c')).toEqual([{ text: 'a ' }, { text: 'b', bold: true }, { text: ' c' }]);
    expect(parseInline('run `npm ci` now')).toEqual([{ text: 'run ' }, { text: 'npm ci', code: true }, { text: ' now' }]);
    expect(parseInline('~~old~~')).toEqual([{ text: 'old', strike: true }]);
    expect(parseInline('see [docs](https://d.example)')).toEqual([
      { text: 'see ' },
      { text: 'docs', href: 'https://d.example' },
    ]);
    expect(parseInline('**bold _and italic_**')).toEqual([
      { text: 'bold ', bold: true },
      { text: 'and italic', bold: true, italic: true },
    ]);
  });

  it('leaves a lone marker and snake_case as typed', () => {
    expect(plainInline('2 * 3 = 6')).toBe('2 * 3 = 6');
    expect(plainInline('use snake_case_names')).toBe('use snake_case_names');
    expect(plainInline('\\*not italic\\*')).toBe('*not italic*');
  });

  it('prints a link label with its address for places that cannot style', () => {
    expect(plainInline('[docs](https://d.example)')).toBe('docs (https://d.example)');
  });
});

describe('baked app configuration', () => {
  it('is read from the global the build sets, before the environment', () => {
    expect(readAppConfig({ __ALMYTY_APP__: CONFIG }, {})?.chatSlug).toBe('app-ch-1');
    expect(readAppConfig({}, { ALMYTY_APP_CONFIG: JSON.stringify(CONFIG) })?.channelId).toBe('ch-1');
    expect(readAppConfig({}, {})).toBeNull();
  });

  it('refuses a configuration this client cannot use', () => {
    expect(parseAppConfig({ ...CONFIG, apiUrl: 'file:///etc' })).toBeNull();
    expect(parseAppConfig({ ...CONFIG, chatSlug: '../x' })).toBeNull();
    expect(parseAppConfig({ ...CONFIG, branding: { primaryColor: 'red;' } })?.branding.primaryColor).toBeNull();
  });

  it('shows the live branded name over the baked one', () => {
    const app = parseAppConfig(CONFIG)!;
    expect(appLook(app, null)).toMatchObject({ name: 'Acme Help', accent: '#1469EC' });
    expect(appLook(app, { appName: 'Acme Support', primaryColor: '#00aa00' })).toMatchObject({ name: 'Acme Support', accent: '#00aa00' });
  });
});

describe('visitor session', () => {
  it('keeps one session file per channel in the user config directory', () => {
    expect(sessionPath('ch-1', { XDG_CONFIG_HOME: '/x' }, 'linux', '/home/u')).toBe('/x/almyty/apps/ch-1.json');
    expect(sessionPath('ch-1', {}, 'darwin', '/Users/u')).toBe('/Users/u/.config/almyty/apps/ch-1.json');
  });

  it('takes the session cookie from Set-Cookie', () => {
    expect(sessionFromSetCookie(['other=1', 'almyty_chat_session=abc%3D; Path=/; HttpOnly'])).toBe('abc=');
    expect(sessionFromSetCookie(['other=1'])).toBeNull();
  });

  it('splits a server-sent stream across chunk boundaries', () => {
    const parse = sseParser();
    expect(parse('id: 1\nevent: token\ndata: {"content":"He')).toEqual([]);
    expect(parse('llo"}\n\n: keep-alive\n\nevent: done\ndata: {"reason":"run.completed"}\n\n')).toEqual([
      { event: 'token', data: '{"content":"Hello"}', id: '1' },
      { event: 'done', data: '{"reason":"run.completed"}' },
    ]);
  });
});

/** A fake public chat API: the requests it saw, and canned answers. */
function fakeApi(frames: string) {
  const seen: Array<{ url: string; method: string; cookie?: string; body?: any }> = [];
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    seen.push({ url, method: init.method ?? 'GET', cookie: headers.cookie, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const json = (data: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'content-type': 'application/json', ...extra } });
    if (url.endsWith('/messages') && init.method === 'POST') {
      return json({ runId: 'run-1', conversationId: 'conv-1' }, { 'set-cookie': 'almyty_chat_session=s1; Path=/; HttpOnly' });
    }
    if (url.includes('/stream?')) return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (url.endsWith('/conversations/conv-1/messages')) {
      return json({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello, **visitor**.' }] });
    }
    return new Response(JSON.stringify({ success: false, message: 'Chat app not found', error: { code: 'NOT_FOUND' } }), { status: 404 });
  };
  return { seen, fetchImpl };
}

describe('asking as a visitor', () => {
  it('posts to the public chat, keeps the session, streams the reply and settles on the transcript', async () => {
    const api = fakeApi('id: a\nevent: token\ndata: {"content":"Hel"}\n\nid: b\nevent: token\ndata: {"content":"lo"}\n\nevent: done\ndata: {"reason":"run.completed"}\n\n');
    const store = memorySessionStore();
    const client = new VisitorClient(CONFIG, store, api.fetchImpl);
    const partials: string[] = [];
    const turn = await askAsVisitor(client, 'hi', { hooks: { partial: (t) => partials.push(t) } });

    expect(api.seen[0]).toMatchObject({ url: 'https://api.example.com/public/chat/app-ch-1/messages', method: 'POST', body: { message: 'hi' } });
    expect(api.seen[0].cookie).toBeUndefined();
    expect(store.load()).toBe('s1');
    expect(api.seen[1].url).toBe('https://api.example.com/public/chat/app-ch-1/stream?runId=run-1');
    expect(api.seen[1].cookie).toBe('almyty_chat_session=s1');
    expect(partials).toEqual(['Hel', 'Hello']);
    expect(turn).toMatchObject({ status: 'completed', text: 'Hello, **visitor**.', conversationId: 'conv-1', runId: 'run-1' });
  });

  it('continues the conversation it started', async () => {
    const api = fakeApi('event: done\ndata: {"reason":"run.completed"}\n\n');
    const client = new VisitorClient(CONFIG, memorySessionStore('s0'), api.fetchImpl);
    await askAsVisitor(client, 'again', { conversationId: 'conv-1' });
    expect(api.seen[0].body).toEqual({ message: 'again', conversationId: 'conv-1' });
    expect(api.seen[0].cookie).toBe('almyty_chat_session=s0');
  });

  it('says why an answer failed', async () => {
    const api = fakeApi('event: done\ndata: {"reason":"approval.rejected"}\n\n');
    const turn = await askAsVisitor(new VisitorClient(CONFIG, memorySessionStore(), api.fetchImpl), 'x');
    expect(turn.status).toBe('failed');
    expect(turn.error).toMatch(/turned down/);
  });

  it('reads the API error envelope into a refusal', async () => {
    const api = fakeApi('');
    await expect(new VisitorClient(CONFIG, memorySessionStore(), api.fetchImpl).branding()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'Chat app not found',
    });
  });
});
