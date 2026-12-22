import { GatewayAuthService } from './gateway-auth.service';
import { gatewayPrincipal } from '../../common/authorization/execution-access.service';
import { HttpException, HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Request, Response } from 'express';
import * as crypto from 'crypto';

import { Agent } from '../../entities/agent.entity';
import { ApiKey } from '../../entities/api-key.entity';
import { Organization } from '../../entities/organization.entity';
import { Tool } from '../../entities/tool.entity';
import { Gateway, GatewayStatus } from '../../entities/gateway.entity';
import { AgentExecutionEngine, StreamEvent } from '../agents/agent-execution.engine';
import { AgentRuntimeService } from '../agents/agent-runtime.service';
import { AgentExecutionCancellationService } from '../agents/agent-execution-cancellation.service';
import { resumeSeqOf, streamPosOf } from '../agents/run-stream-position';
import { writeRunStream } from '../agents/run-stream-writer';
import { loadAgentTools } from '../agents/agent-tool-scope';

/**
 * Agent-side endpoint logic for the unified `/:orgSlug/:resourceSlug` controller:
 * authentication, invoke / stream, autonomous runs, and conversation history.
 *
 * Lives in its own class so the controller stays a thin dispatcher.
 */
import { AgentNotActive, agentIsInvokable, runsOnAutonomousRuntime } from '../agents/agent-invocation';
import { ExecutionPrincipal, userPrincipal } from '../../common/authorization/execution-access.service';
import { hasEffectiveMembership } from '../../common/authorization/membership';
import { User } from '../../entities/user.entity';
import { keyUserIsMember } from '../agents/compat-auth.helper';
import { requestRunMetadata } from '../agents/run-source';
import { AuthSession } from '../../entities/auth-session.entity';
import { isSessionLive } from '../auth/auth-session.service';
import { isAccessTokenPayload } from '../auth/token-kinds';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whose scope a unified-endpoint agent request runs in: the key's or JWT's user. */
export function unifiedPrincipal(apiKey: Pick<ApiKey, 'userId'>): ExecutionPrincipal {
  return (apiKey as any).endpointPrincipal ?? userPrincipal(apiKey.userId ?? null, 'api_key');
}

@Injectable()
export class UnifiedAgentHelper {
  private readonly logger = new Logger(UnifiedAgentHelper.name);

  constructor(
    @InjectRepository(Agent)
    private readonly agentRepository: Repository<Agent>,
    @InjectRepository(ApiKey)
    private readonly apiKeyRepository: Repository<ApiKey>,
    private readonly executionEngine: AgentExecutionEngine,
    private readonly runtimeService: AgentRuntimeService,
    private readonly jwtService: JwtService,
    // Appended last and @Optional(): a spec constructs this helper
    // positionally, so a required parameter inserted anywhere above would
    // silently shift the ones after it.
    @Optional()
    private readonly cancellations?: AgentExecutionCancellationService,
    @Optional() private readonly gatewayAuth?: GatewayAuthService,
  ) {}

