import { hasEndpointAccessScope } from './gateway-access';
import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Request, Response } from 'express';
import * as crypto from 'crypto';

import { Agent } from '../../entities/agent.entity';
import { Gateway, GatewayType } from '../../entities/gateway.entity';
import { MetricsRecorderService } from '../../common/metrics/metrics-recorder.service';
import { MetricType, MetricStatus } from '../../entities/usage-metric.entity';
import { setProtocolContext } from '../../common/interceptors/protocol-context';
import { GatewayRateLimitService, type GatewayRateLimitResult } from './gateway-rate-limit.service';
import { ChannelGatewayService } from './channels/channel-gateway.service';
import { WhatsAppCloudAdapter } from './channels/adapters/whatsapp-cloud.adapter';
import { ChannelCredentialService } from './channels/channel-credential.service';
import { EnvelopeCryptoService } from '../kms/envelope-crypto.service';
import { Organization } from '../../entities/organization.entity';
import { McpService } from '../mcp/mcp.service';
import { AlmytyMcpService } from '../mcp/almyty-mcp.service';
import { McpOAuthService } from '../mcp/services/mcp-oauth.service';
import { UtcpService } from '../mcp/utcp.service';
import { GatewayResolverService } from '../mcp/services/gateway-resolver.service';
import { A2AServerService, A2A_RUN_METHODS } from '../a2a/a2a-server.service';
import { A2AAgentCardService } from '../a2a/a2a-agent-card.service';
import { isPrivateGateway } from './private-gateway';
import { findServableGatewayAgent } from './gateway-servable';
import { gatewayPrincipal } from '../../common/authorization/execution-access.service';
import { assertOAuthScope } from '../mcp/services/mcp-oauth-scope';
import { ChannelPolicy, ChannelPolicyService, a2aCallerId, withA2ACaller } from './channel-policy.service';
import { HostedChatService } from './channels/hosted-chat.service';
import { trustedClientIp } from '../../common/security/client-ip';
import {
  enterMcpRequest,
  mcpHttpStatusOf,
  mcpOriginRefusal,
  mcpOutcomeOf,
  recordMcpRequest,
  recordMcpSession,
  resolveMcpRequestVersion,
} from '../mcp/core/mcp-http-binding';
import { McpCallContext } from '../mcp/core/mcp-protocol-core';
import { serveSubscriptionListen } from '../mcp/core/mcp-listen';
import { McpChangeBus } from '../mcp-events/mcp-change-bus.service';

/**
 * Per-protocol delegation for gateways exposed under
 * `/:orgSlug/:resourceSlug`. The unified controller dispatches
 * to `handleGatewayRequest`, which fans out to the correct
 * MCP / UTCP / A2A / channel service based on `gateway.type`.
 */
@Injectable()
export class UnifiedGatewayDelegation {
  private readonly logger = new Logger(UnifiedGatewayDelegation.name);

  /**
   * Channel platform webhooks (Slack events, Telegram updates, Twilio
   * callbacks, ...) delivered to the unified endpoint.
   *
   * Membership here SKIPS almyty API-key authentication (see the
   * `isChannel` branch below), so the only thing standing between the
   * internet and an agent run is `adapter.verifyWebhook`. That makes
   * this set a security boundary with one invariant:
   *
   *   An adapter that sets `inboundIsUnauthenticatedByDesign` must NOT
   *   be in this set.
   *
   * Discord was, and that was a hole: its adapter declares itself
   * unauthenticated-by-design because its real inbound is the
   * authenticated gateway websocket, so `verifyWebhook` returned true
   * for anyone — an unsigned POST to /:orgSlug/:resourceSlug started an
   * agent run in the victim's org, with the attacker choosing both the
   * prompt and (through `channel_id`) where the reply was delivered.
   * Discord has no HTTP webhook at all, so it does not belong here; a
   * POST to a discord gateway now authenticates like any other
   * non-channel type and is then refused as an unsupported direct
   * request.
   *
   * The chat widget is absent for the same reason plus one more: it has
   * its own dedicated, rate-limited controller and a request/response
   * contract (runId/threadId) that does not fit the fire-and-forget
   * webhook shape.
   *
   * `unauthenticated-inbound.guard.spec.ts` asserts the invariant.
   */
  static readonly CHANNEL_TYPES: ReadonlySet<GatewayType> = new Set([
    GatewayType.SLACK,
    GatewayType.TELEGRAM,
    GatewayType.WHATSAPP,
    GatewayType.WHATSAPP_CLOUD,
    GatewayType.SMS,
    GatewayType.IMESSAGE_SENDBLUE,
    GatewayType.IMESSAGE_LOOPMESSAGE,
    GatewayType.EMAIL,
    GatewayType.WEBHOOK,
    GatewayType.GOOGLE_CHAT,
    GatewayType.MICROSOFT_TEAMS,
    GatewayType.SIGNAL,
    GatewayType.MATRIX,
    GatewayType.IRC,
  ]);

