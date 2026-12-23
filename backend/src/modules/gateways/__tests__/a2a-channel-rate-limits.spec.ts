import { A2AAgentCardService } from '../../a2a/a2a-agent-card.service';
import { Agent, AgentStatus } from '../../../entities/agent.entity';
import { Gateway, GatewayStatus, GatewayType } from '../../../entities/gateway.entity';
import { Organization } from '../../../entities/organization.entity';
import { ChannelType } from '../../../entities/agent-channel.entity';
import { fakeRepository } from '../../../test/fake-repository';
import { FakeRedisWithWindows } from '../../../test/fake-redis-windows';
import { rateLimitFor } from '../../agent-channels/channel-publish';
import { GatewayRateLimitService } from '../gateway-rate-limit.service';
import { UnifiedGatewayDelegation } from '../unified-gateway-delegation.helper';

/**
 * An A2A channel's limits are each caller's own. Filming a purchasing agent
 * built on the official a2a-sdk against an A2A channel at the default
 * limits (120 an hour) hit a 429 SURFACE_RATE_LIMITED on the third request
 * of the minute: the channel was given requestsPerMinute = ceil(120 / 60)
 * = 2 for every caller together, and the public agent card fetch counted.
 */
describe('A2A channel rate limits are per caller', () => {
  const ORG = 'org-1';
  const organization = Object.assign(new Organization(), { id: ORG, slug: 'northwind', name: 'Northwind' });
  const agent = Object.assign(new Agent(), {
    id: 'agent-1',
    name: 'Quotes',
    description: 'Quotes',
    organizationId: ORG,
    status: AgentStatus.ACTIVE,
    visibility: 'org',
    teamId: null,
    createdBy: 'owner-1',
    toolIds: [],
  });

  const gatewayWith = (rateLimitConfig: any): Gateway =>
    Object.assign(new Gateway(), {
      id: 'gw-a2a',
      organizationId: ORG,
      type: GatewayType.A2A,
      status: GatewayStatus.ACTIVE,
      agentId: 'agent-1',
      visibility: 'org',
      teamId: null,
      ownerUserId: null,
      endpoint: '/quotes',
      name: 'Quotes (A2A)',
      authConfigs: [],
      configuration: {},
      rateLimitConfig,
    });

  let delegation: UnifiedGatewayDelegation;
  let a2aServer: { handleJsonRpc: jest.Mock };

  beforeEach(() => {
    const counterBump: any = { update: () => counterBump, set: () => counterBump, where: () => counterBump, execute: async () => ({ affected: 1 }) };
    a2aServer = { handleJsonRpc: jest.fn(async (_g: any, _r: any, _b: any, res: any) => res.json({ ok: true })) };
    const resolver = {
      resolveAndAuthenticate: jest.fn(async (_o: string, _p: string, req: any) => ({ auth: { isValid: true, metadata: { keyId: req.__key } } })),
    };
    delegation = new UnifiedGatewayDelegation(
      fakeRepository<Agent>({ seed: [agent], make: () => new Agent() }) as any,
      { createQueryBuilder: () => counterBump } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      resolver as any,
      a2aServer as any,
      new A2AAgentCardService(),
      { get: () => 'https://api.example.com' } as any,
      new GatewayRateLimitService(new FakeRedisWithWindows() as any),
      {} as any,
    );
  });

  const call = (gw: Gateway, opts: { method?: string; rpc?: string; key?: string; ip?: string; action?: string } = {}) => {
    const res: any = { statusCode: 200, body: undefined };
    res.json = jest.fn((b: any) => (res.body = b));
    res.setHeader = jest.fn();
    res.status = jest.fn((s: number) => ((res.statusCode = s), res));
    const method = opts.method ?? 'POST';
    const action = opts.action ?? '';
    const req: any = {
      method,
      path: `/northwind/quotes${action ? `/${action}` : ''}`,
      protocol: 'https',
      get: () => 'api.example.com',
      headers: { 'x-forwarded-for': opts.ip ?? '203.0.113.7' },
      query: {},
      __key: opts.key ?? 'key-a',
    };
    const body = method === 'POST' ? { jsonrpc: '2.0', id: 1, method: opts.rpc ?? 'SendMessage', params: { message: { parts: [{ text: 'quote?' }] } } } : undefined;
    return delegation.handleGatewayRequest(organization, gw, 'northwind', 'quotes', req, res, body).then(
      () => ({ status: res.statusCode, code: null as string | null }),
      (e: any) => ({ status: e.getStatus?.() ?? 500, code: (e.getResponse?.() as any)?.code ?? null }),
    );
  };

  const defaults = rateLimitFor({ perUserRateLimit: 120, perIpRateLimit: 120 }, ChannelType.A2A);
  // What a channel published before this change still carries.
  const legacy = { enabled: true, requestsPerHour: 120, requestsPerMinute: 2, perVisitorPerHour: 120, perIpPerHour: 120 };

  it.each([['as published now', defaults], ['as published before (a surface ceiling stored)', legacy]])(
    'a caller fetches the card and sends several messages in one minute, %s',
    async (_label, config) => {
      const gw = gatewayWith(config);
      for (let i = 0; i < 5; i++) {
        expect(await call(gw, { method: 'GET', action: '.well-known/agent-card.json' })).toMatchObject({ status: 200 });
      }
      for (let i = 0; i < 6; i++) expect(await call(gw)).toMatchObject({ status: 200 });
      for (let i = 0; i < 20; i++) expect(await call(gw, { rpc: 'GetTask' })).toMatchObject({ status: 200 });
      expect(a2aServer.handleJsonRpc).toHaveBeenCalledTimes(26);
    },
  );

  it('one caller over its own burst is refused; another caller is not', async () => {
    const gw = gatewayWith(rateLimitFor({ perUserRateLimit: 10, perIpRateLimit: 1000 }, ChannelType.A2A));
    // A burst of max(3, 10 / 5) = 3 a minute for each caller.
    for (let i = 0; i < 3; i++) expect(await call(gw, { key: 'key-a' })).toMatchObject({ status: 200 });
    expect(await call(gw, { key: 'key-a' })).toEqual({ status: 429, code: 'VISITOR_RATE_LIMITED' });
    expect(await call(gw, { key: 'key-b', ip: '198.51.100.9' })).toMatchObject({ status: 200 });
    // Polling the task does not count against the run share, and is still allowed.
    expect(await call(gw, { key: 'key-a', rpc: 'GetTask' })).toMatchObject({ status: 200 });
  });

  it('card fetches have their own loose bound per address', async () => {
    const gw = gatewayWith(defaults);
    let last: any;
    for (let i = 0; i < 61; i++) last = await call(gw, { method: 'GET', action: '.well-known/agent-card.json' });
    expect(last).toEqual({ status: 429, code: 'VISITOR_RATE_LIMITED' });
    // The run budget was not touched by them.
    expect(await call(gw)).toMatchObject({ status: 200 });
  });
});
