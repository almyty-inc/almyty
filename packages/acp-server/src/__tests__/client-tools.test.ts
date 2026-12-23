/**
 * Editor tools end to end, in process: a fake ACP client that advertises
 * fs + terminal, an almyty run (mocked backend) that asks for editor tool
 * calls, and the outcomes posted back to the run. Every message the server
 * sends is checked against the ACP v1 schema by the fake client.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeAcpClient, ev } from './fake-client.js';
import { clientToolSpecs, resolveWorkspacePath } from '../client-tools.js';
import { SessionStore } from '../session.js';
import { ORG_REQUIRED_MESSAGE } from '../agent.js';
import { organizationHint } from '../proxy.js';
import { toolKind, toolTitle } from '../events.js';

const WS = '/work/project';

/** A backend whose run streams `events`, and that records what the server asked of it. */
function backend(events: any[], over: Record<string, unknown> = {}) {
  const calls: Record<string, any[]> = { startRun: [], postClientToolResult: [], decideApproval: [], cancelRun: [] };
  const proxy: any = {
    organization: undefined,
    listAgents: async () => [{ id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active' }],
    getAgent: async () => ({ id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active' }),
    startRun: async (...args: any[]) => {
      calls.startRun.push(args);
      return { id: 'r1', status: 'running', conversationId: 'c1' };
    },
    getRun: async () => ({ id: 'r1', status: 'completed', output: 'Done.' }),
    cancelRun: async (...args: any[]) => void calls.cancelRun.push(args),
    postClientToolResult: async (_a: string, _r: string, outcome: any) => {
      calls.postClientToolResult.push(outcome);
      return { id: 'r1', status: 'running' };
    },
    listApprovals: async () => [],
    decideApproval: async (...args: any[]) => void calls.decideApproval.push(args),
    async *streamRun() {
      for (const e of events) yield e;
    },
    ...over,
  };
  return { proxy, calls };
}

async function prompt(client: FakeAcpClient, text = 'Fix the bug') {
  await client.initialize();
  const session = await client.request('session/new', { cwd: WS, mcpServers: [] });
  const reply = await client.request('session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text }] });
  return { sessionId: session.result.sessionId as string, reply };
}

const requested = (toolCallId: string, tool: string, args: Record<string, unknown>) =>
  ev('client_tool.requested', { step: 0, toolCallId, tool, arguments: args });

describe('editor tools: the run reads and changes local files through the editor', () => {
  it('declares the editor tools the client can run when it starts a run', async () => {
    const { proxy, calls } = backend([ev('run.completed', { output: 'Done.' })]);
    const client = new FakeAcpClient({ proxy });
    await prompt(client);
    const [, input, , extras] = calls.startRun[0];
    expect(extras.clientTools.map((t: any) => t.name)).toEqual(['editor_read_file', 'editor_write_file', 'editor_run_command']);
    // The input is what the user typed; the workspace goes beside it, by
    // its folder's name, never the local path.
    expect(input).toBe('Fix the bug');
    expect(extras.workspace).toEqual({ name: 'project' });
    expect(JSON.stringify(calls.startRun[0])).not.toContain(WS);
    expect(client.violations).toEqual([]);
  });

  it("answers an explorer's read (a child run of the run) to that child run, with its own call id", async () => {
    const posted: any[] = [];
    const child = { runId: 'child-1', key: 'explorer_1', name: 'Explorer 1', purpose: 'explorer', label: 'Explorer 1 · kimi' };
    const { proxy } = backend(
      [
        ev('client_tool.requested', { step: 0, toolCallId: 'child-1:c1', runToolCallId: 'c1', runId: 'child-1', tool: 'editor_read_file', arguments: { path: 'src/app.ts' }, child }),
        ev('tool.result', { toolCallId: 'child-1:c1', ranIn: 'editor', success: true, child }),
        ev('run.completed', { output: 'Done.' }),
      ],
      {
        postClientToolResult: async (agentId: string, runId: string, outcome: any) => {
          posted.push({ agentId, runId, outcome });
          return { id: runId, status: 'running' };
        },
      },
    );
    const client = new FakeAcpClient({ proxy, files: { [`${WS}/src/app.ts`]: 'export const x = 1;\n' } });
    await prompt(client);
    expect(posted).toEqual([{ agentId: 'a1', runId: 'child-1', outcome: { toolCallId: 'c1', result: 'export const x = 1;\n' } }]);
    expect(client.violations).toEqual([]);
  });

  it('declares none when the client advertises none', async () => {
    const { proxy, calls } = backend([ev('run.completed', { output: 'Done.' })]);
    const client = new FakeAcpClient({ proxy, capabilities: {} });
    await prompt(client);
    expect(calls.startRun[0][3].clientTools).toEqual([]);
    expect(calls.startRun[0][1]).toBe('Fix the bug');
    expect(clientToolSpecs({ fs: { readTextFile: true } }).map((t) => t.name)).toEqual(['editor_read_file']);
  });

  it('reads a file through fs/read_text_file and hands its content back to the run', async () => {
    const { proxy, calls } = backend([
      ev('tool.started', { step: 0, toolCallId: 'c1', tool: 'editor_read_file' }),
      requested('c1', 'editor_read_file', { path: 'src/app.ts' }),
      ev('run.completed', { output: 'Read it.' }),
    ]);
    const client = new FakeAcpClient({ proxy, files: { [`${WS}/src/app.ts`]: 'export const x = 1;\n' } });
    const { sessionId, reply } = await prompt(client);

    expect(client.requests[0]).toEqual({ method: 'fs/read_text_file', params: { sessionId, path: `${WS}/src/app.ts` } });
    expect(calls.postClientToolResult).toEqual([{ toolCallId: 'c1', result: 'export const x = 1;\n' }]);
    // Shown once, as a read with the file's name, and completed.
    const toolCalls = client.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({ toolCallId: 'c1', kind: 'read' });
    // The call the run announced is updated with what it reads.
    // The call the run announced is updated with what it reads, its status
    // moving forward only: pending, in_progress, completed.
    expect(client.updates(sessionId)).toContainEqual(
      expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', title: 'Read src/app.ts', kind: 'read', rawInput: { path: 'src/app.ts' } }),
    );
    const statuses = client.updates(sessionId).filter((u) => u.toolCallId === 'c1' && u.status).map((u) => u.status);
    expect(statuses).toEqual(['pending', 'in_progress', 'completed']);
    // Reads never ask.
    expect(client.requests.some((r) => r.method === 'session/request_permission')).toBe(false);
    expect(reply.result).toEqual({ stopReason: 'end_turn' });
    expect(client.violations).toEqual([]);
  });

  it('asks before a write, shows the diff, and writes once allowed', async () => {
    const { proxy, calls } = backend([
      requested('c1', 'editor_write_file', { path: 'src/app.ts', old_text: 'x = 1', new_text: 'x = 2' }),
      ev('run.completed', { output: 'Fixed.' }),
    ]);
    const client = new FakeAcpClient({ proxy, files: { [`${WS}/src/app.ts`]: 'export const x = 1;\n' } });
    const { sessionId } = await prompt(client);

    const ask = client.requests.find((r) => r.method === 'session/request_permission')!;
    expect(ask.params.toolCall).toMatchObject({ toolCallId: 'c1', kind: 'edit' });
    // The prompt never moves the call's status (it stays pending until allowed).
    expect(ask.params.toolCall.status).toBeUndefined();
    expect(ask.params.toolCall.content).toEqual([
      { type: 'diff', path: `${WS}/src/app.ts`, oldText: 'export const x = 1;\n', newText: 'export const x = 2;\n' },
    ]);
    expect(ask.params.options.map((o: any) => o.kind)).toEqual(['allow_once', 'allow_always', 'reject_once']);
    // The label is the text a person reads; the kind is a separate field (never folded into the name).
    expect(ask.params.options.map((o: any) => o.name)).toEqual(['Allow', 'Always allow', 'Reject']);
    for (const o of ask.params.options) expect(o.name).not.toMatch(/allow_|reject_/);
    expect(client.files[`${WS}/src/app.ts`]).toBe('export const x = 2;\n');
    expect(calls.postClientToolResult).toEqual([{ toolCallId: 'c1', result: 'Updated src/app.ts.' }]);
    expect(client.updates(sessionId)).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }));
    expect(client.violations).toEqual([]);
  });

  it('a rejected write is not made, and the run hears the user declined', async () => {
    const { proxy, calls } = backend([
      requested('c1', 'editor_write_file', { path: 'notes.md', content: 'hello' }),
      ev('run.completed', { output: 'OK.' }),
    ]);
    const client = new FakeAcpClient({ proxy, permissions: ['reject'] });
    await prompt(client);
    expect(client.requests.some((r) => r.method === 'fs/write_text_file')).toBe(false);
    expect(client.files[`${WS}/notes.md`]).toBeUndefined();
    expect(calls.postClientToolResult).toEqual([{ toolCallId: 'c1', error: 'The user declined to let the agent change this file.' }]);
    expect(client.violations).toEqual([]);
  });

  it('"Always allow" is remembered for the session: the next write does not ask', async () => {
    const { proxy, calls } = backend([
      requested('c1', 'editor_write_file', { path: 'a.txt', content: 'a' }),
      requested('c2', 'editor_write_file', { path: 'b.txt', content: 'b' }),
      ev('run.completed', { output: 'OK.' }),
    ]);
    const client = new FakeAcpClient({ proxy, permissions: ['always', 'reject'] });
    await prompt(client);
    expect(client.requests.filter((r) => r.method === 'session/request_permission')).toHaveLength(1);
    expect(client.files[`${WS}/a.txt`]).toBe('a');
    expect(client.files[`${WS}/b.txt`]).toBe('b');
    expect(calls.postClientToolResult.map((o: any) => o.result)).toEqual(['Created a.txt.', 'Created b.txt.']);
  });

  it('runs a command in an editor terminal after asking, and returns its exit code and output', async () => {
    const { proxy, calls } = backend([
      requested('c1', 'editor_run_command', { command: 'npm test', cwd: 'packages/api' }),
      ev('run.completed', { output: 'Tests pass.' }),
    ]);
    const client = new FakeAcpClient({ proxy, command: { output: '12 passing\n', exitCode: 0 } });
    const { sessionId } = await prompt(client);

    expect(client.requests.map((r) => r.method)).toEqual([
      'session/request_permission',
      'terminal/create',
      'terminal/wait_for_exit',
      'terminal/output',
      'terminal/release',
    ]);
    expect(client.requests[1].params).toMatchObject({ sessionId, command: 'sh', args: ['-c', 'npm test'], cwd: `${WS}/packages/api` });
    expect(calls.postClientToolResult).toEqual([{ toolCallId: 'c1', result: 'Exit code 0.\n12 passing\n' }]);
    // The editor embeds its live terminal in the tool call.
    expect(client.updates(sessionId)).toContainEqual(
      expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', content: [{ type: 'terminal', terminalId: 'term-1' }] }),
    );
    expect(client.updates(sessionId).find((u) => u.sessionUpdate === 'tool_call')).toMatchObject({ title: 'Run `npm test`', kind: 'execute' });
    expect(client.violations).toEqual([]);
  });

  it('a failing command is reported as failed with its exit code', async () => {
    const { proxy, calls } = backend([requested('c1', 'editor_run_command', { command: 'false' }), ev('run.completed', { output: '' })]);
    const client = new FakeAcpClient({ proxy, command: { output: 'boom\n', exitCode: 1 } });
    const { sessionId } = await prompt(client);
    expect(calls.postClientToolResult[0].result).toBe('Exit code 1.\nboom\n');
    expect(client.updates(sessionId)).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' }));
  });

  it('refuses a path outside the workspace without touching the editor', async () => {
    const { proxy, calls } = backend([
      requested('c1', 'editor_read_file', { path: '../../etc/passwd' }),
      requested('c2', 'editor_write_file', { path: '/etc/hosts', content: 'x' }),
      requested('c3', 'editor_run_command', { command: 'ls', cwd: '..' }),
      ev('run.completed', { output: 'OK.' }),
    ]);
    const client = new FakeAcpClient({ proxy, files: { '/etc/passwd': 'root' } });
    await prompt(client);
    expect(client.requests).toEqual([]);
    expect(calls.postClientToolResult.map((o: any) => o.toolCallId)).toEqual(['c1', 'c2', 'c3']);
    for (const o of calls.postClientToolResult) expect(o.error).toMatch(/^Refused: .* is outside the workspace/);
    expect(client.violations).toEqual([]);
  });

  it('runs a call the stream did not carry, from the run’s record, when the run says it waits', async () => {
    const { proxy, calls } = backend([ev('step.completed', { step: 1, status: 'waiting_client_tool' }), ev('run.completed', { output: 'OK.' })], {
      getRun: async () => ({
        id: 'r1',
        status: 'waiting_client_tool',
        workingMemory: { pendingClientToolCalls: [{ toolCallId: 'c9', toolName: 'editor_read_file', parameters: { path: 'README.md' } }] },
      }),
    });
    const client = new FakeAcpClient({ proxy, files: { [`${WS}/README.md`]: '# hi' } });
    await prompt(client);
    expect(calls.postClientToolResult).toEqual([{ toolCallId: 'c9', result: '# hi' }]);
  });
});

describe('approvals in the editor', () => {
  it('an ask-first approval the run waits on is asked through session/request_permission and decided', async () => {
    const { proxy, calls } = backend([ev('step.completed', { step: 1, status: 'waiting_approval' }), ev('run.completed', { output: 'Refunded.' })], {
      listApprovals: async () => [
        { id: 'ap1', runId: 'r1', toolCallId: 't7', reason: 'Refund order #42 for $30', status: 'pending', payload: { tool: 'refund_order', parameters: { order: 42 } } },
        { id: 'ap2', runId: 'other-run', toolCallId: 't8', reason: 'Not this run', status: 'pending' },
      ],
    });
    const client = new FakeAcpClient({ proxy, permissions: ['allow'] });
    await prompt(client);
    const asks = client.requests.filter((r) => r.method === 'session/request_permission');
    expect(asks).toHaveLength(1);
    expect(asks[0].params.toolCall).toMatchObject({ toolCallId: 't7', title: 'Refund order #42 for $30', rawInput: { order: 42 } });
    // An approval is never "always allowed".
    expect(asks[0].params.options.map((o: any) => o.kind)).toEqual(['allow_once', 'reject_once']);
    expect(calls.decideApproval).toEqual([['ap1', 'approve', 'Decided in the editor']]);
    expect(client.violations).toEqual([]);
  });

  it('a rejection in the editor rejects the approval', async () => {
    const { proxy, calls } = backend([ev('step.completed', { step: 1, status: 'waiting_approval' }), ev('run.cancelled', {})], {
      listApprovals: async () => [{ id: 'ap1', runId: 'r1', reason: 'Delete the table', status: 'pending' }],
      getRun: async () => ({ id: 'r1', status: 'cancelled' }),
    });
    const client = new FakeAcpClient({ proxy, permissions: ['reject'] });
    const { reply } = await prompt(client);
    expect(calls.decideApproval).toEqual([['ap1', 'reject', 'Decided in the editor']]);
    expect(reply.result).toEqual({ stopReason: 'cancelled' });
  });
});

describe('errors reach the user', () => {
  it('a failed run says why and ends the turn (never "refusal")', async () => {
    const { proxy } = backend([ev('run.failed', { error: 'Provider unavailable' })], {
      getRun: async () => ({ id: 'r1', status: 'failed', error: 'Provider unavailable' }),
    });
    const client = new FakeAcpClient({ proxy });
    const { reply } = await prompt(client);
    expect(reply.result).toEqual({ stopReason: 'end_turn' });
    expect(client.said()).toBe('Error: Provider unavailable');
    expect(client.violations).toEqual([]);
  });

  it('a key with no organization gets the fix, in the chat', async () => {
    const { proxy } = backend([], {
      startRun: async () => {
        throw Object.assign(new Error('POST /agents/a1/runs failed (403): {"message":"Organization context required"}'), { status: 403 });
      },
    });
    const client = new FakeAcpClient({ proxy });
    const { reply } = await prompt(client);
    expect(reply.result).toEqual({ stopReason: 'end_turn' });
    expect(client.said()).toBe(`Error: ${ORG_REQUIRED_MESSAGE}`);
  });

  it('session/new without an organization answers the fix as the error', async () => {
    const proxy: any = {
      listAgents: async () => {
        throw Object.assign(new Error('GET /agents failed (403): {"message":"Organization context required"}'), { status: 403 });
      },
    };
    const client = new FakeAcpClient({ proxy });
    await client.initialize();
    const res = await client.request('session/new', { cwd: WS, mcpServers: [] });
    expect(res.error.message).toBe(ORG_REQUIRED_MESSAGE);
  });

  it('a backend error during a run is said, not swallowed', async () => {
    const { proxy } = backend([], {
      startRun: async () => {
        throw Object.assign(new Error('POST /agents/a1/runs failed (402): {"message":"Monthly budget reached"}'), { status: 402 });
      },
    });
    const client = new FakeAcpClient({ proxy });
    await prompt(client);
    expect(client.said()).toBe('Error: Monthly budget reached');
  });

  it('session/cancel stops the turn with stopReason cancelled and cancels the run', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { proxy, calls } = backend([], {
      async *streamRun(_a: string, _r: string, signal: AbortSignal) {
        yield ev('llm.started', { step: 0, answer: true });
        await gate;
        if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      },
    });
    const client = new FakeAcpClient({ proxy });
    await client.initialize();
    const session = await client.request('session/new', { cwd: WS, mcpServers: [] });
    const sessionId = session.result.sessionId;
    const turn = client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] });
    await new Promise((r) => setTimeout(r, 10));
    await client.agent.handleMessage({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    release();
    const reply = await turn;
    expect(reply.result).toEqual({ stopReason: 'cancelled' });
    expect(calls.cancelRun).toEqual([['a1', 'r1']]);
  });
});