  constructor(
    @InjectRepository(Agent)
    private readonly agentRepository: Repository<Agent>,
    @InjectRepository(Gateway)
    private readonly gatewayRepository: Repository<Gateway>,
    private readonly mcpService: McpService,
    private readonly almytyMcpService: AlmytyMcpService,
    private readonly mcpOAuthService: McpOAuthService,
    private readonly utcpService: UtcpService,
    private readonly gatewayResolver: GatewayResolverService,
    private readonly a2aServerService: A2AServerService,
    private readonly a2aAgentCardService: A2AAgentCardService,
    private readonly configService: ConfigService,
    private readonly gatewayRateLimit: GatewayRateLimitService,
    private readonly channelGatewayService: ChannelGatewayService,
    @Optional() private readonly metrics?: MetricsRecorderService,
    // Optional so positional unit tests can construct the helper; when
    // present, warms a BYO-KMS org's DEK before the channel config read.
    @Optional() private readonly envelopeCrypto?: EnvelopeCryptoService,
    // Optional for the same reason; resolves the gateway's connection.
    @Optional() private readonly channelCredentials?: ChannelCredentialService,
    // The agent channel an A2A gateway is: its spend cap, per-run cost cap and
    // visitor memory rule. Optional for the same reason; Nest always
    // injects it (channel-policy.guard.spec.ts).
    @Optional() private readonly channelPolicy?: ChannelPolicyService,
    // Delivers tool-set changes to MCP subscriptions/listen streams.
    // Optional for the positional unit tests; Nest always injects it.
    @Optional() private readonly changeBus?: McpChangeBus,
  ) {}

