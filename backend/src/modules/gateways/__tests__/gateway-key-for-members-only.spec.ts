import { GatewayAuthController } from '../gateway-auth.controller';

/**
 * A key for a gateway that ignores keys is a key that never works: a
 * members-only MCP gateway admits signed-in members only, and answered every
 * key with "Sign in to almyty". Issuing one is refused, with the reason.
 */
describe('POST /gateways/:id/auth/api-keys', () => {
  const req = { user: { currentOrganizationId: 'org-1', sub: 'u1' } };
  const make = (gateway: Record<string, any>) => {
    const auth = { generateApiKey: jest.fn(async () => ({ id: 'k1', name: 'n', key: 'gw_x', keyPrefix: 'gw_', scopes: [] })) };
    const gateways = { getGateway: jest.fn(async () => ({ id: 'g1', name: 'Pets', type: 'mcp', ...gateway })) };
    return { controller: new GatewayAuthController(auth as any, gateways as any), auth };
  };
  const GW = '0a9e2b7c-0000-4000-8000-0000000000a1';

  it.each(['org', 'team', 'private'])('refuses a key for a %s (members-only) gateway', async (accessScope) => {
    const { controller, auth } = make({ accessScope });
    await expect(controller.generateGatewayApiKey(GW, { name: 'k' }, req)).rejects.toMatchObject({
      status: 400,
      response: { message: expect.stringContaining('signed-in members') },
    });
    expect(auth.generateApiKey).not.toHaveBeenCalled();
  });

  it('refuses a key for an open gateway, which takes none', async () => {
    const { controller } = make({ accessScope: 'external_open' });
    await expect(controller.generateGatewayApiKey(GW, { name: 'k' }, req)).rejects.toMatchObject({
      response: { message: expect.stringContaining('open to everyone') },
    });
  });

  it('issues a key for a protected gateway, which checks keys', async () => {
    const { controller, auth } = make({ accessScope: 'external_protected' });
    const result = await controller.generateGatewayApiKey(GW, { name: 'k' }, req);
    expect(result.data.key).toBe('gw_x');
    expect(auth.generateApiKey).toHaveBeenCalled();
  });
});
