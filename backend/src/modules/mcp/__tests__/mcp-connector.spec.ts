/**
 * The connector: `/mcp` as one MCP URL for every organization, with an
 * org-agnostic authorization server. The end-to-end flow over real HTTP is
 * src/test/integration/mcp-connector-oauth.integration.spec.ts; these pin
 * the pieces without a database.
 */
import { HttpException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import {
  authorizationServerMetadata,
  connectorAuthorizationServerMetadata,
  connectorProtectedResourceMetadata,
  connectorWwwAuthenticate,
} from '../controllers/mcp-oauth-metadata';
import { McpConnectorOAuthController } from '../controllers/mcp-connector-oauth.controller';
import { McpConnectorAuthService, oauthBearerOf } from '../services/mcp-connector-auth.service';
import { McpRootAuthGuard } from '../mcp-root-auth.guard';
import { findConnectorClient, findGatewayClient } from '../services/mcp-oauth-helpers.helper';

const BASE = 'https://api.example';

function context(req: any) {
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    getHandler: () => () => undefined,
    getClass: () => class {},
  } as any;
}

function connectorService(overrides: Partial<Record<string, any>> = {}) {
  const config = { get: (key: string) => (key === 'BASE_URL' ? BASE : undefined) } as any;
  const tokens = { validateAccessToken: jest.fn(), ...overrides.tokens };
  const resolver = { resolveAndAuthenticate: jest.fn(), ...overrides.resolver };
  const gateways = { findOne: jest.fn(), ...overrides.gateways };
  const moduleRef = { get: jest.fn(), ...overrides.moduleRef };
  const service = new McpConnectorAuthService(config, tokens as any, resolver as any, gateways as any, moduleRef as any);
  return { service, tokens, resolver, gateways, moduleRef };
}

describe('connector discovery documents', () => {
  it('names /mcp as the resource and the API origin as its authorization server', () => {
    expect(connectorProtectedResourceMetadata(BASE)).toMatchObject({
      resource: `${BASE}/mcp`,
      authorization_servers: [BASE],
      bearer_methods_supported: ['header'],
    });
  });

  it('advertises the same capabilities a gateway does, at /oauth/*', () => {
    const connector = connectorAuthorizationServerMetadata(BASE);
    const gateway = authorizationServerMetadata(BASE, 'acme', 'almyty', null);
    expect(connector).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      revocation_endpoint: `${BASE}/oauth/revoke`,
    });
    for (const key of [
      'response_types_supported',
      'grant_types_supported',
      'token_endpoint_auth_methods_supported',
      'code_challenge_methods_supported',
      'scopes_supported',
      'client_id_metadata_document_supported',
      'authorization_response_iss_parameter_supported',
    ]) {
      expect(connector[key]).toEqual(gateway[key]);
    }
  });

  it('the /mcp challenge points at the path-inserted metadata, with invalid_token only when asked', () => {
    expect(connectorWwwAuthenticate(BASE)).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    expect(connectorWwwAuthenticate(BASE, 'invalid_token')).toMatch(/, error="invalid_token"$/);
  });

  it('the controller serves both documents', () => {
    const { service } = connectorService();
    const controller = new McpConnectorOAuthController({} as any, service, {} as any, {} as any);
    expect(controller.protectedResourceMetadata()).toEqual(connectorProtectedResourceMetadata(BASE));
    expect(controller.authorizationServerMetadata()).toEqual(connectorAuthorizationServerMetadata(BASE));
  });
});