  async handleAgentRequest(
    agent: Agent,
    organization: Organization,
    req: Request,
    res: Response,
    body: any,
  ) {
    const apiKey = await this.authenticate(req, agent);

    // The key's (or JWT's) user is who this request runs as, for every
    // action below -- invoke, stream, runs, executions. A team agent the
    // user is not a member for, or somebody else's private agent, answers
    // as the controller answers a slug that matches nothing. So does an
    // agent the key was not minted for: a gateway's key reaches only the
    // agent that gateway publishes, and an agent's key only that agent.
    const allowed =
      (await this.keyReachesAgent(apiKey, agent)) &&
      (await this.runtimeService.executionAccess.canExecute(unifiedPrincipal(apiKey), agent)).allowed;
    if (!allowed) {
      const [orgSlug, resourceSlug] = req.path.split('/').filter(Boolean);
      throw new HttpException(`Resource not found: ${orgSlug}/${resourceSlug}`, HttpStatus.NOT_FOUND);
    }

    const pathParts = req.path.split('/').filter(Boolean);
    const action = pathParts.slice(2).join('/') || '';

    if (req.method === 'GET' && !action) {
      // The tools a run of this agent can use: its single tools and the
      // tools of its APIs, active ones only, org-scoped -- the same set
      // loadAgentTools hands a run (agents/agent-tool-scope.ts). `toolIds`
      // has no referential integrity, so an id from another tenant can sit
      // in it; this response is served to a gateway client.
      const toolEntities = await loadAgentTools(this.agentRepository.manager.getRepository(Tool), agent).catch(() => [] as Tool[]);
      const tools: Array<{ id: string; name: string; description?: string }> = toolEntities.map(t => ({
        id: t.id,
        name: t.name,
        description: t.description,
      }));
      return res.json({
        success: true,
        data: {
          id: agent.id,
          name: agent.name,
          description: agent.description,
          mode: agent.mode,
          status: agent.status,
          tools,
        },
      });
    }

    if (req.method === 'POST' && (!action || action === 'invoke')) {
      return this.invokeAgent(agent, organization, body, res, apiKey, req);
    }

    if (req.method === 'POST' && action === 'stream') {
      return this.streamAgent(agent, organization, body, res, apiKey);
    }

    if (action === 'runs' || action.startsWith('runs/')) {
      return this.handleAgentRuns(agent, organization, body, req, res, apiKey, action);
    }

    if (action === 'executions' || action.startsWith('executions/')) {
      return this.handleAgentExecutions(agent, organization, req, res, action, apiKey);
    }

    if (req.method === 'GET' && action.startsWith('conversations/')) {
      const parts = action.split('/');
      const convId = parts[1];
      const sub = parts[2];
      if (convId && (!sub || sub === 'messages')) {
        return this.getConversationMessages(convId, organization.id, res);
      }
    }

    throw new HttpException(`Unknown agent action: ${action}`, HttpStatus.NOT_FOUND);
  }

  /**
   * May this key address `agent` at all?
   *
   * A platform key (no gatewayId, no agentId) acts as its user across the
   * organization. A key minted for one agent reaches that agent only (the
   * compat endpoints apply the same rule). A gateway's key is a credential
   * for what that gateway publishes: here, the one agent of an agent
   * gateway, and nothing on a tool gateway. Without this a gateway key handed
   * to a third-party client ran every agent its minting user could run.
   */
  private async keyReachesAgent(apiKey: ApiKey, agent: Agent): Promise<boolean> {
    if (apiKey.agentId && apiKey.agentId !== agent.id) return false;
    if (!apiKey.gatewayId) return true;
    const gateway = await this.agentRepository.manager.getRepository(Gateway).findOne({
      where: { id: apiKey.gatewayId, organizationId: agent.organizationId, status: GatewayStatus.ACTIVE },
      select: { id: true, agentId: true },
    });
    return !!gateway?.agentId && gateway.agentId === agent.id;
  }

