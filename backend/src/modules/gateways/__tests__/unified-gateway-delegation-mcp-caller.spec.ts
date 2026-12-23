import { UnifiedGatewayDelegation } from '../unified-gateway-delegation.helper';
import { Gateway, GatewayType } from '../../../entities/gateway.entity';
import { Organization } from '../../../entities/organization.entity';
import { refusingQueryBuilder } from './recording-query-builder';

/**
 * A tenant MCP gateway reached through the unified endpoint hands the MCP
 * server the caller its own auth identified, as UTCP does.
 *
 * It used to pass null. tools/call and tools/get then ran as nobody, so a
 * private gateway -- which only its owner can reach -- could not run its
 * owner's private tools, and every call went unattributed. With no user
 * identified the caller stays nobody, and private tools stay refused.
 */
describe('UnifiedGatewayDelegation — MCP caller on tenant gateways', () => {
  const organization = { id: 'org-1', slug: 'acme' } as Organization;
  const gateway = (visibility: 'org' | 'private') =>
    ({
      id: 'gw-mcp-1',
      type: GatewayType.MCP,
      organizationId: 'org-1',
      isSystem: false,
      visibility,
      ownerUserId: visibility === 'private' ? 'u-owner' : null,
      configuration: {},
    } as unknown as Gateway);

  const makeRes = () => {
    const res: any = { statusCode: 200, setHeader: jest.fn(), end: jest.fn() };
    res.status = jest.fn().mockImplementation((code: number) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  const build = (auth: Record<string, unknown> | null) => {
    const mcpService = {
      handleJsonRpc: jest.fn(),
      handleJsonRpcMessage: jest.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: {} }),
    };
    const delegation = new UnifiedGatewayDelegation(
      { findOne: jest.fn() } as any,
      {
        // MCP bumps its counters inside McpService; the delegation writes
        // nothing to the gateways table on this path.
        createQueryBuilder: refusingQueryBuilder('MCP counters belong to McpService'),
      } as any,
      mcpService as any,
      {} as any,
      { validateAccessToken: jest.fn() } as any,
      {} as any,
      { resolveAndAuthenticate: jest.fn().mockResolvedValue({ auth }) } as any,
      {} as any,
      {} as any,
      { get: jest.fn().mockReturnValue(null) } as any,
      { check: jest.fn().mockResolvedValue({ limited: false }) } as any,
      { getAdapter: jest.fn(), handleInboundMessage: jest.fn() } as any,
    );
    return { delegation, mcpService };
  };

  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: {} } };
  const req = { method: 'POST', path: '/acme/mcp', headers: {} } as any;

  it('passes the user the gateway key or token belongs to', async () => {
    const { delegation, mcpService } = build({ isValid: true, userId: 'u-owner' });

    await delegation.handleGatewayRequest(organization, gateway('private'), 'acme', 'mcp', req, makeRes(), body);

    expect(mcpService.handleJsonRpcMessage).toHaveBeenCalledWith(body, 'org-1', 'u-owner', 'gw-mcp-1', expect.objectContaining({ version: expect.any(String) }));
  });

  it('passes the identified user on an org gateway too', async () => {
    const { delegation, mcpService } = build({ isValid: true, userId: 'u-member' });

    await delegation.handleGatewayRequest(organization, gateway('org'), 'acme', 'mcp', req, makeRes(), body);

    expect(mcpService.handleJsonRpcMessage).toHaveBeenCalledWith(body, 'org-1', 'u-member', 'gw-mcp-1', expect.objectContaining({ version: expect.any(String) }));
  });

  it('passes no user when the credential names none (fails closed on private tools)', async () => {
    const { delegation, mcpService } = build({ isValid: true });

    await delegation.handleGatewayRequest(organization, gateway('org'), 'acme', 'mcp', req, makeRes(), body);

    expect(mcpService.handleJsonRpcMessage).toHaveBeenCalledWith(body, 'org-1', undefined, 'gw-mcp-1', expect.objectContaining({ version: expect.any(String) }));
  });
});

describe('UnifiedGatewayDelegation — the system gateway names the OAuth client', () => {
  const organization = { id: 'org-1', slug: 'acme' } as Organization;
  const systemGateway = {
    id: 'gw-system',
    type: GatewayType.MCP,
    organizationId: 'org-1',
    isSystem: true,
    configuration: {},
  } as unknown as Gateway;
  const res: any = { setHeader: jest.fn(), end: jest.fn() };
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);

  const build = (auth: Record<string, unknown> | null, validation: Record<string, unknown> = { valid: false }) => {
    const almyty = { handleJsonRpc: jest.fn().mockResolvedValue({ jsonrpc: '2.0', id: 1, result: {} }) };
    const delegation = new UnifiedGatewayDelegation(
      { findOne: jest.fn() } as any,
      { createQueryBuilder: refusingQueryBuilder('no counters here') } as any,
      { handleJsonRpcMessage: jest.fn() } as any,
      almyty as any,
      { validateAccessToken: jest.fn().mockResolvedValue(validation) } as any,
      {} as any,
      { resolveAndAuthenticate: jest.fn().mockResolvedValue({ auth }) } as any,
      {} as any,
      {} as any,
      { get: jest.fn().mockReturnValue(null) } as any,
      { check: jest.fn().mockResolvedValue({ limited: false }) } as any,
      { getAdapter: jest.fn(), handleInboundMessage: jest.fn() } as any,
    );
    return { delegation, almyty };
  };
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'invoke_agent', arguments: {} } };
  const post = (headers: Record<string, string> = {}) => ({ method: 'POST', path: '/acme/almyty', headers }) as any;

  it('passes the client id the gateway auth found on the token', async () => {
    const { delegation, almyty } = build({ isValid: true, userId: 'u-1', scopes: ['mcp:*'], metadata: { authMethod: 'oauth2', clientId: 'client-cc' } });
    await delegation.handleGatewayRequest(organization, systemGateway, 'acme', 'almyty', post(), res, body);
    expect(almyty.handleJsonRpc).toHaveBeenCalledWith(body, 'org-1', 'u-1', expect.any(Object), { oauthClientId: 'client-cc' });
  });

  it('falls back to the token lookup when the gateway auth named no user', async () => {
    const { delegation, almyty } = build({ isValid: true }, { valid: true, userId: 'u-2', clientId: 'client-oc' });
    await delegation.handleGatewayRequest(organization, systemGateway, 'acme', 'almyty', post({ authorization: 'Bearer mcp_at_x' }), res, body);
    expect(almyty.handleJsonRpc).toHaveBeenCalledWith(body, 'org-1', 'u-2', expect.any(Object), { oauthClientId: 'client-oc' });
  });

  it('passes no client for a session or API key', async () => {
    const { delegation, almyty } = build({ isValid: true, userId: 'u-3', metadata: { authMethod: 'api_key' } });
    await delegation.handleGatewayRequest(organization, systemGateway, 'acme', 'almyty', post(), res, body);
    expect(almyty.handleJsonRpc).toHaveBeenCalledWith(body, 'org-1', 'u-3', expect.any(Object), { oauthClientId: undefined });
  });
});
