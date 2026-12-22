import { AgentApiAccessService } from './agent-api-access.service';
import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  Res,
  Req,
  Logger,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  Optional,
  HttpCode,
  Param,
  Inject,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBody, ApiBearerAuth } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InjectRedis } from '@nestjs-modules/ioredis';
import * as Redis from 'ioredis';
import { Response, Request } from 'express';

import { ApiKey } from '../../entities/api-key.entity';
import { AgentsService } from './agents.service';
import { AgentExecutionEngine } from './agent-execution.engine';
import { AgentOpenAIStreamHelper } from './agent-openai-stream.helper';
import {
  CompatRateLimiter,
  type CompatRateLimitInfo,
} from './compat-rate-limit.helper';
import {
  compatRunMetadata,
  keepsClientSystem,
  renderConversation,
  requestedMaxTokens,
  unsupportedOpenAIField,
  clientToolsIgnored,
  CLIENT_TOOLS_IGNORED_HEADER,
  withSamplingOverrides,
} from './compat-conversation.helper';
import { agentsForKey, authenticateCompatKey, readableModelId, resolveCompatAgent, touchCompatKeyLastUsed } from './compat-auth.helper';

/** The slug of the key's organization, when the key row carries it. */
function orgSlugOf(apiKey: ApiKey): string | null {
  return ((apiKey as any)?.organization?.slug as string | undefined) ?? null;
}
import { ExecutionAccessService } from '../../common/authorization/execution-access.service';
import { HOSTED_MODEL_TOKENS, type HostedModelTokens, presentedToken } from '../hosted-runners/hosted-model-token.contract';
import { ModelPassThroughService } from './model-pass-through.service';
import { BudgetExceededException } from '../budgets/budget-exceeded.exception';

/** Maximum request body size in bytes (1 MB). */
const MAX_BODY_SIZE_BYTES = 1 * 1024 * 1024;

/** Maximum number of messages in a single request. */
const MAX_MESSAGES = 100;

/** Maximum content length per message (100 KB). */
const MAX_MESSAGE_CONTENT_LENGTH = 100 * 1024;

@Controller('v1')
@ApiTags('OpenAI Compatible')
export class AgentOpenAICompatController {
  private readonly logger = new Logger(AgentOpenAICompatController.name);

  /** Per-key fixed-window limiter, shared with the Anthropic-compatible route. */
  private readonly rateLimiter: CompatRateLimiter;

  constructor(
    private readonly agentsService: AgentsService,
    private readonly executionEngine: AgentExecutionEngine,
    @InjectRepository(ApiKey)
    private readonly apiKeyRepository: Repository<ApiKey>,
    private readonly stream: AgentOpenAIStreamHelper,
    // Optional so unit tests (and any Redis-less boot) construct cleanly and
    // fall back to the per-pod in-memory counter. In production Redis is
    // wired by RedisModule, giving a window shared across replicas.
    @Optional() @InjectRedis() private readonly redis?: Redis.Redis,
    // The team/private execution gate. @Optional() only to keep the
    // positional spec harnesses' order; a request refuses to run without it.
    @Optional() private readonly executionAccess?: ExecutionAccessService,
    @Optional() private readonly endpointAccess?: AgentApiAccessService,
    // Hosted pods' model tokens (hosted-runners). Optional: without hosted
    // runners a pod token is just an unknown key.
    @Optional() @Inject(HOSTED_MODEL_TOKENS) private readonly podTokens?: HostedModelTokens,
    // Where a pod token's calls go: the model pass-through, never an agent.
    @Optional() private readonly passThrough?: ModelPassThroughService,
  ) {
    this.rateLimiter = new CompatRateLimiter('openai_rl', this.logger, this.redis);
  }