describe('sessions: new, list, load', () => {
  it('initialize advertises what the server really does', async () => {
    const { proxy } = backend([]);
    const client = new FakeAcpClient({ proxy });
    const init = await client.initialize();
    expect(init.result.agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { list: {}, close: {} },
    });
    expect(client.violations).toEqual([]);
  });

  it('a workflow plan goes out after the session/new response, in the spec shape, and moves as nodes run', async () => {
    const nodes = [
      { id: 'in', type: 'input' },
      { id: 'n1', type: 'llm_call', label: 'Draft the reply' },
      { id: 'n2', type: 'tool_call', label: 'Send it' },
      { id: 'out', type: 'output' },
    ];
    const proxy: any = {
      listAgents: async () => [{ id: 'w1', name: 'Flow', mode: 'workflow', status: 'active' }],
      getAgent: async () => ({ id: 'w1', name: 'Flow', mode: 'workflow', status: 'active', pipeline: { nodes } }),
      async *streamAgent() {
        yield { event: 'node.started', data: { nodeId: 'n1', nodeType: 'llm_call', label: 'Draft the reply' } };
        yield { event: 'node.completed', data: { nodeId: 'n1', output: 'Hi there' } };
        yield { event: 'execution.completed', data: { output: 'Hi there' } };
      },
    };
    const client = new FakeAcpClient({ proxy });
    await client.initialize();
    const created = await client.request('session/new', { cwd: WS, mcpServers: [] });
    const responseAt = client.sent.indexOf(created);
    const planAt = client.sent.findIndex((m) => m.params?.update?.sessionUpdate === 'plan');
    expect(planAt).toBeGreaterThan(responseAt);
    expect(client.sent[planAt].params.update.entries).toEqual([
      { content: 'Draft the reply', priority: 'high', status: 'pending' },
      { content: 'Send it', priority: 'high', status: 'pending' },
    ]);
    await client.request('session/prompt', { sessionId: created.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    const plans = client.updates().filter((u) => u.sessionUpdate === 'plan');
    expect(plans.at(-1).entries[0].status).toBe('completed');
    expect(plans.some((p) => p.entries[0].status === 'in_progress')).toBe(true);
    expect(client.said()).toBe('Hi there');
    expect(client.violations).toEqual([]);
  });

  it('lists sessions with their cwd and title, and loads one with its history replayed, after a restart', async () => {
    const store = new SessionStore(join(mkdtempSync(join(tmpdir(), 'acp-store-')), 'sessions.json'));
    const { proxy } = backend([ev('llm.started', { step: 0, answer: true }), ev('llm.chunk', { step: 0, content: 'All fixed.' }), ev('run.completed', { output: 'All fixed.' })]);
    const first = new FakeAcpClient({ proxy, sessionStore: store });
    const { sessionId } = await prompt(first, 'Fix the login bug');

    // A new server process: same store.
    const second = new FakeAcpClient({ proxy, sessionStore: store });
    await second.initialize();
    const listed = await second.request('session/list', { cwd: WS });
    expect(listed.result.sessions).toEqual([
      { sessionId, cwd: WS, title: 'Fix the login bug', updatedAt: expect.any(String), _meta: { agentId: 'a1', mode: 'autonomous' } },
    ]);
    expect((await second.request('session/list', { cwd: '/elsewhere' })).result.sessions).toEqual([]);

    const loaded = await second.request('session/load', { sessionId, cwd: WS, mcpServers: [] });
    expect(loaded.error).toBeUndefined();
    const replay = second.updates(sessionId);
    expect(replay.map((u) => [u.sessionUpdate, u.content.text])).toEqual([
      ['user_message_chunk', 'Fix the login bug'],
      ['agent_message_chunk', 'All fixed.'],
    ]);
    // Replayed before the response.
    expect(second.sent.indexOf(loaded)).toBeGreaterThan(second.sent.findIndex((m) => m.method === 'session/update'));
    expect(second.violations).toEqual([]);
    expect((await second.request('session/load', { sessionId: 'nope', cwd: WS, mcpServers: [] })).error.code).toBe(-32602);
  });
});

describe('helpers', () => {
  it('resolves workspace paths and refuses the ones that leave it', () => {
    expect(resolveWorkspacePath(WS, 'src/a.ts')).toBe(`${WS}/src/a.ts`);
    expect(resolveWorkspacePath(WS, `${WS}/b.ts`)).toBe(`${WS}/b.ts`);
    expect(resolveWorkspacePath(WS, 'src/../c.ts')).toBe(`${WS}/c.ts`);
    expect(() => resolveWorkspacePath(WS, '../x')).toThrow(/outside the workspace/);
    expect(() => resolveWorkspacePath(WS, '/work/project-other/x')).toThrow(/outside the workspace/);
    expect(() => resolveWorkspacePath(WS, '')).toThrow(/path is required/);
  });

  it('titles and kinds read as what the call does', () => {
    expect(toolTitle('env_northwind-shop_shell_exec')).toBe('Shell exec on northwind-shop');
    expect(toolKind('env_northwind-shop_shell_exec')).toBe('execute');
    expect(toolTitle('call_agent_Research_Bot')).toBe('Ask agent Research Bot');
    expect(toolTitle('get_orders', {}, 'Get orders (Northwind)')).toBe('Get orders (Northwind)');
    expect(toolKind('http_request')).toBe('fetch');
    expect(toolKind('get_orders')).toBe('read');
  });

  it('takes the organization from ALMYTY_ORG, then <org>/<agent>, then the login', () => {
    const saved = process.env.ALMYTY_ORG;
    try {
      delete process.env.ALMYTY_ORG;
      expect(organizationHint('acme/coder', 'stored')).toBe('acme');
      expect(organizationHint('coder', 'stored')).toBe('stored');
      expect(organizationHint(undefined)).toBeUndefined();
      process.env.ALMYTY_ORG = 'northwind';
      expect(organizationHint('acme/coder', 'stored')).toBe('northwind');
    } finally {
      if (saved === undefined) delete process.env.ALMYTY_ORG;
      else process.env.ALMYTY_ORG = saved;
    }
  });
});
