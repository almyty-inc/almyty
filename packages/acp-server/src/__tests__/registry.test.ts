/**
 * What the ACP Registry needs of the server (github.com/agentclientprotocol/registry):
 * `initialize` answers without credentials and offers a `terminal` login,
 * requests that need almyty answer `auth_required` until there is one, and
 * a session works without an agent argument, since a registry entry has
 * fixed args.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { AlmytyAcpAgent, AUTH_REQUIRED, authMethods, pickAgent } from '../agent.js';
import { loginCommand } from '../login.js';
import type { AgentInfo } from '../proxy.js';

const ORDERS: AgentInfo = { id: 'a1', name: 'Orders', slug: 'orders', mode: 'autonomous', status: 'active' };
const DRAFT: AgentInfo = { id: 'a2', name: 'Draft Helper', mode: 'workflow', status: 'draft' };

function harness(connect: () => any, agentRef?: string) {
  const sent: any[] = [];
  const agent = new AlmytyAcpAgent({ connect, agentRef, send: (msg: any) => sent.push(msg) });
  const call = async (id: number, method: string, params: Record<string, unknown> = {}) => {
    await agent.handleMessage({ jsonrpc: '2.0', id, method, params } as any);
    return sent.find((m) => m.id === id);
  };
  return { call, sent };
}

describe('authMethods', () => {
  it('offers the terminal login the registry requires, with a name every client can parse', () => {
    const methods = authMethods();
    const terminal = methods.find((m) => m.type === 'terminal');
    expect(terminal).toMatchObject({ id: 'almyty_login', args: ['--login'] });
    for (const m of methods) expect(m.name).toEqual(expect.any(String));
    expect(methods.find((m) => m.type === 'env_var')).toMatchObject({ id: 'almyty_token', envVars: ['ALMYTY_TOKEN'] });
  });
});

describe('without credentials', () => {
  it('answers initialize without looking for them', async () => {
    let looked = 0;
    const h = harness(() => {
      looked++;
      return null;
    });
    const init = await h.call(1, 'initialize', { protocolVersion: 1 });
    expect(init.error).toBeUndefined();
    expect(init.result.authMethods.some((m: any) => m.type === 'terminal')).toBe(true);
    expect(init.result.agentInfo).toMatchObject({ name: 'almyty', version: expect.any(String) });
    expect(looked).toBe(0);
  });

  it('answers auth_required for a session, then serves once a login appears', async () => {
    let proxy: any = null;
    const h = harness(() => proxy);
    const denied = await h.call(1, 'session/new', { cwd: '/tmp' });
    expect(denied.error.code).toBe(AUTH_REQUIRED);

    proxy = { listAgents: async () => [ORDERS], getAgent: async () => ORDERS };
    const created = await h.call(2, 'session/new', { cwd: '/tmp' });
    expect(created.error).toBeUndefined();
    expect(created.result.sessionId).toEqual(expect.any(String));
  });

  it('turns a rejected token into auth_required', async () => {
    const proxy = {
      listAgents: async () => {
        throw Object.assign(new Error('GET /agents failed (401)'), { status: 401 });
      },
    };
    const h = harness(() => proxy);
    expect((await h.call(1, 'session/new', {})).error.code).toBe(AUTH_REQUIRED);
    expect((await h.call(2, 'authenticate', { methodId: 'almyty_token' })).error.code).toBe(AUTH_REQUIRED);
  });
});

describe('agent selection', () => {
  it('picks the agent named on the command line, by slug, name or id', () => {
    expect(pickAgent([DRAFT, ORDERS], 'orders').id).toBe('a1');
    expect(pickAgent([DRAFT, ORDERS], 'acme/draft-helper').id).toBe('a2');
    expect(pickAgent([DRAFT, ORDERS], 'a1').id).toBe('a1');
    expect(() => pickAgent([DRAFT, ORDERS], 'nope')).toThrow(/not found/);
  });

  it('without one, picks the first active agent in the newest-first list, else the first', () => {
    expect(pickAgent([DRAFT, ORDERS]).id).toBe('a1');
    expect(pickAgent([DRAFT]).id).toBe('a2');
    expect(() => pickAgent([])).toThrow(/no agents/);
  });

  it('offers the agents as a session option and switches the session to the one chosen', async () => {
    const proxy = {
      listAgents: async () => [DRAFT, ORDERS],
      getAgent: async (id: string) => (id === 'a1' ? ORDERS : DRAFT),
    };
    const h = harness(() => proxy);
    const created = await h.call(1, 'session/new', { cwd: '/tmp' });
    expect(created.result.configOptions).toEqual([
      expect.objectContaining({
        id: 'agent',
        type: 'select',
        currentValue: 'a1',
        options: [
          { value: 'a2', name: 'Draft Helper' },
          { value: 'a1', name: 'Orders' },
        ],
      }),
    ]);

    const sessionId = created.result.sessionId;
    const switched = await h.call(2, 'session/set_config_option', { sessionId, configId: 'agent', value: 'a2' });
    expect(switched.result.configOptions[0].currentValue).toBe('a2');
    const listed = await h.call(3, 'session/list');
    expect(listed.result.sessions).toEqual([
      { sessionId, cwd: expect.any(String), updatedAt: expect.any(String), _meta: { agentId: 'a2', mode: 'workflow' } },
    ]);

    const unknown = await h.call(4, 'session/set_config_option', { sessionId, configId: 'agent', value: 'zz' });
    expect(unknown.error.code).toBe(-32602);
  });
});

describe('--login', () => {
  it('runs the login of the installed @almyty/auth, passing its flags through', () => {
    const { command, args } = loginCommand(['--no-browser']);
    expect(command).toBe(process.execPath);
    const [script, ...rest] = args;
    expect(rest).toEqual(['login', '--no-browser']);
    expect(existsSync(script)).toBe(true);
    const pkg = JSON.parse(readFileSync(join(dirname(script), '..', 'package.json'), 'utf8'));
    expect(pkg.name).toBe('@almyty/auth');
  });
});