  async handleGatewayRequest(
    organization: Organization,
    gateway: Gateway,
    orgSlug: string,
    resourceSlug: string,
    req: Request,
    res: Response,
    body: any,
  ) {
    // A gateway whose agent was deleted answers like a missing one. Before
    // deleting an agent took its gateways with it, such a gateway stayed
    // active and a message to it ran against no agent: a 500.
    if (Gateway.agentGone(gateway)) {
      const what = UnifiedGatewayDelegation.CHANNEL_TYPES.has(gateway.type) ? 'This chat no longer exists' : 'Not found';
      throw new HttpException(what, HttpStatus.NOT_FOUND);
    }
    const afterGateway = req.path.replace(`/${orgSlug}/${resourceSlug}`, '');
    const action = afterGateway.replace(/^\//, '') || '';

    // Tag the request so the logging interceptor can attribute it — the
    // slug path alone identifies neither gateway nor protocol.
    setProtocolContext(req, {
      gatewayId: gateway.id,
      organizationId: organization.id,
      protocol: gateway.type,
    });

    // Per-gateway rate limits (configured in the dashboard). Enforced
    // here so every protocol behind the unified endpoint honors them. Not
    // on A2A: an A2A channel's limits are each caller's own, counted per
    // request kind in delegateA2A (a run, a read, a card fetch), never one
    // bucket every caller and every card fetch shares.
    const rate = gateway.type === GatewayType.A2A ? { limited: false as const } : await this.gatewayRateLimit.check(gateway);
    if (rate.limited) {
      if (rate.retryAfterSeconds) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      }
      // Carry the limiter's own code and the bucket that tripped onto the
      // 429. Throwing the message text alone discarded the one field that
      // distinguishes a surface ceiling from this visitor's ceiling — the
      // difference between "the gateway is busy" and "you are sending too
      // fast", which is the whole answer to the ticket.
      throw new HttpException(
        {
          message: rate.message ?? 'Gateway rate limit exceeded',
          code: rate.code ?? 'RATE_LIMITED',
          errorCode: rate.code ?? 'RATE_LIMITED',
          ...(rate.retryAfterSeconds ? { retryAfter: rate.retryAfterSeconds } : {}),
          ...(rate.bucket ? { bucket: rate.bucket } : {}),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // MCP: Origin first (a browser page on another origin, DNS rebinding
    // included, must not reach the gateway with the visitor's network
    // position or credentials; 403 for every version), then the version and
    // its headers (2026-07-28: header checks run before authorization scope
    // checks and before dispatch). Both before authentication.
    let mcpCtx: McpCallContext | undefined;
    if (gateway.type === GatewayType.MCP && !action.startsWith('.well-known/')) {
      const refusal = mcpOriginRefusal(req);
      if (refusal) {
        recordMcpRequest(req, null, body, 'refused');
        return res.status(refusal.status).json(refusal.body);
      }
      if (req.method === 'POST') {
        const resolution = resolveMcpRequestVersion(req, body);
        if ('refusal' in resolution) {
          recordMcpRequest(req, null, body, 'refused');
          return res.status(resolution.refusal.status).json(resolution.refusal.body);
        }
        mcpCtx = resolution.ctx;
        enterMcpRequest(mcpCtx);
      }
    }

    const isDiscovery =
      action.startsWith('.well-known/') ||
      (action === '' && req.method === 'GET' && gateway.type === GatewayType.A2A);

    // Channel platform webhooks authenticate via platform signature
    // (verified by the adapter), not via almyty API keys — Slack or
    // Twilio cannot attach an x-api-key header.
    const isChannel = UnifiedGatewayDelegation.CHANNEL_TYPES.has(gateway.type);

    let auth: any = null;
    // A private gateway authenticates every request, discovery and channel
    // webhooks included: the resolver serves it to its owner only and
    // answers everyone else with the not-found a missing gateway gets.
    if (isPrivateGateway(gateway) || (hasEndpointAccessScope(gateway) && ['team', 'org'].includes(gateway.accessScope) && !isChannel) || (!isDiscovery && !isChannel)) {
      // The org and the gateway (with its auth configs) are already in
      // hand from the unified controller — hand them over so the resolver
      // does not repeat both lookups.
      const result = await this.gatewayResolver.resolveAndAuthenticate(
        orgSlug,
        `/${resourceSlug}`,
        req,
        { organization, gateway },
      );
      auth = result.auth;
      // An MCP OAuth token reaches only what its scope was granted for.
      assertOAuthScope(gateway.type, auth, body);
    }

    if (isChannel) {
      return this.delegateChannel(gateway, req, res, body);
    }

    switch (gateway.type) {
      case GatewayType.MCP:
        // MCP bumps the gateway request counters inside McpService.
        return this.delegateMcp(gateway, auth, body, req, res, mcpCtx);
      case GatewayType.UTCP: {
        const out = await this.delegateUtcp(gateway, organization, action, auth, req, res, body);
        this.bumpGatewayCounters(gateway.id, res.statusCode < 400);
        return out;
      }
      case GatewayType.A2A: {
        const out = await this.delegateA2A(gateway, organization, action, req, res, body, auth);
        this.bumpGatewayCounters(gateway.id, res.statusCode < 400);
        return out;
      }
      default:
        throw new HttpException(
          `Gateway type '${gateway.type}' does not support direct requests. Use the protocol-specific endpoint or the Skills CLI.`,
          HttpStatus.BAD_REQUEST,
        );
    }
  }

  /**
   * Channel platform webhook delivered to the unified endpoint. Runs
   * the same verify -> normalize -> dispatch pipeline as the channel
   * layer: the adapter verifies the platform signature against the
   * raw request body, then ChannelGatewayService.handleInboundMessage
   * normalizes the payload and drives the agent run. Platforms expect
   * a fast 2xx, so processing is fire-and-forget after verification.
   */
  private async delegateChannel(
    gateway: Gateway,
    req: Request,
    res: Response,
    body: any,
  ) {
    // The channel's effective configuration: the connection's secrets
    // (through the credential store) over the normalized, decrypted row.
    const channelConfig = await ChannelCredentialService.resolveWith(
      this.channelCredentials,
      this.envelopeCrypto,
      gateway,
      'channel_inbound',
    );

    // Meta's webhook verification handshake for WhatsApp Cloud is a
    // GET (hub.mode=subscribe&hub.verify_token=...&hub.challenge=...)
    // that must be answered with the raw challenge string. This is the
    // only channel GET we accept; it authenticates via the configured
    // verify_token, not a signature.
    if (req.method === 'GET' && gateway.type === GatewayType.WHATSAPP_CLOUD) {
      const challenge = WhatsAppCloudAdapter.handleVerification(
        (req.query as Record<string, any>) ?? {},
        channelConfig,
      );
      if (challenge === null) {
        throw new HttpException('Webhook verification failed', HttpStatus.FORBIDDEN);
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(HttpStatus.OK).send(challenge);
    }

    if (req.method !== 'POST') {
      throw new HttpException(
        'Channel gateways only accept platform webhook POSTs',
        HttpStatus.METHOD_NOT_ALLOWED,
      );
    }

    // Flatten express headers to the Record<string, string> shape the
    // adapters expect (multi-value headers are irrelevant here).
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key] = Array.isArray(value) ? value[0] : ((value as string) ?? '');
    }

    // Raw body (captured by main.ts rawBody: true) — signatures like
    // Slack's sign the exact bytes on the wire, not a re-serialization.
    const rawBody = (req as any).rawBody
      ? Buffer.from((req as any).rawBody).toString('utf8')
      : undefined;

    const adapter = this.channelGatewayService.getAdapter(gateway.type);
    const verified = await adapter.verifyWebhook(body, headers, channelConfig, rawBody);
    if (!verified) {
      this.bumpGatewayCounters(gateway.id, false);
      throw new HttpException('Webhook signature verification failed', HttpStatus.UNAUTHORIZED);
    }

    // Slack URL-verification handshake needs a synchronous echo.
    if (gateway.type === GatewayType.SLACK && body?.type === 'url_verification') {
      return res.json({ challenge: body.challenge });
    }

    // handleInboundMessage re-verifies (harmless), logs channel events
    // and bumps the gateway request counters itself.
    this.channelGatewayService
      .handleInboundMessage(gateway, body, headers, rawBody)
      .catch((err: any) => {
        this.logger.error(
          `Channel webhook processing failed (gateway ${gateway.id}): ${err.message}`,
        );
      });

    return res.status(HttpStatus.OK).json({ ok: true });
  }

  private async delegateMcp(
    gateway: Gateway,
    auth: any,
    body: any,
    req: Request,
    res: Response,
    resolvedCtx?: McpCallContext,
  ) {
    // Only POST carries MCP here. There is no server-to-client stream (GET)
    // and no session to terminate (DELETE), so both are 405 Method Not
    // Allowed, as every revision since 2025-03-26 has a server without them
    // answer.
    if (req.method === 'GET' || req.method === 'DELETE') {
      recordMcpRequest(req, null, body, 'refused');
      res.setHeader('Allow', 'POST');
      return res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `${req.method} is not supported on this MCP endpoint; use POST` },
      });
    }