describe('McpRootAuthGuard on /mcp', () => {
  function guard(connector: Partial<McpConnectorAuthService>, session: () => any) {
    const g = new McpRootAuthGuard(new Reflector(), connector as any);
    (g as any).session = { canActivate: session };
    (g as any).roles = { canActivate: () => true };
    return g;
  }

  it('turns a refused session into a 401 carrying the resource metadata challenge', async () => {
    const { service } = connectorService();
    const g = guard(service, () => {
      throw new UnauthorizedException('API key is required');
    });
    const err: any = await g.canActivate(context({ headers: {} })).catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.wwwAuthenticate).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('adds invalid_token when a credential was sent and refused', async () => {
    const { service } = connectorService();
    const g = guard(service, () => {
      throw new UnauthorizedException();
    });
    const err: any = await g.canActivate(context({ headers: { authorization: 'Bearer junk' } })).catch((e) => e);
    expect(err.wwwAuthenticate).toContain('error="invalid_token"');
  });

  it('leaves sessions and API keys to JwtAuthGuard and RolesGuard', async () => {
    const authenticate = jest.fn();
    const session = jest.fn().mockResolvedValue(true);
    const g = guard({ authenticate } as any, session);
    const roles = jest.fn().mockReturnValue(true);
    (g as any).roles = { canActivate: roles };
    await expect(g.canActivate(context({ headers: { authorization: `Bearer almyty_${'a'.repeat(64)}` } }))).resolves.toBe(true);
    expect(session).toHaveBeenCalled();
    expect(roles).toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('hands an MCP OAuth token to the connector and skips the session guard', async () => {
    const identity = { organizationId: 'org-a', userId: 'u1' };
    const authenticate = jest.fn().mockResolvedValue(identity);
    const session = jest.fn();
    const g = guard({ authenticate } as any, session);
    const req: any = { headers: { authorization: 'Bearer almyty_at_abc' } };
    await expect(g.canActivate(context(req))).resolves.toBe(true);
    expect(req.mcpConnector).toBe(identity);
    expect(session).not.toHaveBeenCalled();
  });

  it('only an almyty_at_ bearer is an OAuth token (API keys are hex)', () => {
    expect(oauthBearerOf({ headers: { authorization: 'Bearer almyty_at_x' } })).toBe('almyty_at_x');
    expect(oauthBearerOf({ headers: { authorization: `Bearer almyty_${'f'.repeat(64)}` } })).toBeNull();
    expect(oauthBearerOf({ headers: {} })).toBeNull();
  });
});

describe('McpConnectorAuthService.authenticate', () => {
  const systemGateway = { id: 'gw-a', organizationId: 'org-a', isSystem: true, type: 'mcp' };

  it('refuses a token issued for a gateway URL: its audience is not /mcp', async () => {
    const { service, resolver } = connectorService({
      tokens: {
        validateAccessToken: jest.fn().mockResolvedValue({
          valid: true, organizationId: 'org-a', gatewayId: 'gw-a', userId: 'u1', resource: `${BASE}/acme/almyty`,
        }),
      },
    });
    const err: any = await service.authenticate('almyty_at_x', {}).catch((e) => e);
    expect(err.getStatus()).toBe(401);
    expect(err.wwwAuthenticate).toContain('error="invalid_token"');
    expect(resolver.resolveAndAuthenticate).not.toHaveBeenCalled();
  });

  it("checks the token through the token's own organization's system gateway, never another", async () => {
    const resolveAndAuthenticate = jest.fn().mockResolvedValue({
      organization: { id: 'org-a' },
      gateway: systemGateway,
      auth: { isValid: true, userId: 'u1', scopes: ['mcp:*'], metadata: { authMethod: 'oauth2' } },
    });
    const { service } = connectorService({
      tokens: {
        validateAccessToken: jest.fn().mockResolvedValue({
          valid: true, organizationId: 'org-a', gatewayId: 'gw-a', userId: 'u1', resource: `${BASE}/mcp`,
        }),
      },
      resolver: { resolveAndAuthenticate },
    });
    const identity = await service.authenticate('almyty_at_x', { headers: {} });
    expect(resolveAndAuthenticate).toHaveBeenCalledWith('org-a', '/almyty', { headers: {} });
    expect(identity).toMatchObject({ organizationId: 'org-a', userId: 'u1' });
  });

  it('refuses when the gateway that answers is not the one the token was issued on', async () => {
    const { service } = connectorService({
      tokens: {
        validateAccessToken: jest.fn().mockResolvedValue({
          valid: true, organizationId: 'org-a', gatewayId: 'gw-other', userId: 'u1', resource: `${BASE}/mcp`,
        }),
      },
      resolver: {
        resolveAndAuthenticate: jest.fn().mockResolvedValue({ gateway: systemGateway, auth: { isValid: true, userId: 'u1' } }),
      },
    });
    await expect(service.authenticate('almyty_at_x', {})).rejects.toBeInstanceOf(HttpException);
  });

  it("turns the system gateway's 401 into the /mcp challenge", async () => {
    const refused: any = new HttpException({ message: 'not a member' }, 401);
    refused.wwwAuthenticate = 'Bearer resource_metadata="gateway"';
    const { service } = connectorService({
      tokens: {
        validateAccessToken: jest.fn().mockResolvedValue({
          valid: true, organizationId: 'org-a', gatewayId: 'gw-a', userId: 'u1', resource: `${BASE}/mcp`,
        }),
      },
      resolver: { resolveAndAuthenticate: jest.fn().mockRejectedValue(refused) },
    });
    const err: any = await service.authenticate('almyty_at_x', {}).catch((e) => e);
    expect(err.getStatus()).toBe(401);
    expect(err.wwwAuthenticate).toContain('/.well-known/oauth-protected-resource/mcp');
  });
});

describe('connector authorization endpoints', () => {
  function controller(oauth: Record<string, any> = {}) {
    const { service, gateways, moduleRef } = connectorService();
    const c = new McpConnectorOAuthController(oauth as any, service, {} as any, {} as any);
    return { c, gateways, moduleRef };
  }
  const body = {
    response_type: 'code',
    client_id: 'mcp_client_x',
    redirect_uri: 'https://claude.example/cb',
    code_challenge: 'c',
    code_challenge_method: 'S256',
  };

  it('refuses an approval for an organization the user is not a member of', async () => {
    const createAuthorizationCode = jest.fn();
    const { c } = controller({ createAuthorizationCode });
    const err: any = await c
      .authorizePost({ ...body, organization_id: 'org-b' }, { user: { id: 'u1', organizations: [{ id: 'org-a' }] } })
      .catch((e) => e);
    expect(err.getStatus()).toBe(403);
    expect(createAuthorizationCode).not.toHaveBeenCalled();
  });

  it("issues the code on the chosen organization's system gateway, bound to /mcp", async () => {
    const createAuthorizationCode = jest.fn().mockResolvedValue('code-1');
    const { c, gateways } = controller({ createAuthorizationCode });
    gateways.findOne.mockResolvedValue({ id: 'gw-a', status: 'active' });
    const res = await c.authorizePost(
      { ...body, organization_id: 'org-a', state: 's' },
      { user: { id: 'u1', organizations: [{ id: 'org-a' }] } },
    );
    expect(res).toEqual({ code: 'code-1', state: 's', iss: BASE });
    expect(createAuthorizationCode).toHaveBeenCalledWith(
      'mcp_client_x',
      'u1',
      'gw-a',
      'org-a',
      expect.objectContaining({ resource: `${BASE}/mcp`, connectorClient: true }),
    );
  });

  it('makes the system gateway when the organization has none', async () => {
    const createAuthorizationCode = jest.fn().mockResolvedValue('code-1');
    const ensureSystemGateway = jest.fn().mockResolvedValue({ id: 'gw-new' });
    const { c, gateways, moduleRef } = controller({ createAuthorizationCode });
    gateways.findOne.mockResolvedValue(null);
    moduleRef.get.mockReturnValue({ ensureSystemGateway });
    await c.authorizePost({ ...body, organization_id: 'org-a' }, { user: { id: 'u1', organizations: [{ id: 'org-a' }] } });
    expect(ensureSystemGateway).toHaveBeenCalledWith('org-a');
    expect(createAuthorizationCode.mock.calls[0][2]).toBe('gw-new');
  });

  it('refuses a resource that is not /mcp (RFC 8707 invalid_target)', async () => {
    const { c } = controller({ createAuthorizationCode: jest.fn() });
    const err: any = await c
      .authorizePost(
        { ...body, organization_id: 'org-a', resource: `${BASE}/acme/almyty` },
        { user: { id: 'u1', organizations: [{ id: 'org-a' }] } },
      )
      .catch((e) => e);
    expect(err.getResponse()).toMatchObject({ error: 'invalid_target' });
  });

  it('exchanges and refreshes by the /mcp resource, not by a gateway', async () => {
    const exchangeCode = jest.fn().mockResolvedValue({});
    const refreshToken = jest.fn().mockResolvedValue({});
    const { c } = controller({ exchangeCode, refreshToken });
    await c.token({ grant_type: 'authorization_code', code: 'x', redirect_uri: 'r', code_verifier: 'v', client_id: 'c' });
    expect(exchangeCode.mock.calls[0][7]).toBe(`${BASE}/mcp`);
    await c.token({ grant_type: 'refresh_token', refresh_token: 'r', client_id: 'c' });
    expect(refreshToken.mock.calls[0][4]).toBe(`${BASE}/mcp`);
  });
});

describe('connector and gateway clients never stand in for each other', () => {
  it('a connector lookup asks for a client with no gateway and no organization', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    await findConnectorClient({ findOne } as any, 'mcp_client_x');
    const where = findOne.mock.calls[0][0].where;
    expect(where.clientId).toBe('mcp_client_x');
    expect(where.gatewayId).toBeDefined();
    expect(where.gatewayId).not.toBe('gw-a');
    expect(where.isMetadataDocument).toBe(false);
  });

  it('a gateway lookup still matches on the gateway id', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    await findGatewayClient({ findOne } as any, 'mcp_client_x', 'gw-a');
    expect(findOne.mock.calls[0][0].where).toEqual({ clientId: 'mcp_client_x', gatewayId: 'gw-a', isActive: true });
  });
});
