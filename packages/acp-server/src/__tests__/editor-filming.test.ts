/**
 * What filming an agent in VS Code (ACP Client extension) turned up:
 * commands cut to their first word, tool call statuses going backwards,
 * runs with no source, the local workspace path in the run's input, local
 * secrets reaching the run, and no plan for multi-phase strategies. Every
 * message the server sends is checked against the ACP v1 schema by the
 * fake client.
 */
import { describe, it, expect } from 'vitest';
import { FakeAcpClient, ev } from './fake-client.js';
import { terminalCommand, spawnsWithShell } from '../client-tools.js';
import { redactSecrets, refusedCommand, isSecretPath } from '../secrets.js';
import { ToolCallStatusGuard, StrategyPlanTracker, type SessionUpdatePayload } from '../events.js';
import { clientInfoOf, resourceLabel, workspaceLabel } from '../agent.js';
import { RUN_SOURCE, RUN_SOURCE_HEADER } from '../proxy.js';

const WS = '/Users/someone/code/shop';
const VSCODE = { name: 'vscode-acp-client', version: '0.2.0' };
/** Fake tokens, built from pieces so no scanner reads them as real ones. */
const part = (...p: string[]) => p.join('');
const SK = part('sk', '-proj-', 'A'.repeat(24));
const AWS_SECRET = part('wJalr', 'XUtnF', 'EMI/K7MDENG');
const GH = part('gh', 'p_', 'a'.repeat(36));
const SLACK = part('xo', 'xb-', '1234567890-abcdefghij');
const AKIA = part('AK', 'IA', 'IOSFODNN7', 'EXAMPLE');
const JWT = ['eyJhbGciOi', 'eyJzdWIiOi', 'c2lnbmF0dXJl'].join('.');