  @Post('chat/completions')
  // Nest answers a POST with 201 by default, and the stream is written
  // through @Res(), so without this a completion came back "201 Created".
  @HttpCode(200)
  @ApiOperation({ summary: 'Create chat completion (OpenAI-compatible)' })
  @ApiBearerAuth()
  @ApiBody({ description: 'OpenAI-compatible chat completion request with model, messages, and optional stream flag' })
  @ApiResponse({ status: 200, description: 'Chat completion response in OpenAI format' })
  @ApiResponse({ status: 400, description: 'Invalid request (missing model, empty messages, etc.)' })
  @ApiResponse({ status: 401, description: 'Invalid or missing API key' })
  @ApiResponse({ status: 404, description: 'Agent/model not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async chatCompletions(
    @Body() body: any,
    @Headers('authorization') auth: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const requestStartTime = Date.now();
    let apiKeyLast4 = '????';
    let agentId = 'unknown';

    try {
      // A hosted pod's model token is tried first and, when it is one,
      // only: the call is the CLI's own, forwarded to an organization-wide
      // provider (the model pass-through), never an agent run.
      const podKey = await this.podTokens?.authenticate(presentedToken(auth));
      if (podKey) {
        if (!this.passThrough) throw new Error('The model pass-through is not configured');
        return await this.passThrough.forward(podKey, 'openai_chat', body, req, res);
      }

      // 0. Validate request body size
      this.validateRequestBodySize(body);

      // 1. Authenticate via Bearer token (API key)
      const apiKey = (await this.endpointAccess?.authenticateTarget(body?.model, req)) ?? (await this.authenticateApiKey(auth));
      apiKeyLast4 = this.getKeyLast4(auth);

      // Rate limit tracking
      const rateLimitInfo = await this.trackRequestCount(apiKey.id);
      this.setRateLimitHeaders(res, rateLimitInfo);

      if (rateLimitInfo.limited) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 429);
        return this.sendOpenAIError(res, 429, 'Rate limit exceeded. Please retry after a moment.', 'rate_limit_error', 'rate_limit_exceeded');
      }

      // 2. Extract agent from model field: "agent:uuid" or "agent:name"
      if (!body.model) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 400);
        return this.sendOpenAIError(res, 400, 'model is required', 'invalid_request_error', 'model_required');
      }

      // 3. Validate messages
      this.validateMessages(body);

      // 3b. Refuse, by name, the fields this endpoint cannot honour: a field
      //     accepted and then dropped leaves a caller with a silently different
      //     answer and nothing to debug. Client-declared tools are the
      //     exception: a coding harness sends its own on every request, and
      //     the agent runs its own instead. They are ignored, and the response
      //     says how many (CLIENT_TOOLS_IGNORED_HEADER).
      const unsupported = unsupportedOpenAIField(body);
      if (unsupported) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 400, `unsupported=${unsupported.param}`);
        return this.sendOpenAIError(
          res,
          400,
          unsupported.message,
          'invalid_request_error',
          'unsupported_parameter',
          unsupported.param,
        );
      }
      const ignoredTools = clientToolsIgnored(body);
      if (ignoredTools > 0) res.setHeader(CLIENT_TOOLS_IGNORED_HEADER, String(ignoredTools));

      if (!this.executionAccess) throw new Error('Agent execution access check is not configured');
      const resolved = await resolveCompatAgent(this.agentsService, body.model, apiKey, this.executionAccess);
      agentId = resolved.id;

      // 4. Map OpenAI messages to agent input
      const { input, runMetadata } = this.mapOpenAIToAgentInput(body, req?.headers as any);

      // 4b. The caller's sampling, on a throwaway copy of the agent. Nothing
      //     is persisted; see withSamplingOverrides.
      const agent = withSamplingOverrides(resolved, {
        temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
        maxTokens: requestedMaxTokens(body),
      });

      // 5. Touch lastUsedAt (throttled, partial UPDATE; see touchCompatKeyLastUsed)
      await this.touchApiKeyLastUsed(apiKey);

      // 6. Execute (streaming or sync)
      if (body.stream) {
        return this.stream.handleStreaming(
          agent, input, apiKey, res,
          { req, apiKeyLast4, requestStartTime },
          (...args) => this.logRequest(...args),
          { includeUsage: body.stream_options?.include_usage === true, runMetadata },
        );
      } else {
        const result = await this.stream.handleSync(agent, input, apiKey, res, runMetadata);
        // handleSync answers 502 when the run did not complete, so read the
        // status back rather than logging every sync request as a 200.
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, res.statusCode || 200);
        return result;
      }
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 401);
        return this.sendOpenAIError(res, 401, error.message, 'authentication_error', 'invalid_api_key');
      }
      if (error instanceof NotFoundException) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 404);
        return this.sendOpenAIError(res, 404, error.message, 'invalid_request_error', 'model_not_found');
      }
      if (error instanceof BadRequestException) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 400);
        return this.sendOpenAIError(res, 400, error.message, 'invalid_request_error', 'bad_request');
      }
      // A spend budget set to reject. OpenAI answers an exhausted quota with
      // 429 insufficient_quota, which is what clients already branch on;
      // this was a 500 "Internal server error" that said nothing.
      if (error instanceof BudgetExceededException) {
        this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 429, 'budget');
        return this.sendOpenAIError(res, 429, error.message, 'insufficient_quota', 'insufficient_quota');
      }
      this.logger.error(`[CHAT_COMPLETIONS] Unexpected error: ${error.message}`, error.stack);
      this.logRequest(req, apiKeyLast4, agentId, requestStartTime, 500);
      return this.sendOpenAIError(res, 500, 'Internal server error', 'api_error', 'internal_error');
    }
  }

  @Get('models')
  @ApiOperation({ summary: 'List available models/agents (OpenAI-compatible)' })
  @ApiBearerAuth()
  @ApiResponse({ status: 200, description: 'List of available agents as OpenAI-compatible models' })
  @ApiResponse({ status: 401, description: 'Invalid or missing API key' })
  async listModels(
    @Headers('authorization') auth: string,
    @Res() res: Response,
    @Req() req: Request = undefined,
  ) {
    try {
      const podKey = await this.podTokens?.authenticate(presentedToken(auth));
      if (podKey) {
        // A pod lists the models of the organization-wide providers, not agents.
        const models = (await this.passThrough?.listModels(podKey.organizationId, podKey.userId)) ?? [];
        return res.json({ object: 'list', data: models.map((m) => ({ id: m.id, object: 'model', created: m.created, owned_by: m.ownedBy })) });
      }
      const apiKey = (await this.endpointAccess?.authenticateTarget(undefined, req)) ?? (await this.authenticateApiKey(auth));

      // Touch lastUsedAt (throttled partial update)
      await this.touchApiKeyLastUsed(apiKey);

      const agents = (apiKey as any).endpointAgent ? [(apiKey as any).endpointAgent].filter(a => a.status === 'active') : agentsForKey(await this.agentsService.findAllActive(apiKey.organizationId, apiKey.userId), apiKey).filter(a => !a.apiGatewayId);

      return res.json({ object: 'list', data: this.toModels(agents, orgSlugOf(apiKey)) });
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        return this.sendOpenAIError(res, 401, error.message, 'authentication_error', 'invalid_api_key');
      }
      this.logger.error(`[LIST_MODELS] Unexpected error: ${error.message}`, error.stack);
      return this.sendOpenAIError(res, 500, 'Internal server error', 'api_error', 'internal_error');
    }
  }

  /**
   * One model, as `client.models.retrieve(id)` asks for it. LangChain and
   * several agent frameworks call this to validate a model name before the
   * first completion; without the route they got a bare 404 for a model
   * the list had just returned.
   *
   * The same resolution as a completion, so it answers for exactly the
   * models a completion would run: anything else, a draft agent included,
   * is the not-found an unknown model gets.
   */
  @Get('models/:model')
  @ApiOperation({ summary: 'Retrieve one model/agent (OpenAI-compatible)' })
  @ApiBearerAuth()
  @ApiResponse({ status: 200, description: 'The agent as an OpenAI-compatible model' })
  @ApiResponse({ status: 401, description: 'Invalid or missing API key' })
  @ApiResponse({ status: 404, description: 'No such model for this key' })
  async retrieveModel(
    @Param('model') model: string,
    @Headers('authorization') auth: string,
    @Res() res: Response,
    @Req() req: Request = undefined,
  ) {
    try {
      const podKey = await this.podTokens?.authenticate(presentedToken(auth));
      if (podKey) {
        // A pod's CLI checks the model it was given: answered from the pass-through's list.
        const found = (await this.passThrough?.listModels(podKey.organizationId, podKey.userId))?.find((m) => m.id === model);
        if (!found) return this.sendOpenAIError(res, 404, `The model '${model}' does not exist or you do not have access to it.`, 'invalid_request_error', 'model_not_found');
        return res.json({ id: found.id, object: 'model', created: found.created, owned_by: found.ownedBy });
      }
      const apiKey = (await this.endpointAccess?.authenticateTarget(model, req)) ?? (await this.authenticateApiKey(auth));
      await this.touchApiKeyLastUsed(apiKey);
      if (!this.executionAccess) throw new Error('Agent execution access check is not configured');
      const agent = await resolveCompatAgent(this.agentsService, model, apiKey, this.executionAccess);
      return res.json(this.toModel(agent, orgSlugOf(apiKey)));
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        return this.sendOpenAIError(res, 401, error.message, 'authentication_error', 'invalid_api_key');
      }
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        return this.sendOpenAIError(res, 404, `The model '${model}' does not exist or you do not have access to it.`, 'invalid_request_error', 'model_not_found');
      }
      this.logger.error(`[RETRIEVE_MODEL] Unexpected error: ${error.message}`, error.stack);
      return this.sendOpenAIError(res, 500, 'Internal server error', 'api_error', 'internal_error');
    }
  }

  /**
   * An agent in the OpenAI model shape. `id` is `agent:<uuid>` unless a
   * readable id is given; `name` is the agent's own name, and `owned_by`
   * its organization's slug, so a harness's model picker shows something a
   * person recognises. `root` is always the uuid form.
   */
  private toModel(agent: { id: string; name?: string; createdAt: Date | string }, orgSlug?: string | null, id?: string) {
    return {
      id: id ?? `agent:${agent.id}`,
      object: 'model',
      created: Math.floor(new Date(agent.createdAt).getTime() / 1000),
      owned_by: orgSlug || 'almyty',
      ...(agent.name ? { name: agent.name } : {}),
      permission: [],
      root: `agent:${agent.id}`,
      parent: null,
    };
  }

  /**
   * Every agent twice: as `agent:<uuid>`, and as the readable
   * `agent:<org-slug>/<agent-slug>` the completion routes also accept --
   * left out for a slug two listed agents share, which would be ambiguous.
   */
  private toModels(agents: Array<{ id: string; name?: string; createdAt: Date | string }>, orgSlug?: string | null) {
    const readable = agents.map((a) => readableModelId({ name: a.name ?? '' }, orgSlug));
    const counts = new Map<string, number>();
    for (const r of readable) if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
    const out: ReturnType<AgentOpenAICompatController['toModel']>[] = [];
    agents.forEach((a, i) => {
      out.push(this.toModel(a, orgSlug));
      const r = readable[i];
      if (r && counts.get(r) === 1) out.push(this.toModel(a, orgSlug, r));
    });
    return out;
  }

  // ─── Request Validation ─────────────────────────────────────────────

  private validateRequestBodySize(body: any): void {
    // Client-declared tools are ignored (see clientToolsIgnored), so they do
    // not count: a coding harness's tool list alone can be hundreds of KB.
    const { tools: _tools, functions: _functions, ...counted } = body || {};
    const bodySize = JSON.stringify(counted).length;
    if (bodySize > MAX_BODY_SIZE_BYTES) {
      throw new BadRequestException(
        `Request body size (${bodySize} bytes) exceeds maximum allowed (${MAX_BODY_SIZE_BYTES} bytes)`,
      );
    }
  }

  private validateMessages(body: any): void {
    const messages = body.messages;
    if (!messages || !Array.isArray(messages)) {
      throw new BadRequestException('messages must be an array');
    }

    if (messages.length === 0) {
      throw new BadRequestException('messages array must not be empty');
    }

    if (messages.length > MAX_MESSAGES) {
      throw new BadRequestException(
        `messages array length (${messages.length}) exceeds maximum allowed (${MAX_MESSAGES})`,
      );
    }

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') {
        throw new BadRequestException(`messages[${i}] must be an object`);
      }
      if (!msg.role) {
        throw new BadRequestException(`messages[${i}].role is required`);
      }
      // Validate content length (content can be string or array)
      const contentStr = typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content || '');
      if (contentStr.length > MAX_MESSAGE_CONTENT_LENGTH) {
        throw new BadRequestException(
          `messages[${i}].content length (${contentStr.length}) exceeds maximum allowed (${MAX_MESSAGE_CONTENT_LENGTH})`,
        );
      }
    }
  }

  // ─── Rate Limiting ──────────────────────────────────────────────────
  //
  // The implementation moved to CompatRateLimiter so /v1/messages shares it
  // instead of running with only the global 100/60s throttler default. These
  // stay as thin delegations.

  private trackRequestCount(apiKeyId: string): Promise<CompatRateLimitInfo> {
    return this.rateLimiter.track(apiKeyId);
  }

  private setRateLimitHeaders(res: Response, info: CompatRateLimitInfo): void {
    this.rateLimiter.setHeaders(res, info);
  }

  // ─── Request Logging ────────────────────────────────────────────────

  private logRequest(
    req: Request,
    apiKeyLast4: string,
    agentId: string,
    startTime: number,
    statusCode: number,
    extra?: string,
  ): void {
    const ip = req?.ip || req?.socket?.remoteAddress || 'unknown';
    const duration = Date.now() - startTime;
    this.logger.log(
      `[OPENAI_COMPAT] ip=${ip} key=***${apiKeyLast4} agent=${agentId} status=${statusCode} duration=${duration}ms${extra ? ` ${extra}` : ''}`,
    );
  }

  private getKeyLast4(authHeader: string): string {
    if (!authHeader) return '????';
    const token = authHeader.replace('Bearer ', '');
    return token.length >= 4 ? token.slice(-4) : token;
  }

  // ─── API key bookkeeping ─────────────────────────────────────────────

  /** Throttled, partial UPDATE; shared with /v1/messages (compat-auth.helper). */
  private touchApiKeyLastUsed(apiKey: ApiKey): Promise<void> {
    return touchCompatKeyLastUsed(this.apiKeyRepository, apiKey);
  }

  // ─── Authentication ──────────────────────────────────────────────────

  /** See compat-auth.helper: the same key policy as the Anthropic route. */
  private async authenticateApiKey(authHeader: string): Promise<ApiKey> {
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or invalid Authorization header');
    }
    return authenticateCompatKey(this.apiKeyRepository, authHeader.slice('Bearer '.length).trim());
  }

  /**
   * The request, in the shape the agent engine takes.
   *
   * `/v1/chat/completions` is stateless: the `messages` array IS the
   * conversation, resent whole on every turn. Handing the engine only the
   * last user line -- which is what this did -- made every multi-turn client
   * (the SDK's own chat loop, LangChain's ChatOpenAI, any web chat UI) talk to
   * an agent that could not see what had already been said, with no error and
   * no header to notice it from. The conversation is rendered into `message`
   * because that is the field every stock agent prompt binds; see
   * compat-conversation.helper for why a sibling field would not have worked.
   *
   * The client's system messages are set aside unless the request carries
   * KEEP_CLIENT_SYSTEM_HEADER: a coding harness's system prompt describes the
   * harness's tools, not the agent's. The run's metadata says who called and
   * what became of that prompt (compatRunMetadata).
   */
  private mapOpenAIToAgentInput(
    body: any,
    headers?: Record<string, unknown>,
  ): { input: Record<string, any>; runMetadata: Record<string, any> } {
    const all: any[] = body.messages || [];
    const dropSystem = !keepsClientSystem(headers);
    const conversation = renderConversation(all, undefined, { dropSystem });
    const messages = dropSystem ? all.filter((m) => m?.role !== 'system' && m?.role !== 'developer') : all;

    return {
      input: {
        message: conversation.message,
        latestMessage: conversation.latestMessage,
        ...(conversation.systemPrompt ? { systemPrompt: conversation.systemPrompt } : {}),
        messages,
        model: body.model,
        temperature: body.temperature,
        max_tokens: requestedMaxTokens(body),
      },
      runMetadata: compatRunMetadata(headers, conversation),
    };
  }

  private sendOpenAIError(
    res: Response,
    statusCode: number,
    message: string,
    type: string,
    code: string,
    param?: string,
  ) {
    return res.status(statusCode).json({
      error: {
        message,
        type,
        code,
        param: param ?? null,
      },
    });
  }
}
