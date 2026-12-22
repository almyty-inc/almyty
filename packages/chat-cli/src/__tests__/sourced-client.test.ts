/**
 * Runs started from almyty chat say so: every request carries
 * `x-almyty-source: chat_cli`, which the server records as the run's
 * source (its runs had `source: null`, and the run page could not say
 * where they came from).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import { SourcedClient, sourceHeaders } from '../sourced-client';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: unknown, sse = false) {
  const calls: Array<{ url: string; init: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      if (sse) {
        return new Response('event: done\ndata: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

describe('SourcedClient', () => {
  it('starts an autonomous run with the chat_cli source header', async () => {
    const calls = stubFetch({ success: true, data: { id: 'run-1', status: 'queued' } });
    await new SourcedClient('https://api.example.com', 'tok').gateway('acme', 'support').startRun('hi');
    expect(calls[0].url).toBe('https://api.example.com/acme/support/runs');
    expect(calls[0].init.headers).toMatchObject({
      'x-almyty-source': 'chat_cli',
      Authorization: 'Bearer tok',
      'User-Agent': expect.stringMatching(/^almyty-chat\//),
    });
  });

  it('invokes and streams a workflow with it too', async () => {
    let calls = stubFetch({ success: true, data: { status: 'completed' } });
    const gw = new SourcedClient('https://api.example.com', 'tok').gateway('acme', 'support');
    await gw.invoke({ message: 'hi' });
    expect(calls[0].init.headers['x-almyty-source']).toBe('chat_cli');

    calls = stubFetch(null, true);
    await gw.streamInvoke({ message: 'hi' }, () => undefined);
    expect(calls[0].url).toBe('https://api.example.com/acme/support/stream');
    expect(calls[0].init.headers['x-almyty-source']).toBe('chat_cli');
  });

  it('keeps a caller\'s own headers', () => {
    expect(sourceHeaders({ headers: { Accept: 'text/plain' } }).headers).toMatchObject({ Accept: 'text/plain', 'x-almyty-source': 'chat_cli' });
  });

  it('is the client the CLI builds', () => {
    const index = readFileSync(join(__dirname, '..', 'index.tsx'), 'utf8');
    expect(index).toMatch(/new SourcedClient\(creds\.url, creds\.token\)/);
    expect(index).not.toMatch(/new AlmytyClient\(/);
  });
});