    // The version this POST is served at: resolved before authentication in
    // handleGatewayRequest (the header checks of 2026-07-28 run before
    // anything else), or here for a caller that did not.
    let ctx = resolvedCtx;
    if (!ctx) {
      const resolution = resolveMcpRequestVersion(req, body);
      if ('refusal' in resolution) {
        recordMcpRequest(req, null, body, 'refused');
        return res.status(resolution.refusal.status).json(resolution.refusal.body);
      }
      ctx = resolution.ctx;
      enterMcpRequest(ctx);
    }

    // A modern client's change-notification stream. A tenant gateway can
    // report changes to its tool set; the management gateway's tools never
    // change, so its streams acknowledge nothing and only keep alive.
    if (ctx.era === 'modern' && body?.method === 'subscriptions/listen' && body.id !== undefined) {
      recordMcpRequest(req, ctx, body, 'ok');
      return serveSubscriptionListen({
        res,
        id: body.id,
        params: body.params,
        serverInfo: { name: gateway.isSystem ? 'almyty' : gateway.name, version: '1.0.0' },
        toolsGatewayId: gateway.isSystem ? null : gateway.id,
        bus: this.changeBus,
      });
    }

    let result: Awaited<ReturnType<McpService['handleJsonRpcMessage']>>;
    if (gateway.isSystem) {
      let userId = auth?.userId || (req as any).user?.sub || (req as any).user?.id;
      // The OAuth client the token was issued to, so a run it starts can
      // name it ("Started from: Claude Code (MCP)").
      let oauthClientId: string | undefined = auth?.metadata?.clientId;
      if (!userId) {
        const token = req.headers?.authorization?.startsWith('Bearer ')
          ? (req.headers.authorization as string).slice(7).trim()
          : null;
        if (token) {
          const validation = await this.mcpOAuthService.validateAccessToken(token);
          if (validation.valid) {
            userId = validation.userId;
            oauthClientId = oauthClientId ?? validation.clientId;
          }
        }
      }
      result = await this.almytyMcpService.handleJsonRpc(body, gateway.organizationId, userId, ctx, { oauthClientId });
    } else {
      // The caller the gateway's own auth identified (an API key's or OAuth
      // token's user), as UTCP does. With no user, tools/call and tools/get
      // treat the caller as nobody: another member's private tool -- and on
      // a private gateway, which only its owner reaches, the owner's own --
      // is refused rather than run on no one's behalf.
      const callerId: string | undefined = auth?.userId || (req as any).user?.sub || (req as any).user?.id || undefined;
      result = await this.mcpService.handleJsonRpcMessage(body, gateway.organizationId, callerId, gateway.id, ctx);
    }
    recordMcpRequest(req, ctx, body, mcpOutcomeOf(result));

