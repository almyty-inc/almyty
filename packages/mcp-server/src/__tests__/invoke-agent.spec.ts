import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlmytyProxy } from '../proxy';

// almyty_invoke_agent posted the input itself as the body, so
// POST /agents/:id/invoke saw no `input` and never ran the agent.
function answer(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

afterEach(() => vi.unstubAllGlobals());

describe('almyty_invoke_agent', () => {
  it('sends the input wrapped as { input } and marks the call as from MCP', async () => {
    const fetchMock = vi.fn(async (..._args: any[]) => answer({ success: true, data: { id: 'e1', status: 'completed', output: 'hi' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await new AlmytyProxy('https://api.example.com', 't').invokeAgent('a1', { message: 'hello' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.com/agents/a1/invoke');
    expect(JSON.parse(init.body)).toEqual({ input: { message: 'hello' }, metadata: { source: 'mcp' } });
    expect(result.data.output).toBe('hi');
  });

  it('follows an autonomous run to its answer', async () => {
    const reads = [
      { success: true, data: { id: 'r1', mode: 'autonomous', status: 'running' } },
      { success: true, data: { id: 'r1', mode: 'autonomous', status: 'running' } },
      { success: true, data: { id: 'r1', mode: 'autonomous', status: 'completed', output: { text: 'done' } } },
    ];
    const fetchMock = vi.fn(async (..._args: any[]) => answer(reads.shift()));
    vi.stubGlobal('fetch', fetchMock);
    const result = await new AlmytyProxy('https://api.example.com', 't', undefined, { runPollMs: 1 }).invokeAgent('a1', { message: 'go' });
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.example.com/agents/a1/runs/r1');
    expect(result).toMatchObject({ runId: 'r1', status: 'completed', output: { text: 'done' } });
    expect(result.note).toBeUndefined();
  });

  it('stops following a run that waits on a person', async () => {
    const reads = [
      { success: true, data: { id: 'r1', mode: 'autonomous', status: 'running' } },
      { success: true, data: { id: 'r1', mode: 'autonomous', status: 'waiting_input' } },
    ];
    const fetchMock = vi.fn(async (..._args: any[]) => answer(reads.shift()));
    vi.stubGlobal('fetch', fetchMock);
    const result = await new AlmytyProxy('https://api.example.com', 't', undefined, { runPollMs: 1 }).invokeAgent('a1', { message: 'go' });
    expect(result.status).toBe('waiting_input');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