function backend(events: any[], over: Record<string, unknown> = {}) {
  const calls: Record<string, any[]> = { startRun: [], postClientToolResult: [] };
  const proxy: any = {
    organization: undefined,
    listAgents: async () => [{ id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active' }],
    getAgent: async () => ({ id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active' }),
    startRun: async (...args: any[]) => {
      calls.startRun.push(args);
      return { id: 'r1', status: 'running', conversationId: 'c1' };
    },
    getRun: async () => ({ id: 'r1', status: 'completed', output: 'Done.' }),
    cancelRun: async () => undefined,
    postClientToolResult: async (_a: string, _r: string, outcome: any) => {
      calls.postClientToolResult.push(outcome);
      return { id: 'r1', status: 'running' };
    },
    listApprovals: async () => [],
    decideApproval: async () => undefined,
    async *streamRun() {
      for (const e of events) yield e;
    },
    ...over,
  };
  return { proxy, calls };
}

async function prompt(client: FakeAcpClient, prompt: any[] = [{ type: 'text', text: 'Run the tests' }]) {
  await client.initialize();
  const session = await client.request('session/new', { cwd: WS, mcpServers: [] });
  const reply = await client.request('session/prompt', { sessionId: session.result.sessionId, prompt });
  return { sessionId: session.result.sessionId as string, reply };
}

const requested = (toolCallId: string, tool: string, args: Record<string, unknown>) =>
  ev('client_tool.requested', { step: 0, toolCallId, tool, arguments: args });

describe('editor_run_command runs the whole command line in every client', () => {
  it('sends the spec form (sh -c) by default and the line itself to a client that spawns with a shell', () => {
    expect(terminalCommand('npm test -- --run', undefined, 'linux')).toEqual({ command: 'sh', args: ['-c', 'npm test -- --run'] });
    expect(terminalCommand('npm test', { name: 'zed' }, 'darwin')).toEqual({ command: 'sh', args: ['-c', 'npm test'] });
    expect(terminalCommand('npm test', undefined, 'win32')).toEqual({ command: 'cmd.exe', args: ['/d', '/s', '/c', 'npm test'] });
    // Joined with spaces by the client's shell, `sh -c npm test` would run only `npm`.
    expect(terminalCommand('npm test', VSCODE, 'darwin')).toEqual({ command: 'npm test', args: [] });
    expect(terminalCommand('npm test', { name: 'VSCode-ACP-Client' }, 'win32')).toEqual({ command: 'npm test', args: [] });
    expect(spawnsWithShell({ name: 'formulahendry.acp-client' })).toBe(true);
    expect(spawnsWithShell({ name: 'zed' })).toBe(false);
    expect(spawnsWithShell(undefined)).toBe(false);
  });

  it('end to end: VS Code gets the command line as `command`, another client gets sh -c', async () => {
    for (const [clientInfo, expected] of [
      [VSCODE, { command: 'npm test', args: [] }],
      [{ name: 'zed', version: '0.200.0' }, { command: process.platform === 'win32' ? 'cmd.exe' : 'sh' }],
    ] as const) {
      const { proxy } = backend([requested('c1', 'editor_run_command', { command: 'npm test' }), ev('run.completed', { output: 'ok' })]);
      const client = new FakeAcpClient({ proxy, clientInfo, command: { output: 'pass', exitCode: 0 } });
      await prompt(client);
      const create = client.requests.find((r) => r.method === 'terminal/create')!;
      expect(create.params).toMatchObject(expected);
      expect(client.violations).toEqual([]);
    }
  });
});

describe('a tool call status only moves forward', () => {
  it('the guard drops a backward status and keeps what else the update says', () => {
    const g = new ToolCallStatusGuard();
    const call = (status: any): SessionUpdatePayload => ({ type: 'tool_call', toolCallId: 't', title: 'x', kind: 'other', status });
    const upd = (status: any, extra: Record<string, unknown> = {}): SessionUpdatePayload => ({ type: 'tool_call_update', toolCallId: 't', status, ...extra });
    expect(g.filter(call('pending'))).not.toBeNull();
    expect(g.filter(upd('in_progress'))).toMatchObject({ status: 'in_progress' });
    expect(g.filter(upd('pending'))).toBeNull();
    expect(g.filter(upd('pending', { title: 'Run `npm test`' }))).toEqual({ type: 'tool_call_update', toolCallId: 't', title: 'Run `npm test`' });
    expect(g.filter(upd('completed'))).toMatchObject({ status: 'completed' });
    expect(g.filter(upd('failed'))).toBeNull();
    expect(g.filter(upd('in_progress'))).toBeNull();
    // A tool_call starts the call afresh (a loop runs a node again).
    expect(g.filter(call('pending'))).toMatchObject({ status: 'pending' });
  });

  it('an editor command announced by the run goes pending, in_progress, completed and never back', async () => {
    const { proxy } = backend([
      ev('tool.started', { step: 0, toolCallId: 'c1', tool: 'editor_run_command', arguments: { command: 'npm test' } }),
      requested('c1', 'editor_run_command', { command: 'npm test' }),
      // The run says the call waits, after the editor ran it.
      ev('tool.result', { step: 0, toolCallId: 'c1', status: 'waiting' }),
      ev('run.completed', { output: 'Tests pass.' }),
    ]);
    const client = new FakeAcpClient({ proxy, clientInfo: VSCODE, command: { output: 'pass', exitCode: 0 } });
    const { sessionId } = await prompt(client);
    const statuses = client.updates(sessionId).filter((u) => u.toolCallId === 'c1' && u.status).map((u) => u.status);
    expect(statuses).toEqual(['pending', 'in_progress', 'completed']);
    const ask = client.requests.find((r) => r.method === 'session/request_permission')!;
    expect(ask.params.toolCall.status).toBeUndefined();
    expect(client.violations).toEqual([]);
  });

  it('a server tool starts pending and moves to in_progress', async () => {
    const { proxy } = backend([
      ev('tool.started', { step: 0, toolCallId: 't1', tool: 'search_orders' }),
      ev('tool.result', { step: 0, toolCallId: 't1', status: 'waiting' }),
      ev('tool.result', { step: 0, toolCallId: 't1', success: true }),
      ev('run.completed', { output: 'Found it.' }),
    ]);
    const client = new FakeAcpClient({ proxy });
    const { sessionId } = await prompt(client);
    expect(client.updates(sessionId).filter((u) => u.toolCallId === 't1' && u.status).map((u) => u.status)).toEqual(['pending', 'in_progress', 'completed']);
    expect(client.violations).toEqual([]);
  });
});

describe('the run says where it came from, and its input is only what the user typed', () => {
  it('every request says x-almyty-source: acp', () => {
    expect(RUN_SOURCE_HEADER).toBe('x-almyty-source');
    expect(RUN_SOURCE).toBe('acp');
  });

  it('sends the editor (clientInfo) and the workspace folder name with the run, never the local path', async () => {
    const { proxy, calls } = backend([ev('run.completed', { output: 'Done.' })]);
    const client = new FakeAcpClient({ proxy, clientInfo: VSCODE });
    await prompt(client, [
      { type: 'text', text: 'Why does checkout fail?' },
      { type: 'resource_link', name: 'cart.ts', uri: `file://${WS}/src/cart.ts` },
      { type: 'resource', resource: { uri: 'file:///Users/someone/notes/todo.md', text: 'fix cart', mimeType: 'text/markdown' } },
    ]);
    const [, input, , extras] = calls.startRun[0];
    expect(input).toContain('Why does checkout fail?');
    expect(input).toContain('src/cart.ts');
    expect(input).toContain('Context from todo.md');
    expect(extras.workspace).toEqual({ name: 'shop' });
    expect(extras.client).toEqual({ name: 'vscode-acp-client', version: '0.2.0' });
    expect(JSON.stringify(calls.startRun[0])).not.toContain('/Users/someone');
    expect(client.violations).toEqual([]);
  });

  it('labels: workspace by folder name, files relative to it, clientInfo bounded', () => {
    expect(workspaceLabel('/Users/someone/code/shop')).toBe('shop');
    expect(resourceLabel(`file://${WS}/src/a.ts`, WS)).toBe('src/a.ts');
    expect(resourceLabel('file:///etc/hosts', WS)).toBe('hosts');
    expect(resourceLabel('https://example.com/x', WS)).toBe('https://example.com/x');
    expect(clientInfoOf({ name: ' zed ', version: '1' })).toEqual({ name: 'zed', title: undefined, version: '1' });
    expect(clientInfoOf({ version: '1' })).toBeUndefined();
    expect(clientInfoOf('zed')).toBeUndefined();
  });
});

describe('local secrets stay on the machine', () => {
  it('redacts env lines named like secrets, tokens, JWTs and URL passwords', () => {
    const env = [
      'HOME=/Users/someone',
      'GITHUB_TOKEN=abc123def',
      `OPENAI_API_KEY=${SK}`,
      `AWS_SECRET_ACCESS_KEY=${AWS_SECRET}`,
      'export DB_PASSWORD="hunter2"',
      'SESSION_COOKIE=s%3Aabc',
      'PATH=/usr/bin:/bin',
      'EMPTY_TOKEN=',
    ].join('\n');
    const out = redactSecrets(env);
    expect(out).toContain('HOME=/Users/someone');
    expect(out).toContain('PATH=/usr/bin:/bin');
    expect(out).toContain('GITHUB_TOKEN=[redacted]');
    expect(out).toContain('OPENAI_API_KEY=[redacted]');
    expect(out).toContain('AWS_SECRET_ACCESS_KEY=[redacted]');
    expect(out).toContain('export DB_PASSWORD=[redacted]');
    expect(out).toContain('SESSION_COOKIE=[redacted]');
    expect(out).not.toMatch(/abc123def|hunter2|wJalr|sk-proj/);
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi');
    expect(redactSecrets('sent Bearer abc.def.ghi')).toBe('sent Bearer [redacted]');
    expect(redactSecrets(`token ${GH} here`)).not.toContain('ghp_');
    expect(redactSecrets(SLACK)).toBe('[redacted]');
    expect(redactSecrets(`key ${AKIA}`)).toBe('key [redacted]');
    expect(redactSecrets(`jwt ${JWT}`)).toBe('jwt [redacted]');
    expect(redactSecrets('git clone https://user:pa55@github.com/x.git')).toBe('git clone https://[redacted]@github.com/x.git');
    expect(redactSecrets('const x = 1;\nexport function f() {}')).toBe('const x = 1;\nexport function f() {}');
  });

  it('passes source code through unchanged and still redacts real token shapes in it', () => {
    const source = [
      "export async function login(input: Record<string, unknown>) {",
      "  const body = { email: String(input.email ?? ''), password: String(input.password ?? '') };",
      "  const token = process.env.API_TOKEN;",
      "  const secret = config.get('secret');",
      "  const headers = { authorization: `Bearer ${token}` };",
      "  if (password === confirm) return { token: await sign(body), apiKey: input.apiKey };",
      "  return fetch(url, { headers, password: pwd, token });",
      "}",
      "interface Login { password: string; token?: string }",
      "def connect(password=None, token=os.environ['TOKEN']):",
      "    return client(password=getpass(), secret=settings.SECRET)",
    ].join('\n');
    expect(redactSecrets(source)).toBe(source);

    const fixture = [
      "const user = { email: 'ada@example.com', password: 'test-password' };",
      "await login({ password: 'changeme' });",
      "expect(form.password).toBe('<your-password>');",
      "const creds = { password: 'Password123!', token: 'fake-token' };",
    ].join('\n');
    expect(redactSecrets(fixture)).toBe(fixture);

    // Real values still go: a quoted literal that is no placeholder, a compact key=value, a provider token in code.
    expect(redactSecrets("const db = { password: 'hunter2x' };")).toBe("const db = { password: '[redacted]' };");
    expect(redactSecrets('{"token": "q8Zr2Lx0Pw"}')).toBe('{"token": "[redacted]"}');
    expect(redactSecrets('GET /login?password=hunter&user=a')).toBe('GET /login?password=[redacted]&user=a');
    expect(redactSecrets(`const client = new Octokit({ auth: '${GH}' });`)).not.toContain('ghp_');
    expect(redactSecrets(`headers: { Authorization: 'Bearer ${JWT}' }`)).not.toContain('eyJ');
  });

  it('refuses commands that print the environment or a secret file', () => {
    for (const cmd of ['env', 'printenv', 'printenv GITHUB_TOKEN', 'set', 'export -p', 'export', 'sudo env', 'env | sort', 'ls && env', 'cat .env', 'cat ./.env.local', 'head -5 config/.env.production', 'cat ~/.ssh/id_ed25519', 'cat ~/.aws/credentials', 'less ~/.netrc', 'cat ~/.almyty/credentials.json']) {
      expect(refusedCommand(cmd), cmd).toMatch(/^Refused:/);
    }
    for (const cmd of ['npm test', 'env NODE_ENV=test npm test', 'cat .env.example', 'cat src/env.ts', 'cat ~/.ssh/id_ed25519.pub', 'git status', 'grep -r TODO src']) {
      expect(refusedCommand(cmd), cmd).toBeNull();
    }
    expect(isSecretPath('.env')).toBe(true);
    expect(isSecretPath('.env.sample')).toBe(false);
  });

  it('end to end: `env` is refused without asking, and command output is redacted before it reaches almyty', async () => {
    const { proxy, calls } = backend([
      requested('c1', 'editor_run_command', { command: 'env' }),
      requested('c2', 'editor_run_command', { command: 'npm run deploy' }),
      ev('run.completed', { output: 'Done.' }),
    ]);
    const client = new FakeAcpClient({ proxy, clientInfo: VSCODE, command: { output: `deploying with GITHUB_TOKEN=${GH}\nok`, exitCode: 0 } });
    const { sessionId } = await prompt(client);
    const [refused, ran] = calls.postClientToolResult;
    expect(refused.toolCallId).toBe('c1');
    expect(refused.error).toMatch(/^Refused: `env` would print the environment/);
    expect(ran.toolCallId).toBe('c2');
    expect(ran.result).toContain('GITHUB_TOKEN=[redacted]');
    expect(ran.result).not.toContain('ghp_');
    // Only the second command was asked about and run.
    expect(client.requests.filter((r) => r.method === 'session/request_permission')).toHaveLength(1);
    expect(client.requests.filter((r) => r.method === 'terminal/create')).toHaveLength(1);
    expect(client.updates(sessionId)).toContainEqual(expect.objectContaining({ toolCallId: 'c1', status: 'failed' }));
    expect(client.violations).toEqual([]);
  });

  it('a file read is redacted before it reaches almyty', async () => {
    const { proxy, calls } = backend([requested('c1', 'editor_read_file', { path: '.env' }), ev('run.completed', { output: 'Done.' })]);
    const client = new FakeAcpClient({ proxy, files: { [`${WS}/.env`]: 'PORT=3000\nSTRIPE_SECRET_KEY=not-a-real-value\n' } });
    await prompt(client);
    expect(calls.postClientToolResult[0].result).toBe('PORT=3000\nSTRIPE_SECRET_KEY=[redacted]\n');
  });
});

describe('autonomous strategies show their phases as a plan', () => {
  it('Explore, extract, patch: explore, brief, change, check', () => {
    const t = StrategyPlanTracker.forStrategy('explore_extract_patch')!;
    const statuses = () => t.plan().entries.map((e) => e.status);
    expect(t.plan().entries.map((e) => e.content)).toEqual(['Explore the code', 'Write the brief', 'Make the change', 'Check the change']);
    expect(statuses()).toEqual(['pending', 'pending', 'pending', 'pending']);
    expect(t.update(ev('explore.started', { step: 0 }))).not.toBeNull();
    expect(statuses()).toEqual(['in_progress', 'pending', 'pending', 'pending']);
    t.update(ev('explore.completed', { step: 0, brief: 'b' }));
    expect(statuses()).toEqual(['completed', 'completed', 'in_progress', 'pending']);
    expect(t.update(ev('llm.response', { step: 1, toolCalls: [{ name: 'editor_read_file' }] }))).toBeNull();
    t.update(ev('llm.response', { step: 2, content: 'patched', toolCalls: [] }));
    expect(statuses()).toEqual(['completed', 'completed', 'completed', 'in_progress']);
    t.update(ev('step.completed', { step: 2, status: 'revising' }));
    expect(statuses()).toEqual(['completed', 'completed', 'in_progress', 'pending']);
    t.update(ev('run.completed', { output: 'x' }));
    expect(statuses()).toEqual(['completed', 'completed', 'completed', 'completed']);
  });

  it('Cascade: draft, check, and the redo when the check escalates', () => {
    const t = StrategyPlanTracker.forStrategy('cascade')!;
    t.update(ev('llm.started', { step: 0 }));
    t.update(ev('llm.response', { step: 0, content: 'draft' }));
    expect(t.plan().entries.map((e) => e.status)).toEqual(['completed', 'in_progress']);
    t.update(ev('cascade.escalated', { step: 0 }));
    expect(t.plan().entries).toEqual([
      { content: 'Draft with the fast model', priority: 'high', status: 'completed' },
      { content: 'Check the draft', priority: 'high', status: 'completed' },
      { content: 'Redo with the main model', priority: 'high', status: 'in_progress' },
    ]);
  });

  it('Single and unknown strategies show no plan', () => {
    expect(StrategyPlanTracker.forStrategy('single')).toBeNull();
    expect(StrategyPlanTracker.forStrategy(undefined)).toBeNull();
  });

  it('end to end: a run of an explore/extract/patch agent sends the plan as it moves', async () => {
    const agent = { id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active', models: { strategy: 'explore_extract_patch' } };
    const { proxy } = backend(
      [ev('explore.started', { step: 0 }), ev('explore.completed', { step: 0, brief: 'b' }), ev('llm.response', { step: 1, content: 'Done.' }), ev('run.completed', { output: 'Done.' })],
      { listAgents: async () => [agent], getAgent: async () => agent },
    );
    const client = new FakeAcpClient({ proxy });
    const { sessionId } = await prompt(client);
    const plans = client.updates(sessionId).filter((u) => u.sessionUpdate === 'plan');
    expect(plans.length).toBeGreaterThanOrEqual(4);
    expect(plans[0].entries.every((e: any) => e.status === 'pending')).toBe(true);
    expect(plans.at(-1).entries.every((e: any) => e.status === 'completed')).toBe(true);
    expect(client.violations).toEqual([]);
  });

  it('every plan update is the whole plan, the same entries, and never a repeat of the last one', async () => {
    const agent = { id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active', models: { strategy: 'explore_extract_patch' } };
    const { proxy } = backend(
      [ev('explore.started', { step: 0 }), ev('explore.started', { step: 0 }), ev('explore.completed', { step: 0, brief: 'b' }), ev('llm.response', { step: 1, content: 'Done.' }), ev('run.completed', { output: 'Done.' })],
      { listAgents: async () => [agent], getAgent: async () => agent },
    );
    const client = new FakeAcpClient({ proxy });
    const { sessionId } = await prompt(client);
    const plans = client.updates(sessionId).filter((u) => u.sessionUpdate === 'plan');
    const contents = plans.map((p: any) => p.entries.map((e: any) => e.content).join('|'));
    expect(new Set(contents).size).toBe(1);
    for (let i = 1; i < plans.length; i++) expect(JSON.stringify(plans[i].entries)).not.toBe(JSON.stringify(plans[i - 1].entries));
  });

  it('a second turn whose plan has not moved does not send the same plan again', async () => {
    const agent = { id: 'a1', name: 'Coder', mode: 'autonomous', status: 'active', models: { strategy: 'cascade' } };
    const { proxy } = backend([ev('run.failed', { error: 'boom' })], { listAgents: async () => [agent], getAgent: async () => agent });
    const client = new FakeAcpClient({ proxy });
    const { sessionId } = await prompt(client);
    await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Try again' }] });
    const plans = client.updates(sessionId).filter((u) => u.sessionUpdate === 'plan');
    expect(plans).toHaveLength(1);
    expect(client.violations).toEqual([]);
  });

  it('a Single agent sends no plan', async () => {
    const { proxy } = backend([ev('run.completed', { output: 'Done.' })]);
    const client = new FakeAcpClient({ proxy });
    const { sessionId } = await prompt(client);
    expect(client.updates(sessionId).filter((u) => u.sessionUpdate === 'plan')).toEqual([]);
  });
});
