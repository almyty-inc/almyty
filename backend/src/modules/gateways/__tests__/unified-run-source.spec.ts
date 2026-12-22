import { membershipFixture } from '../../../test/execution-access.fixture';
/**
 * Runs started through the unified agent endpoint (`/:org/:agent/...`)
 * record where they came from: @almyty/chat says so with
 * `x-almyty-source: chat_cli`, and its runs had `source: null`, so the run
 * page could not say "Started from: almyty chat". Driven through
 * UnifiedAgentHelper.handleAgentRequest, the entry point the controller uses.
 */
import * as crypto from 'crypto';

import { UnifiedAgentHelper } from '../unified-agent.helper';
import { Agent, AgentStatus } from '../../../entities/agent.entity';
import { Organization } from '../../../entities/organization.entity';
import { claimedRunSource, requestRunMetadata } from '../../agents/run-source';

const RAW_KEY = 'ak_test_key';
const KEY_HASH = crypto.createHash('sha256').update(RAW_KEY).digest('hex');

function makeAgent(mode: 'workflow' | 'autonomous'): Agent {
  return Object.assign(new Agent(), {
    id: 'agent-1',
    name: 'Support',
    organizationId: 'org-1',
    status: AgentStatus.ACTIVE,
    mode,
  });
}

const org = Object.assign(new Organization(), { id: 'org-1', slug: 'acme' });

function fakeRes() {
  const res: any = {
    status: () => res,
    json: (body: any) => { res.body = body; return res; },
    setHeader: () => res,
    flushHeaders: () => res,
    write: () => true,
    end: () => res,
  };
  return res;
}

function fakeReq(path: string, headers: Record<string, string>) {
  return { method: 'POST', path, headers: { authorization: `Bearer ${RAW_KEY}`, ...headers }, on: jest.fn(), query: {} } as any;
}

function build() {
  const apiKeyRepo = {
    findOne: jest.fn(async ({ where, relations }: any) =>
      where.keyHash === KEY_HASH && where.organizationId === 'org-1'
        ? {
            id: 'key-1',
            userId: 'user-1',
            organizationId: 'org-1',
            isActive: true,
            ...(relations?.user
              ? { user: { id: 'user-1', isActive: true, organizationMemberships: [{ userId: 'user-1', organizationId: 'org-1', isActive: true, inviteAccepted: true }] } }
              : {}),
          }
        : null,
    ),
  };
  const engine = { execute: jest.fn(async () => ({ id: 'exec-1', status: 'completed', output: 'ok' })) };
  const runtime = {
    startRun: jest.fn(async () => ({ id: 'run-1', status: 'queued' })),
    executionAccess: membershipFixture().executionAccess,
  };
  const helper = new UnifiedAgentHelper(
    { manager: { getRepository: () => ({ find: async () => [] }) } } as any,
    apiKeyRepo as any,
    engine as any,
    runtime as any,
    { verify: jest.fn(() => { throw new Error('not a jwt'); }) } as any,
  );
  return { helper, engine, runtime };
}

describe('the source of a run started through the unified endpoint', () => {
  const chat = { 'x-almyty-source': 'chat_cli', 'user-agent': 'node' };

  it('an autonomous run from @almyty/chat is a chat_cli run', async () => {
    const { helper, runtime } = build();
    await helper.handleAgentRequest(makeAgent('autonomous'), org, fakeReq('/acme/support/runs', chat), fakeRes(), { input: 'hi' });
    expect((runtime.startRun.mock.calls[0] as any[])[4].metadata).toMatchObject({ source: 'chat_cli' });
  });

  it('so is an autonomous invoke and a workflow invoke', async () => {
    const { helper, runtime, engine } = build();
    await helper.handleAgentRequest(makeAgent('autonomous'), org, fakeReq('/acme/support/invoke', chat), fakeRes(), { input: 'hi' });
    expect((runtime.startRun.mock.calls[0] as any[])[4].metadata).toMatchObject({ source: 'chat_cli' });
    await helper.handleAgentRequest(makeAgent('workflow'), org, fakeReq('/acme/support/invoke', chat), fakeRes(), { input: { message: 'hi' } });
    expect((engine.execute.mock.calls[0] as any[])[3].metadata).toMatchObject({ source: 'chat_cli' });
  });

  it('and a streamed workflow run', async () => {
    const { helper, engine } = build();
    const res = fakeRes();
    res.req = fakeReq('/acme/support/stream', chat);
    await helper.handleAgentRequest(makeAgent('workflow'), org, res.req, res, { input: { message: 'hi' } });
    expect((engine.execute.mock.calls[0] as any[])[3].metadata).toMatchObject({ source: 'chat_cli' });
  });

  it('a request that claims nothing, or something no client may claim, is an api run', async () => {
    const { helper, runtime } = build();
    await helper.handleAgentRequest(makeAgent('autonomous'), org, fakeReq('/acme/support/runs', {}), fakeRes(), { input: 'hi' });
    await helper.handleAgentRequest(makeAgent('autonomous'), org, fakeReq('/acme/support/runs', { 'x-almyty-source': 'schedule' }), fakeRes(), { input: 'hi' });
    expect(runtime.startRun.mock.calls.map((c: any[]) => c[4].metadata.source)).toEqual(['api', 'api']);
  });

  it('claimedRunSource takes only the sources a client may claim', () => {
    expect(claimedRunSource({ 'x-almyty-source': 'CHAT_CLI' })).toBe('chat_cli');
    expect(claimedRunSource({ 'x-almyty-source': 'always_on' })).toBeNull();
    expect(claimedRunSource(undefined)).toBeNull();
    expect(requestRunMetadata({ 'user-agent': 'opencode/1.0' }, 'api')).toEqual({ source: 'api', client: { name: 'OpenCode', userAgent: 'opencode/1.0' } });
  });
});
