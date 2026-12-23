import { Test, TestingModule } from '@nestjs/testing';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { AlmytyMcpService } from './almyty-mcp.service';
import { McpRootAuthGuard } from './mcp-root-auth.guard';
import { getProtocolContext } from '../../common/interceptors/protocol-context';

describe('McpController', () => {
  let controller: McpController;
  let mcpService: { handleJsonRpcMessage: jest.Mock; healthCheck: jest.Mock };
  let almytyMcpService: { handleJsonRpc: jest.Mock };

  const makeRes = () => {
    const res: any = { statusCode: 200 };
    res.status = jest.fn().mockImplementation((code: number) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn().mockReturnValue(res);
    res.end = jest.fn().mockReturnValue(res);
    res.setHeader = jest.fn();
    return res;
  };

  const request = (headers: Record<string, string> = {}, user: any = { id: 'user-1', currentOrganizationId: 'org-1' }) =>
    ({ user, headers }) as any;

  beforeEach(async () => {
    mcpService = {
      handleJsonRpcMessage: jest.fn(),
      healthCheck: jest.fn(),
    };
    almytyMcpService = { handleJsonRpc: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [McpController],
      providers: [
        { provide: McpService, useValue: mcpService },
        { provide: AlmytyMcpService, useValue: almytyMcpService },
      ],
    })
      .overrideGuard(McpRootAuthGuard)
      .useValue({ canActivate: jest.fn(() => true) })
      .compile();

    controller = module.get<McpController>(McpController);
  });

  describe('a connector token', () => {
    const connector = {
      organizationId: 'org-a',
      userId: 'user-a',
      gateway: { type: 'mcp' },
      auth: { isValid: true, userId: 'user-a', scopes: ['mcp:*'], metadata: { authMethod: 'oauth2', clientId: 'client-cc' } },
    };

    it("answers with the chosen organization's management tools, not the org tool surface", async () => {
      almytyMcpService.handleJsonRpc.mockResolvedValue({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
      const req: any = { headers: {}, mcpConnector: connector };
      const res = makeRes();
      await controller.handleMcp(req, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, res);
      expect(almytyMcpService.handleJsonRpc).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'tools/list' }),
        'org-a',
        'user-a',
        expect.anything(),
        // The token's OAuth client, so a run it starts names it.
        { oauthClientId: 'client-cc' },
      );
      expect(mcpService.handleJsonRpcMessage).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
    });

    it('never reads the organization from the request: only the token names it', async () => {
      almytyMcpService.handleJsonRpc.mockResolvedValue({ jsonrpc: '2.0', id: 1, result: {} });
      const req: any = {
        headers: { 'x-organization-id': 'org-b' },
        user: { id: 'x', currentOrganizationId: 'org-b' },
        mcpConnector: connector,
      };
      await controller.handleMcp(req, { jsonrpc: '2.0', id: 1, method: 'ping' }, makeRes());
      expect(almytyMcpService.handleJsonRpc.mock.calls[0][1]).toBe('org-a');
    });

    it('holds the token to its scopes', async () => {
      const req: any = {
        headers: {},
        mcpConnector: { ...connector, auth: { ...connector.auth, scopes: ['mcp:resources'] } },
      };
      await expect(
        controller.handleMcp(req, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_apis' } }, makeRes()),
      ).rejects.toMatchObject({ status: 403 });
      expect(almytyMcpService.handleJsonRpc).not.toHaveBeenCalled();
    });
  });

  it('answers GET and DELETE with 405 Allow: POST', () => {
    for (const method of ['GET', 'DELETE']) {
      const res = makeRes();
      const handler = method === 'GET' ? controller.streamNotSupported : controller.sessionNotSupported;
      handler.call(controller, { method } as any, res);
      expect(res.statusCode).toBe(405);
      expect(res.setHeader).toHaveBeenCalledWith('Allow', 'POST');
    }
  });
  describe('handleMcp', () => {
    it('answers through the core at the version the header names', async () => {
      const body = { jsonrpc: '2.0', id: '1', method: 'tools/list' };
      const answer = { jsonrpc: '2.0', id: '1', result: { tools: [] } };
      mcpService.handleJsonRpcMessage.mockResolvedValue(answer);
      const res = makeRes();

      await controller.handleMcp(request({ 'mcp-protocol-version': '2025-11-25' }), body, res);

      expect(res.json).toHaveBeenCalledWith(answer);
      expect(mcpService.handleJsonRpcMessage).toHaveBeenCalledWith(body, 'org-1', 'user-1', undefined, {
        version: '2025-11-25',
        era: 'legacy',
      });
    });

    it('treats a request without the header as 2025-03-26, which still allows a batch', async () => {
      const batch = [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ];
      mcpService.handleJsonRpcMessage.mockResolvedValue([]);

      await controller.handleMcp(request(), batch, makeRes());

      expect(mcpService.handleJsonRpcMessage).toHaveBeenCalledWith(batch, 'org-1', 'user-1', undefined, {
        version: '2025-03-26',
        era: 'assumed',
      });
    });

    it('refuses a batch with 400 from 2025-06-18 on, before anything runs', async () => {
      const res = makeRes();
      await controller.handleMcp(
        request({ 'mcp-protocol-version': '2025-06-18' }),
        [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
        res,
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].error.code).toBe(-32600);
      expect(mcpService.handleJsonRpcMessage).not.toHaveBeenCalled();
    });

    it('refuses an unsupported MCP-Protocol-Version with 400', async () => {
      const res = makeRes();
      await controller.handleMcp(
        request({ 'mcp-protocol-version': '1999-01-01' }),
        { jsonrpc: '2.0', id: 4, method: 'tools/list' },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0]).toMatchObject({ id: 4, error: { code: -32022, data: { requested: '1999-01-01' } } });
      expect(mcpService.handleJsonRpcMessage).not.toHaveBeenCalled();
    });

    it('refuses a foreign Origin with 403', async () => {
      const res = makeRes();
      await controller.handleMcp(
        request({ origin: 'https://evil.example.com' }),
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json.mock.calls[0][0]).toMatchObject({ id: null, error: { code: -32600 } });
      expect(mcpService.handleJsonRpcMessage).not.toHaveBeenCalled();
    });

    it('answers a notification-only POST with 202 and no body', async () => {
      mcpService.handleJsonRpcMessage.mockResolvedValue(null);
      const res = makeRes();

      await controller.handleMcp(request(), { jsonrpc: '2.0', method: 'notifications/initialized' }, res);

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).not.toHaveBeenCalled();
    });

    it('records the protocol version and client of an initialize on the request log', async () => {
      mcpService.handleJsonRpcMessage.mockResolvedValue({ jsonrpc: '2.0', id: 1, result: {} });
      const req = request();

      await controller.handleMcp(
        req,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.0' } },
        },
        makeRes(),
      );

      expect(getProtocolContext(req)?.mcp).toEqual({
        protocolVersion: '2025-06-18',
        era: 'legacy',
        method: 'initialize',
        clientName: 'claude-code',
        clientVersion: '2.1.0',
        outcome: 'ok',
      });
    });

    it('throws when the organization context is missing', async () => {
      await expect(
        controller.handleMcp(request({}, { id: 'user-1' }), { jsonrpc: '2.0', id: '1', method: 'tools/list' }, makeRes()),
      ).rejects.toThrow('Organization context required');
    });
  });

  describe('health', () => {
    it('should return health status', async () => {
      const mockHealth = { status: 'healthy', activeSessions: 5, serverInfo: { version: '1.0.0' } };
      mcpService.healthCheck.mockResolvedValue(mockHealth);

      await expect(controller.health()).resolves.toBe(mockHealth);
    });
  });

  describe('wellKnown', () => {
    it('names the newest version answered and every version answered', async () => {
      const result = await controller.wellKnown();

      expect(result.protocol).toBe('mcp');
      expect(result.version).toBe('2026-07-28');
      expect(result.supportedVersions).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
      expect(result.server.name).toBe('almyty');
      expect(result.server.description).toBe(
        "Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application.",
      );
      expect(result.transports.http).toContain('/mcp');
    });

    // `/api` is a same-origin prefix a tenant host uses, and the ingress
    // (rewrite-target /$2) and the vite dev proxy both strip it before this
    // server sees a request. BASE_URL already names the API origin, whose
    // ingress routes `/` straight through, so `${BASE_URL}/api/mcp` named a
    // path with no route behind it.
    it('advertises transport URLs without the stripped /api prefix', async () => {
      const result = await controller.wellKnown();

      expect(result.transports.http).not.toContain('/api/');
      expect(result.transports.sse).not.toContain('/api/');
      expect(result.transports.websocket).not.toContain('/api/');
      expect(result.transports.sse).toMatch(/\/mcp\/sse$/);
      // HTTP+SSE is still listed, as deprecated (MCP 2026-07-28, SEP-2596).
      expect(result.deprecatedTransports).toEqual(['sse']);
    });

    // The handshake advertises listChanged: false for all three, and
    // broadcastNotification sends nothing, so a `true` here was doubly
    // false. This document is read by humans, which is exactly why it
    // has to match.
    it('advertises listChanged exactly as the handshake does', async () => {
      const result = await controller.wellKnown();

      expect(result.capabilities.tools.listChanged).toBe(false);
      expect(result.capabilities.resources.listChanged).toBe(false);
      expect(result.capabilities.prompts.listChanged).toBe(false);
    });
  });
});