  /**
   * Authenticate an agent request via API key or JWT.
   *
   * Tries API key first (SHA-256 hash lookup). If that fails,
   * falls back to JWT verification — this lets CLI users
   * authenticated via `npx @almyty/auth login` use the unified
   * endpoint without a separate API key.
   *
   * Returns an ApiKey object for API key auth, or a synthetic
   * ApiKey-like object for JWT auth with the user's ID and org.
   */
  async authenticate(req: Request, agent: Agent): Promise<ApiKey> {
    if (agent.apiGatewayId) {
      const target = await this.agentRepository.manager.getRepository(Gateway).findOne({ where: { id: agent.apiGatewayId, organizationId: agent.organizationId, agentId: agent.id, status: GatewayStatus.ACTIVE }, relations: { authConfigs: true } });
      if (!target || !this.gatewayAuth) throw new HttpException('Agent API access unavailable', HttpStatus.FORBIDDEN);
      const configs = target.authConfigs.map(c => Object.assign(c, { gateway: target }));
      const auth = await this.gatewayAuth.authenticateRequest(target.id, req.headers as any, req.query as any, req.body, req.ip, configs, req);
      if (!auth.isValid) throw new HttpException(auth.error || 'Authentication required', auth.errorCode?.includes('MISSING') ? HttpStatus.UNAUTHORIZED : HttpStatus.FORBIDDEN);
      return { userId: auth.userId ?? null, organizationId: agent.organizationId, agentId: agent.id, gatewayId: target.id, endpointPrincipal: gatewayPrincipal(target, auth.userId) } as unknown as ApiKey;
    }
    const authHeader = (req.headers?.authorization as string) || '';
    if (!authHeader.startsWith('Bearer ')) {
      throw new HttpException(
        {
          success: false,
          message: 'Authentication required. Send `Authorization: Bearer <key-or-jwt>`.',
          error: 'AGENT_AUTH_REQUIRED',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }
    const rawToken = authHeader.slice(7).trim();
    if (!rawToken) {
      throw new HttpException(
        { success: false, message: 'Empty token', error: 'AGENT_AUTH_REQUIRED' },
        HttpStatus.UNAUTHORIZED,
      );
    }

    const keyHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const apiKey = await this.apiKeyRepository.findOne({
      where: { keyHash, organizationId: agent.organizationId, isActive: true },
      relations: { user: { organizationMemberships: true } },
    });

    if (apiKey) {
      if (apiKey.expiresAt && apiKey.expiresAt < new Date()) {
        throw new HttpException(
          { success: false, message: 'API key expired', error: 'AGENT_AUTH_EXPIRED' },
          HttpStatus.UNAUTHORIZED,
        );
      }
      // The rule the /v1 compat endpoints apply (compat-auth.helper.ts): a
      // key acts as its user, who must be active and still a member of the
      // organization. Removing a member does not deactivate their keys;
      // this is what stops them working here. Which agent a gateway or
      // agent key may reach is keyReachesAgent's, above.
      if (!keyUserIsMember(apiKey)) {
        throw new HttpException(
          { success: false, message: 'API key is not valid for this organization', error: 'AGENT_AUTH_INVALID' },
          HttpStatus.UNAUTHORIZED,
        );
      }
      return apiKey;
    }

    let payload: any;
    try {
      payload = this.jwtService.verify(rawToken);
    } catch {
      throw new HttpException(
        { success: false, message: 'Invalid API key or JWT', error: 'AGENT_AUTH_INVALID' },
        HttpStatus.UNAUTHORIZED,
      );
    }
    const userId = payload?.sub;
    const userOrgs: Array<{ id: string }> = payload?.organizations || [];
    if (!userOrgs.some((o) => o.id === agent.organizationId)) {
      this.logger.warn(
        `JWT org mismatch: agent.orgId=${agent.organizationId}, JWT orgs=${JSON.stringify(userOrgs.map(o => o.id))}`,
      );
      throw new HttpException(
        { success: false, message: `No access to this agent's organization`, error: 'AGENT_AUTH_FORBIDDEN' },
        HttpStatus.FORBIDDEN,
      );
    }
    // The claims are what was true when the token was signed. Whether the
    // user is still active, still a member and has not revoked their
    // sessions is read now, as JwtStrategy does on the platform API.
    const user = typeof userId === 'string' && UUID_RE.test(userId)
      ? await this.apiKeyRepository.manager.getRepository(User).findOne({
          where: { id: userId },
          relations: { organizationMemberships: true },
        })
      : null;
    // The token must be an access token of a session that is still live:
    // refresh and email-verification tokens are signed with the same secret,
    // and a logged-out session's token has not expired yet.
    if (
      !user ||
      !user.isActive ||
      (payload.tv ?? 0) !== (user.tokenVersion ?? 0) ||
      !isAccessTokenPayload(payload) ||
      (payload.sid !== undefined &&
        !(await isSessionLive(this.apiKeyRepository.manager.getRepository(AuthSession), payload.sid, user.id)))
    ) {
      throw new HttpException(
        { success: false, message: 'Invalid API key or JWT', error: 'AGENT_AUTH_INVALID' },
        HttpStatus.UNAUTHORIZED,
      );
    }
    // An SSO session reaches only the organization whose IdP asserted it.
    if (
      (payload.sso && payload.sso !== agent.organizationId) ||
      !hasEffectiveMembership(user.organizationMemberships, agent.organizationId)
    ) {
      throw new HttpException(
        { success: false, message: `No access to this agent's organization`, error: 'AGENT_AUTH_FORBIDDEN' },
        HttpStatus.FORBIDDEN,
      );
    }

    return { userId, organizationId: agent.organizationId } as ApiKey;
  }

  private async invokeAgent(
    agent: Agent,
    organization: Organization,
    body: any,
    res: Response,
    apiKey: ApiKey,
    req?: Request,
  ) {
    if (!agentIsInvokable(agent)) {
      const refusal = new AgentNotActive(String(agent.status));
      throw new HttpException(
        { success: false, message: refusal.message, error: refusal.code },
        HttpStatus.BAD_REQUEST,
      );
    }

    // An autonomous agent has no pipeline graph. Handing it to the
    // pipeline engine returns a "completed" execution with zero node
    // results and a null output — which reads to the caller as an agent
    // that ran and had nothing to say. The dashboard's invoke path
    // dispatches on mode for exactly this reason; this one did not, so
    // every autonomous agent published behind a gateway answered
    // silently with nothing. `/runs` still exists for a caller that
    // wants the run object directly, but nobody should have to know the
    // agent's mode to invoke it.
    if (runsOnAutonomousRuntime(agent)) {
      const run = await this.runtimeService.startRun(
        agent.id,
        organization.id,
        apiKey.userId ?? null,
        body.input || body,
        { principal: unifiedPrincipal(apiKey), metadata: requestRunMetadata(req?.headers as any, typeof body.metadata?.source === 'string' ? body.metadata.source.slice(0, 64) : 'api') },
      );
      return res.json({ success: true, data: run, message: 'Autonomous agent run started' });
    }

    const execution = await this.executionEngine.execute(
      agent,
      organization.id,
      apiKey.userId ?? null,
      {
        input: body.input || body,
        variables: body.variables,
        metadata: { ...(body.metadata ?? {}), ...requestRunMetadata(req?.headers as any, typeof body.metadata?.source === 'string' ? body.metadata.source.slice(0, 64) : 'api') },
        principal: unifiedPrincipal(apiKey),
      },
    );

    return res.json({
      success: execution.status === 'completed',
      data: execution,
      message:
        execution.status === 'completed'
          ? 'Agent executed successfully'
          : `Agent execution ${execution.status}: ${execution.error || ''}`,
    });
  }

  private async streamAgent(
    agent: Agent,
    organization: Organization,
    body: any,
    res: Response,
    apiKey: ApiKey,
  ) {
    if (!agentIsInvokable(agent)) {
      const refusal = new AgentNotActive(String(agent.status));
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message: refusal.message,
        error: refusal.code,
      });
    }

    // Streaming is a pipeline-engine feature: the autonomous runtime
    // publishes its events on the run event stream instead. Say that,
    // rather than streaming an empty execution.
    if (runsOnAutonomousRuntime(agent)) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        message:
          'This agent runs on the autonomous runtime, which streams its events per run. ' +
          'Start a run with POST /invoke and subscribe to it.',
        error: 'AGENT_IS_AUTONOMOUS',
      });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    // The engine cancels cooperatively on options.signal, and
    // agent-execution.controller has always wired one to the request. This
    // path never did: a client that walked away -- Ctrl-C in the chat REPL,
    // a dropped connection -- left the pipeline running to completion,
    // writing every event into a dead socket and spending the whole way,
    // with nobody left to read the answer.
    const abort = new AbortController();
    let clientAlive = true;
    const markClosed = () => {
      clientAlive = false;
      if (!abort.signal.aborted) abort.abort();
    };
    res.req?.on('close', markClosed);
    res.req?.on('aborted', markClosed);

    const onEvent = (event: StreamEvent) => {
      if (!clientAlive) return;
      const data = JSON.stringify(event);
      res.write(`event: ${event.type}\ndata: ${data}\n\n`);
    };

    const execution = await this.executionEngine.execute(
      agent,
      organization.id,
      apiKey.userId ?? null,
      {
        input: body.input || body,
        variables: body.variables,
        metadata: { ...(body.metadata ?? {}), ...requestRunMetadata(res.req?.headers as any, typeof body.metadata?.source === 'string' ? body.metadata.source.slice(0, 64) : 'api') },
        signal: abort.signal,
        principal: unifiedPrincipal(apiKey),
      },
      onEvent,
    );

    if (!clientAlive) return;

    res.write(
      `event: done\ndata: ${JSON.stringify({ executionId: execution.id, status: execution.status })}\n\n`,
    );
    res.end();
  }

  private async handleAgentRuns(
    agent: Agent,
    organization: Organization,
    body: any,
    req: Request,
    res: Response,
    apiKey: ApiKey,
    action: string,
  ) {
    const userId = apiKey.userId ?? null;
    const parts = action.split('/');
    const runId = parts[1];
    const subAction = parts[2];

    if (req.method === 'POST' && !runId) {
      if (agent.mode !== 'autonomous') {
        throw new HttpException('Agent is not autonomous. Use /invoke or /stream.', HttpStatus.BAD_REQUEST);
      }
      const run = await this.runtimeService.startRun(
        agent.id,
        organization.id,
        userId,
        body.input,
        { conversationId: body.conversationId, principal: unifiedPrincipal(apiKey), metadata: requestRunMetadata(req.headers as any, 'api') },
      );
      return res.status(201).json({ success: true, data: run });
    }

    if (!runId) {
      const runs = await this.runtimeService.listRuns(agent.id, organization.id);
      return res.json({ success: true, data: runs });
    }

    if (req.method === 'GET' && !subAction) {
      // Held calls' arguments with personal data hidden (agents/run-log-privacy.ts).
      const run = await this.runtimeService.getRunForViewer(runId, organization.id);
      return res.json({ success: true, data: run });
    }

    if (req.method === 'GET' && subAction === 'stream') {
      // Resumable the same way as the dashboard's run stream
      // (agents/run-stream-writer.ts): `Last-Event-ID` or `?after=<seq>`
      // for the run's log, `?live=<pos>` for its runtime events.
      const resumeAfter = resumeSeqOf(req.headers?.['last-event-id'], req.query?.after);
      if (resumeAfter === 'invalid') {
        throw new HttpException('after must be a whole number of 0 or more', HttpStatus.BAD_REQUEST);
      }
      const liveAfter = streamPosOf(req.query?.live);
      if (liveAfter === 'invalid') {
        throw new HttpException('live must be 0 or a stream position such as 1730000000000-0', HttpStatus.BAD_REQUEST);
      }
      // The run must be this organization's and this agent's before any of
      // it is sent. This route used to stream whatever run id it was given.
      await this.runtimeService.getRun(runId, organization.id, agent.id);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      if (resumeAfter !== null) res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const abortController = new AbortController();
      req.on('close', () => abortController.abort());

      try {
        await writeRunStream(this.runtimeService, runId, res, abortController.signal, resumeAfter, liveAfter);
      } catch {
        // stream ended or aborted
      }

      if (!res.writableEnded) res.end();
      return;
    }

    if (req.method === 'POST' && subAction === 'input') {
      await this.runtimeService.sendInput(runId, organization.id, body.input || body.message);
      return res.json({ success: true });
    }

    if (req.method === 'POST' && subAction === 'cancel') {
      await this.runtimeService.cancelRun(runId, organization.id);
      return res.json({ success: true });
    }

    throw new HttpException(`Unknown runs action: ${subAction}`, HttpStatus.NOT_FOUND);
  }

  /**
   * POST /:orgSlug/:agentSlug/executions/:executionId/cancel
   *
   * The workflow counterpart of /runs/:id/cancel. A workflow run is an
   * AgentExecution, not an AgentRun, so the runs route could never stop
   * one: a client that cancelled without dropping its connection left the
   * pipeline running and billing.
   *
   * Same authentication (already done by the caller), same org scoping and
   * the same "wrong org reads as not found" answer as the runs route;
   * additionally asserts the execution belongs to the agent this URL names.
   */
  private async handleAgentExecutions(
    agent: Agent,
    organization: Organization,
    req: Request,
    res: Response,
    action: string,
    // Appended last, and only so the cancel below can name who did it on
    // the audit row.
    apiKey?: ApiKey,
  ) {
    const parts = action.split('/');
    const executionId = parts[1];
    const subAction = parts[2];

    if (req.method === 'POST' && executionId && subAction === 'cancel') {
      if (!this.cancellations) {
        throw new HttpException('Execution cancellation is unavailable', HttpStatus.SERVICE_UNAVAILABLE);
      }
      const execution = await this.cancellations.cancel(
        executionId,
        organization.id,
        agent.id,
        apiKey?.userId,
      );
      return res.json({
        success: true,
        data: { id: execution.id, status: execution.status },
      });
    }

    throw new HttpException(
      `Unknown executions action: ${subAction ?? ''}`,
      HttpStatus.NOT_FOUND,
    );
  }

  private async getConversationMessages(convId: string, organizationId: string, res: Response) {
    const Conversation = (await import('../../entities/conversation.entity')).Conversation;
    const Message = (await import('../../entities/message.entity')).Message;
    const convRepo = this.agentRepository.manager.getRepository(Conversation);
    const msgRepo = this.agentRepository.manager.getRepository(Message);

    const conv = await convRepo.findOne({ where: { id: convId, organizationId } as any });
    if (!conv) {
      throw new HttpException('Conversation not found', HttpStatus.NOT_FOUND);
    }

    const messages = await msgRepo.find({
      where: { conversationId: convId },
      order: { createdAt: 'ASC' },
      select: { id: true, role: true, content: true, createdAt: true },
    });

    return res.json({
      success: true,
      data: messages.map(m => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      })),
    });
  }
}
