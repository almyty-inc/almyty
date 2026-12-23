import {
  Controller,
  Post,
  Body,
  Request,
  Res,
  UseGuards,
  HttpException,
  HttpStatus,
  Get,
  Delete,
} from '@nestjs/common';
import { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../auth/decorators/roles.decorator';
import { McpService } from './mcp.service';
import { AlmytyMcpService } from './almyty-mcp.service';
import { McpRootAuthGuard } from './mcp-root-auth.guard';
import type { ConnectorIdentity } from './services/mcp-connector-auth.service';
import { assertOAuthScope } from './services/mcp-oauth-scope';
import { serveSubscriptionListen } from './core/mcp-listen';
import {
  enterMcpRequest,
  mcpHttpStatusOf,
  mcpOriginRefusal,
  mcpOutcomeOf,
  recordMcpRequest,
  resolveMcpRequestVersion,
} from './core/mcp-http-binding';
import { mcpProtocolSettings } from './core/mcp-settings';
import { setProtocolContext } from '../../common/interceptors/protocol-context';

/** 405 for GET and DELETE: only POST carries MCP here, as on a gateway. */
function methodNotAllowed(req: any, res: Response): Response {
  res.setHeader('Allow', 'POST');
  return res.status(405).json({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: `${req.method} is not supported on this MCP endpoint; use POST` },
  });
}

// Every authenticated route here carries RolesGuard (inside McpRootAuthGuard,
// for sessions and API keys) AND an explicit @Roles. RolesGuard alone is
// inert: it returns true when neither @Roles nor @Permissions is present, so
// the decorator is the gate. This surface used to be JwtAuthGuard-only, which
// meant a `viewer` -- whose whole permission set is ['read',
// 'connections:read'] -- could POST /mcp with method 'tools/call' and execute
// any tool in the org: reaching the third-party APIs those tools front, with
// the org's stored credentials, on the org's bill. The roles chosen mirror
// the dashboard equivalent, tools.controller.ts, which gates list, read and
// execute alike at member+. A connector OAuth token is not a session: it
// reaches the management tools, which check the user's permission per tool.
// /health and /.well-known/mcp stay unauthenticated on purpose.
//
// The per-method REST routes that used to sit here (/mcp/tools/list,
// /mcp/tools/call, ...) are gone (design doc, decision 4): nothing called
// them, and each was a second door onto the protocol with none of the
// core's version, Origin or batch rules.
@Controller('mcp')
export class McpController {
  constructor(
    private readonly mcpService: McpService,
    private readonly almytyMcpService: AlmytyMcpService,
  ) {}

  /**
   * The gateway-less org MCP endpoint (the stdio proxy's upstream when no
   * gateway is configured). Same core, same HTTP rules as a tenant gateway.
   *
   * It is also the connector: the one URL a user adds to a chat app. An
   * MCP OAuth token for `/mcp` (mcp-connector-oauth.controller.ts) reaches
   * the organization chosen at consent, and that organization's management
   * tools, the ones `/{org}/almyty` serves. Sessions and API keys reach the
   * org's tools as before. McpRootAuthGuard decides which.
   */
  @Post()
  @UseGuards(McpRootAuthGuard)
  @Roles('member', 'admin', 'owner')
  async handleMcp(
    @Request() req,
    @Body() body: any,
    @Res() res: Response,
  ): Promise<Response> {
    const connector: ConnectorIdentity | undefined = req.mcpConnector;
    const organizationId = connector ? connector.organizationId : req.user?.currentOrganizationId;
    const userId = connector ? connector.userId : req.user?.id;

    if (!organizationId) {
      throw new HttpException('Organization context required', HttpStatus.BAD_REQUEST);
    }
    setProtocolContext(req, { organizationId, protocol: 'mcp' });

    const refusal = mcpOriginRefusal(req);
    if (refusal) {
      recordMcpRequest(req, null, body, 'refused');
      return res.status(refusal.status).json(refusal.body);
    }
    const resolution = resolveMcpRequestVersion(req, body);
    if ('refusal' in resolution) {
      recordMcpRequest(req, null, body, 'refused');
      return res.status(resolution.refusal.status).json(resolution.refusal.body);
    }
    enterMcpRequest(resolution.ctx);

    // A connector token holds the scopes the user consented to, checked
    // the way the system gateway checks them.
    if (connector) assertOAuthScope(connector.gateway.type, connector.auth, body);

    // The org-wide surface has no tool-set channel, so a listen stream here
    // acknowledges nothing and only keeps alive.
    if (resolution.ctx.era === 'modern' && body?.method === 'subscriptions/listen' && body.id !== undefined) {
      recordMcpRequest(req, resolution.ctx, body, 'ok');
      serveSubscriptionListen({
        res,
        id: body.id,
        params: body.params,
        serverInfo: { name: 'almyty', version: '1.0.0' },
        toolsGatewayId: null,
      });
      return res;
    }

    const result = connector
      ? await this.almytyMcpService.handleJsonRpc(body, organizationId, userId, resolution.ctx, {
          oauthClientId: connector.auth?.metadata?.clientId,
        })
      : await this.mcpService.handleJsonRpcMessage(body, organizationId, userId, undefined, resolution.ctx);
    recordMcpRequest(req, resolution.ctx, body, mcpOutcomeOf(result));
    if (result === null) return res.status(202).end();
    return res.status(mcpHttpStatusOf(resolution.ctx, result)).json(result);
  }