    // 202 Accepted, not 204, for a notification-only POST: the Streamable
    // HTTP revisions name 202, and the TypeScript SDK branches on exactly
    // that status.
    if (result === null) {
      return res.status(202).end();
    }
    // A legacy `initialize` gets an Mcp-Session-Id so clients that insist
    // on one are satisfied. Its request log row keeps the id beside the
    // client's name, so the session's later requests, which name no
    // client, are shown with it (recordMcpSession). A client's own
    // Mcp-Session-Id is never echoed: modern requests carry no session at
    // all (2026-07-28: "do not mint or echo session IDs").
    const single = Array.isArray(result) ? null : result;
    if (ctx.era !== 'modern' && body?.method === 'initialize' && single?.result) {
      const sessionId = crypto.randomUUID();
      res.setHeader('Mcp-Session-Id', sessionId);
      recordMcpSession(req, sessionId);
    }

    // A modern request for a method this server does not serve is a 404
    // with -32601, which is how a dual-era client tells modern from legacy.
    return res.status(mcpHttpStatusOf(ctx, result)).json(result);
  }

  private async delegateA2A(
    gateway: Gateway,
    organization: Organization,
    action: string,
    req: Request,
    res: Response,
    body: any,
    auth: any = null,
  ) {
    if (
      action === '.well-known/agent-card.json' ||
      action === '.well-known/agent.json' ||
      (action === '' && req.method === 'GET')
    ) {
      // A card is a publication: only an active agent this gateway may
      // serve has one. A draft, inactive or out-of-scope agent is the
      // not-found a missing agent gets.
      const agent = organization.id === gateway.organizationId
        ? await findServableGatewayAgent(this.agentRepository, gateway)
        : null;
      if (!agent) {
        throw new HttpException('Agent not found for this A2A gateway', HttpStatus.NOT_FOUND);
      }
      // A public document: its own loose per-address bound, apart from the run budget.
      this.refuseA2A(
        res,
        await this.gatewayRateLimit.checkA2ALight(gateway, 'card', {
          clientHash: HostedChatService.hashClient(trustedClientIp(req as any)),
        }),
      );
      const baseUrl =
        this.configService.get<string>('BASE_URL') || `${req.protocol}://${req.get('host')}`;
      const card = this.a2aAgentCardService.buildAgentCard(gateway, agent, organization, baseUrl);
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.json(card);
    }

    if (req.method !== 'POST') {
      throw new HttpException('A2A gateways only accept POST for JSON-RPC', HttpStatus.METHOD_NOT_ALLOWED);
    }

    // JSON-RPC runs, reads and cancels the gateway's agent's tasks, so it
    // answers only for an agent this gateway may serve (active, in scope):
    // the same rule the card above follows, and the same not-found.
    const agent = organization.id === gateway.organizationId
      ? await findServableGatewayAgent(this.agentRepository, gateway)
      : null;
    if (!agent) {
      throw new HttpException('Agent not found for this A2A gateway', HttpStatus.NOT_FOUND);
    }
    // A message that starts or continues a task spends against the channel:
    // the caller's own share first (per credential, and per address), then
    // the spend allowance the channel draws on. Reads and cancels do not.
    // Everything else (reads, cancels, re-attaching) has its own light
    // per-caller bound, so polling a task never eats the caller's run share.
    let policy: ChannelPolicy | null = null;
    if (A2A_RUN_METHODS.has(body?.method)) {
      policy = await this.admitA2ACall(gateway, auth, req, res);
    } else {
      this.refuseA2A(
        res,
        await this.gatewayRateLimit.checkA2ALight(gateway, 'read', {
          endUserId: a2aCallerId(auth),
          clientHash: HostedChatService.hashClient(trustedClientIp(req as any)),
        }),
      );
    }

    const baseUrl =
      this.configService.get<string>('BASE_URL') || `${req.protocol}://${req.get('host')}`;
    await this.a2aServerService.handleJsonRpc(gateway, req, body, res, {
      agent,
      org: organization,
      baseUrl,
      policy,
    });
  }

  /**
   * One A2A caller's share, and the channel's spend allowance.
   *
   * A2A callers are machines holding a credential, so each credential (API
   * key, OAuth client, signed-in user) is a visitor with its own bucket,
   * the per-visitor limit, as well as the per-address one. Before
   * this an A2A channel had only the surface ceiling: one caller could use
   * the whole hour for every other caller. Then the spend cap, and
   * the run options (per-run cost cap, channel stamp, visitor memory rule)
   * the task's run starts with.
   */
  private async admitA2ACall(gateway: Gateway, auth: any, req: Request, res: Response): Promise<ChannelPolicy | null> {
    const own = await this.gatewayRateLimit.checkVisitor(gateway, {
      endUserId: a2aCallerId(auth),
      clientHash: HostedChatService.hashClient(trustedClientIp(req as any)),
    });
    this.refuseA2A(res, own);
    if (!this.channelPolicy) return null;
    // Each run is filed under the caller's credential, so the owner can
    // answer that caller's data request (VisitorDataService.forA2ACaller).
    return withA2ACaller(await this.channelPolicy.admit(gateway), gateway.id, a2aCallerId(auth));
  }

  /** A 429 for an A2A caller over one of its own limits; nothing when it is not. */
  private refuseA2A(res: Response, own: GatewayRateLimitResult): void {
    if (!own.limited) return;
    if (own.retryAfterSeconds) res.setHeader('Retry-After', String(own.retryAfterSeconds));
    throw new HttpException(
      {
        message: own.message ?? 'Too many requests from this caller.',
        code: own.code ?? 'VISITOR_RATE_LIMITED',
        errorCode: own.code ?? 'VISITOR_RATE_LIMITED',
        ...(own.retryAfterSeconds ? { retryAfter: own.retryAfterSeconds } : {}),
        ...(own.bucket ? { bucket: own.bucket } : {}),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async delegateUtcp(
    gateway: Gateway,
    organization: Organization,
    action: string,
    auth: any,
    req: Request,
    res: Response,
    body: any,
  ) {
    const baseUrl =
      this.configService.get<string>('BASE_URL') || `${req.protocol}://${req.get('host')}`;
    const orgSlug = organization.slug || organization.id;

    if (action === '.well-known/utcp') {
      return res.json(
        this.utcpService.getDiscoveryInfo({
          organizationId: organization.id,
          gateway,
          baseUrl,
          orgSlug,
        }),
      );
    }

    if (action === 'manual') {
      const manual = await this.utcpService.generateManual({
        organizationId: organization.id,
        gateway,
        baseUrl,
        orgSlug,
      });
      this.metrics?.record(MetricType.UTCP_MANUAL, {
        organizationId: organization.id,
        gatewayId: gateway.id,
      });
      return res.json(manual);
    }

    // A meta-tool of a gateway in code or both exposure (code mode).
    const metaName = utcpMetaToolName(action);
    if (metaName && req.method === 'POST') {
      const userId = auth?.userId || (req as any).user?.sub || null;
      const result = await this.utcpService.executeMetaTool(metaName, body, organization.id, userId, gateway.id);
      this.metrics?.record(MetricType.UTCP_DIRECT_CALL, {
        organizationId: organization.id,
        gatewayId: gateway.id,
        userId,
        status: result?.success === false ? MetricStatus.ERROR : MetricStatus.SUCCESS,
      });
      return res.json(result);
    }

    const toolId = utcpExecuteToolId(action);
    if ((action === 'execute' || toolId) && req.method === 'POST') {
      const userId = auth?.userId || (req as any).user?.sub || null;
      // Runs in the gateway's scope: the gateway serves only what its own
      // visibility covers.
      const principal = gatewayPrincipal(gateway, userId);
      const result = toolId
        // A tool's own execute address, the one its call template names.
        ? await this.utcpService.executeServedTool(
            toolId,
            { query: req.query, body },
            organization.id,
            userId,
            gateway.id,
            principal,
          )
        : await this.utcpService.executeUtcpTool(body, organization.id, userId, gateway.id, principal);
      this.metrics?.record(MetricType.UTCP_DIRECT_CALL, {
        organizationId: organization.id,
        gatewayId: gateway.id,
        userId,
        status: result?.success === false ? MetricStatus.ERROR : MetricStatus.SUCCESS,
      });
      return res.json(result);
    }

    throw new HttpException(`Unknown UTCP action: ${action}`, HttpStatus.NOT_FOUND);
  }

  /**
   * Bump the per-gateway request counters shown on the gateway list page.
   * MCP traffic already does this in McpService; UTCP / A2A used to
   * skip it, so those gateways permanently showed "0 requests".
   * Fire-and-forget — counter loss is preferable to slowing the response.
   */
  private bumpGatewayCounters(gatewayId: string, success: boolean): void {
    this.gatewayRepository
      .createQueryBuilder()
      .update(Gateway)
      .set({
        totalRequests: () => '"totalRequests" + 1',
        successfulRequests: success
          ? () => '"successfulRequests" + 1'
          : () => '"successfulRequests"',
        lastRequestAt: new Date(),
      })
      .where('id = :id', { id: gatewayId })
      .execute()
      .catch((err: any) => {
        this.logger.warn(`Failed to bump gateway counters: ${err.message}`);
      });
  }
}

/** The tool id of an `execute/<toolId>` path: one plain segment, or null. */
export function utcpExecuteToolId(action: string): string | null {
  const match = /^execute\/([A-Za-z0-9_-]+)$/.exec(action);
  return match ? match[1] : null;
}

/** `execute/meta/<name>`: a code-mode meta-tool's address on a UTCP gateway. */
export function utcpMetaToolName(action: string): string | null {
  const match = /^execute\/meta\/([a-z_]{1,40})$/.exec(action);
  return match ? match[1] : null;
}