  /**
   * There is no server-to-client stream (GET) and no session to end
   * (DELETE): 405, as on a gateway. Behind the same gate, so a client that
   * opens with a GET and no credential still gets the sign-in challenge.
   */
  @Get()
  @UseGuards(McpRootAuthGuard)
  @Roles('member', 'admin', 'owner')
  streamNotSupported(@Request() req, @Res() res: Response): Response {
    return methodNotAllowed(req, res);
  }

  @Delete()
  @UseGuards(McpRootAuthGuard)
  @Roles('member', 'admin', 'owner')
  sessionNotSupported(@Request() req, @Res() res: Response): Response {
    return methodNotAllowed(req, res);
  }
  // Health check for MCP service
  @Get('/health')
  async health(): Promise<any> {
    return this.mcpService.healthCheck();
  }

  /**
   * Human-facing discovery document. This is not a spec-defined path, so
   * nothing machine-reads it — which is exactly why it has to be true: it
   * misleads people rather than SDKs.
   *
   * `listChanged` is false everywhere, matching McpService's negotiated
   * capability set. It advertised `true` here, which was doubly false:
   * the handshake says false, and `McpService.broadcastNotification`
   * writes a debug log and sends nothing, so no list-changed notification
   * has ever left this server.
   */
  @Get('/.well-known/mcp')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async wellKnown(): Promise<any> {
    const supportedVersions = mcpProtocolSettings().supportedVersions;
    return {
      protocol: 'mcp',
      // The newest version answered, and every version answered.
      version: supportedVersions[0],
      supportedVersions,
      server: {
        name: 'almyty',
        version: '1.0.0',
        description: "Build your team's AI assistant with the models and tools you choose, then use it in Slack, web chat or your application.",
      },
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false },
        prompts: { listChanged: false },
        experimental: {
          almyty: {
            universalApiTranslation: true,
            multiProtocolSupport: ['mcp', 'utcp', 'a2a'],
            supportedApiFormats: ['openapi', 'graphql', 'soap', 'protobuf'],
          },
        },
      },
      // No `/api` segment: BASE_URL already names the API origin
      // (`https://api.almyty.com`), whose ingress routes `/` straight to
      // this service with no rewrite, so `${BASE_URL}/api/mcp` resolved to
      // a path Express has no route for. `/api` is a same-origin prefix a
      // tenant host uses and the ingress strips before this server sees
      // it — it is not part of any URL this server hands out here.
      //
      // `http` is Streamable HTTP (POST /mcp), every version this server
      // speaks. `sse` is the legacy HTTP+SSE transport (2024-11-05),
      // deprecated in MCP 2026-07-28 (SEP-2596) and listed in
      // `deprecatedTransports`: still served, with Deprecation headers, until
      // the request log shows nobody uses it. `websocket` is NOT an MCP
      // transport: no MCP revision defines one, and almyty's WebSocket
      // endpoint wraps JSON-RPC in its own envelope. It is listed here for
      // the clients that use it, not as a claim of MCP conformance.
      transports: {
        http: `${process.env.BASE_URL || 'http://localhost:4000'}/mcp`,
        sse: `${process.env.BASE_URL || 'http://localhost:4000'}/mcp/sse`,
        websocket: `${process.env.BASE_URL || 'http://localhost:4000'}/mcp/ws`,
      },
      deprecatedTransports: ['sse'],
    };
  }
}
