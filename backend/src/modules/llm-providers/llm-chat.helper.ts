import { Injectable, Logger, NotFoundException, BadRequestException, Inject, Optional, forwardRef } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { callOpenAIStream, callAnthropicStream, callPerplexityStream, callVertexStream } from './providers';
import { LlmProvider, LlmProviderType } from '../../entities/llm-provider.entity';
import { outputCapFromError } from './output-limit';
import { Conversation } from '../../entities/conversation.entity';
import { Message, MessageRole, MessageType, MessageStatus } from '../../entities/message.entity';
import { Tool, ToolStatus } from '../../entities/tool.entity';
import { ToolExecutorService } from '../tools/tool-executor.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { LlmModelsHelper, priceWith } from './llm-models.helper';
import { LlmStatsHelper } from './llm-stats.helper';
import { LlmChatRunnerHelper } from './llm-chat-runner.helper';
import { DefaultModelResolver } from './default-model.resolver';
import { ModelNotFoundError, isModelNotFoundResponse, vendorMessage } from './model-errors';

import { LlmProvidersService } from './llm-providers.service';
import { ChatRequest, ChatResponse, StreamChunk } from './dto/llm-providers.dto';
import { safeErrorBody, safeErrorMessage, extractUpstreamErrorMessage, healthGateError, isHealthGateMessage } from './llm-providers.service';
import { EnvelopeCryptoService } from '../kms/envelope-crypto.service';
import { preferredBinding, providerProfile } from './provider-profile';
import { assertModelAllowed } from './allowed-models';
import { ExecutionAccessService, type ExecutionPrincipal, asPrincipal } from '../../common/authorization/execution-access.service';
import { resolveTimeZone, withCurrentTime } from '../../common/utils/current-time';
import { getRequestContext } from '../../common/request-context';
import { OrganizationTimeZoneService } from './organization-time-zone.service';
import { Charge, Costs, chargeCosts, usdPart } from '../../common/money';
import { AbortedModelCallError, isAbort, roughTokens } from './aborted-call';

@Injectable()
export class LlmChatHelper {
  private readonly logger = new Logger(LlmChatHelper.name);

  constructor(
    @InjectRepository(LlmProvider)
    private readonly llmProviderRepository: Repository<LlmProvider>,
    @InjectRepository(Conversation)
    private readonly conversationRepository: Repository<Conversation>,
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Tool)
    private readonly toolRepository: Repository<Tool>,
    @Inject(forwardRef(() => ToolExecutorService))
    private readonly toolExecutorService: ToolExecutorService,
    private readonly auditLogService: AuditLogService,
    private readonly modelsHelper: LlmModelsHelper,
    @Inject(forwardRef(() => LlmProvidersService))
    @Inject(forwardRef(() => LlmProvidersService))
    private readonly providers: LlmProvidersService,
    private readonly stats: LlmStatsHelper,
    private readonly runner: LlmChatRunnerHelper,
    private readonly defaultModels: DefaultModelResolver,

    private readonly envelopeCrypto: EnvelopeCryptoService,
    // Filters the tools a turn offers to what its principal may run.
    // Optional for hand-built specs; the tool executor refuses the rest
    // at call time either way.
    @Optional() private readonly executionAccess?: ExecutionAccessService,
    // The organization's time zone, for a request with `currentTime`.
    // Optional for hand-built specs, which are told the date in UTC.
    @Optional() private readonly timeZones?: OrganizationTimeZoneService,
  ) {}

  /** The tools of `tools` the principal may run; everything when the check is not wired. */
  private async offeredTools(tools: Tool[], principal: ExecutionPrincipal): Promise<Tool[]> {
    return this.executionAccess ? this.executionAccess.filterExecutable(principal, tools) : tools;
  }

  /**
   * A request with `currentTime` gets today's date in its system prompt
   * (common/utils/current-time.ts), on the clock of whoever the call is
   * for: the time zone the scope carries (a browser's, a schedule's, the
   * run's), else that person's profile zone, else the organization's
   * (OrganizationTimeZoneService.zoneFor). As of now, or as of the moment
   * it names. Added once: a prompt that already has it is left alone.
   */
  private async datedRequest(request: ChatRequest, organizationId: string): Promise<ChatRequest> {
    if (!request?.currentTime) return request;
    const scope = getRequestContext();
    const clock = { timeZone: scope?.clock?.timeZone ?? null, userId: scope?.clock?.userId ?? scope?.userId ?? null };
    const zone = this.timeZones ? await this.timeZones.zoneFor(organizationId, clock) : resolveTimeZone(clock.timeZone);
    const named = request.currentTime === true ? null : new Date(request.currentTime as Date | string);
    const at = named && !Number.isNaN(named.getTime()) ? named : new Date();
    return { ...request, messages: withCurrentTime(request.messages, at, zone) };
  }

  /**
   * One chat turn. `caller` is who the call acts as: a user id, or a run's
   * ExecutionPrincipal. A run passes its principal so that everything the
   * turn reaches -- the provider, a routed candidate, the provider's keys,
   * the tools the model calls -- is judged by the scope the run inherited
   * (a gateway run by its gateway's team), never by the run row's user.
   * Omitted, the call acts for nobody: organization rows only.
   */
  async chat(
    providerId: string | null | undefined,
    request: ChatRequest,
    organizationId: string,
    caller?: string | ExecutionPrincipal,
  ): Promise<ChatResponse> {
    const principal = asPrincipal(caller);
    // The user the conversation is recorded under; a gateway is none.
    const userId = principal.kind === 'user' ? (principal.userId ?? undefined) : undefined;
    request = await this.datedRequest(request, organizationId);
    try {
      // With a routing policy the catalog chooses the model. The head of
      // the plan stands in as the session's provider; the runner walks the
      // whole chain and stamps the answering card on the response.
      const provider = providerId
        // Another user's private provider (or any private provider, for a
        // call attributed to nobody), and a team provider outside the
        // principal's team, are not found.
        ? await this.providers.getProvider(providerId, organizationId, true, principal)
        : await this.runner.headProviderForRoute(organizationId, request, principal);

      // The starter connection says why it refuses (allowance used up, email
      // not verified) before the health gate would only say "not healthy".
      if (!request.routing) await this.runner.assertStarterUsable?.(provider, { countRate: false });
      if (!provider.isHealthy && !request.routing) {
        throw healthGateError(provider);
      }

      // Get or create session
      let session: Conversation;
      if (request.sessionId) {
        session = await this.conversationRepository.findOne({
          where: { id: request.sessionId, organizationId },
        });
        if (!session) {
          throw new NotFoundException('Session not found');
        }
      } else {
        session = Conversation.createConversation({
          providerId: provider.id,
          organizationId,
          gatewayId: request.gatewayId,
          userId,

          context: {
            model: request.model || provider.configuration.model,
            maxTokens: request.maxTokens || provider.configuration.maxTokens,
            temperature: request.temperature ?? provider.configuration.temperature,
            topP: request.topP ?? provider.configuration.topP,
            topK: request.topK ?? provider.configuration.topK,
            frequencyPenalty: request.frequencyPenalty ?? provider.configuration.frequencyPenalty,
            presencePenalty: request.presencePenalty ?? provider.configuration.presencePenalty,
            stopSequences: request.stopSequences,
            toolsEnabled: (request.tools && request.tools.length > 0) || (request.toolIds && request.toolIds.length > 0),
          },
        });
        session = await this.conversationRepository.save(session);
      }

      // Resolve toolIds to tool entities directly if provided
      let tools: Tool[] = [];
      // Only tools the principal may run are offered to the model: a team
      // tool's name, description and schema stay with its team. And only
      // active ones: a tool turned off or deleted is not offered, as for an
      // agent's own tools (agents/agent-tool-scope.ts).
      if (request.toolIds && request.toolIds.length > 0) {
        tools = await this.offeredTools(await this.toolRepository.find({
          where: request.toolIds.map(id => ({ id, organizationId, status: ToolStatus.ACTIVE })),
        }), principal);
      } else {
        // Prepare tools from inline tool definitions
        tools = await this.offeredTools(await this.runner.prepareTools(request.tools || [], organizationId), principal);
      }

      // Make API call to LLM provider
      let response = await this.runner.callLlmProvider(provider, request, session, tools, principal);

      // Agentic tool call loop: execute tools and send results back until LLM is done
      let toolRound = 0;
      const maxToolRounds = 5;
      const currentMessages = [...request.messages];

      while (response.message.toolCalls && response.message.toolCalls.length > 0 && toolRound < maxToolRounds && !request.skipToolExecution) {
        toolRound++;
        this.logger.log(`[CHAT] Tool call round ${toolRound}: ${response.message.toolCalls.length} tool(s)`);

        // Execute each tool call
        await this.runner.executeToolCalls(
          response.message.toolCalls,
          session,
          organizationId,
          request.signal,
          principal,
        );

        // Save the assistant's tool-call message
        await this.messageRepository.save(this.messageRepository.create({
          conversationId: session.id,
          role: MessageRole.ASSISTANT,
          type: MessageType.TOOL_CALL,
          content: response.message.content || '',
          toolCalls: response.message.toolCalls,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          cost: response.cost * 100,
          charge: response.charge ?? null,
          responseTime: response.responseTime,
          model: response.model,
          finishReason: response.message.finishReason,
          status: MessageStatus.COMPLETED,
          ...(response.message.providerContent ? { metadata: { providerContent: response.message.providerContent } } : {}),
        }));

        session.addMessage(response.usage.inputTokens, response.usage.outputTokens, response.cost * 100);
        session.addToolCall(true);

        // Build follow-up messages with tool results
        currentMessages.push({
          role: MessageRole.ASSISTANT,
          content: response.message.content || '',
          toolCalls: response.message.toolCalls,
          // The turn as the vendor returned it (thinking included), sent back with its calls.
          ...(response.message.providerContent ? { providerContent: response.message.providerContent } : {}),
        });

        for (const tc of response.message.toolCalls) {
          currentMessages.push({
            role: MessageRole.TOOL,
            content: tc.result != null ? (typeof tc.result === 'string' ? tc.result : JSON.stringify(tc.result)) : 'Tool executed successfully',
            toolCallId: tc.id,
          });
        }

        // Call LLM again with tool results
        const followUpRequest = { ...request, messages: currentMessages };
        response = await this.runner.callLlmProvider(provider, followUpRequest, session, tools, principal);
      }

      // Save final message to database
      const message = this.messageRepository.create({
        conversationId: session.id,
        role: response.message.role,
        type: response.message.toolCalls?.length > 0 ? MessageType.TOOL_CALL : MessageType.TEXT,
        content: response.message.content,
        toolCalls: response.message.toolCalls,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cost: response.cost * 100,
        charge: response.charge ?? null,
        responseTime: response.responseTime,
        model: response.model,
        finishReason: response.message.finishReason,
        status: MessageStatus.COMPLETED,
      });

      const savedMessage = await this.messageRepository.save(message);

      // Update session stats atomically. The old path was
      // `session.addMessage(...) + session.addToolCall(...) +
      // conversationRepository.save(session)` — a classic
      // read-modify-write race. Two concurrent chats against the
      // same session would both read the old counters, both
      // compute `+1` / `+ cost`, both save, and one increment
      // would be silently lost. Replaced with a single atomic
      // SQL UPDATE via bumpSessionStats.
      const hasToolCalls = (response.message.toolCalls?.length || 0) > 0;
      await this.stats.bumpSessionStats(session.id, {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cost: response.cost * 100,
        costs: response.costs,
        toolCall: hasToolCalls,
        toolCallSuccess: hasToolCalls,
      });

      // Same race existed on provider stats — replace with atomic
      // SQL UPDATE via bumpProviderStats.
      await this.stats.bumpProviderStats(provider.id, {
        tokens: response.usage.totalTokens,
        cost: response.cost * 100,
        costs: response.costs,
        success: true,
      });

      return {
        ...response,
        conversationId: session.id,
        messageId: savedMessage.id,
      };

    } catch (error) {
      const safeBody = safeErrorBody(error.response?.data);
      const safeMsg = safeErrorMessage(error);
      this.logger.error(
        `Chat request failed: ${safeMsg}` +
        (safeBody ? ` response_body=${safeBody}` : ''),
        error.stack,
      );

      // Update provider error stats + lastError atomically. The
      // old path loaded the provider, mutated it, and called
      // save(provider) — racing with any concurrent writer on the
      // same row. Use a scoped partial UPDATE instead.
      //
      // lastError gets the UPSTREAM provider message (redacted) —
      // not the bare axios transport line, and never our own
      // health-gate wording, which would overwrite the real upstream
      // error with a circular "not healthy" note.
      const upstreamMsg = extractUpstreamErrorMessage(error);
      try {
        await this.stats.bumpProviderStats(providerId, {
          tokens: 0,
          cost: 0,
          success: false,
        });
        if (!isHealthGateMessage(upstreamMsg)) {
          await this.llmProviderRepository.update(
            { id: providerId, organizationId },
            { lastError: upstreamMsg, lastErrorAt: new Date() },
          );
        }
      } catch (updateError: any) {
        this.logger.warn(`Failed to update provider error stats: ${updateError.message}`);
      }

      throw error;
    }
  }

  /**
   * Streaming variant of chat(). Calls the LLM provider with
   * streaming enabled, invoking `onChunk` for each content delta.
   * Returns the same ChatResponse as chat() with the full
   * accumulated response.
   *
   * Falls back to non-streaming chat() for providers that don't
   * support streaming (Google, Cohere, HuggingFace, Custom).
   *
   * The onChunk callback is optional — if omitted, this behaves
   * identically to chat() but uses the streaming transport where
   * available. The agent runtime uses onChunk to emit llm.chunk
   * SSE events in real time.
   */
  async chatStream(
    providerId: string | null | undefined,
    request: ChatRequest,
    organizationId: string,
    caller?: string | ExecutionPrincipal,
    onChunk?: (chunk: StreamChunk) => void,
  ): Promise<ChatResponse> {
    // Who the call acts as; see chat().
    const principal = asPrincipal(caller);
    const userId = principal.kind === 'user' ? (principal.userId ?? undefined) : undefined;
    request = await this.datedRequest(request, organizationId);
    // If no chunk callback, or skipToolExecution is false (agentic loop),
    // fall through to the non-streaming path to avoid complexity.
    if (!onChunk) {
      return this.chat(providerId, request, organizationId, principal);
    }

    const startTime = Date.now();

    // What has streamed so far, so a call its run's cancel aborts records
    // what it cost as far as it got (aborted-call.ts).
    const streamed = { chars: 0, started: false };
    const forward = onChunk;
    onChunk = (chunk: StreamChunk) => {
      if (chunk.content) streamed.chars += chunk.content.length;
      if (chunk.toolCalls?.length) streamed.chars += JSON.stringify(chunk.toolCalls).length;
      if (chunk.content || chunk.toolCalls?.length) streamed.started = true;
      forward(chunk);
    };

    const originalRequest = request;
    // The provider the stream went to, for a refusal of its output limit (below).
    let wireProvider: LlmProvider | undefined;
    try {
      // A routing policy picks the head of the plan here: a stream cannot
      // move to the next candidate once tokens have gone out, so the walk
      // that the non-streaming path does is limited to this first choice.
      const routed = request.routing ? await this.runner.planRouteHead(organizationId, request, principal) : null;
      // The caller must be allowed to use this provider: another user's
      // private provider -- or any private one, when no user is known --
      // is not found, and so is a team provider outside the principal's team.
      const provider = routed ? routed.provider : await this.providers.getProvider(providerId as string, organizationId, true, principal);
      wireProvider = provider;
      // The starter connection says why it refuses (allowance used up, email
      // not verified) before the health gate would only say "not healthy".
      await this.runner.assertStarterUsable?.(provider, { countRate: false });
      if (routed) {
        request = { ...request, model: routed.candidate.vendorModelId, routing: undefined };
      } else if (!provider.isHealthy) {
        throw healthGateError(provider);
      }
      // Determine if the provider supports streaming
      // Every type whose dispatch has a streaming implementation. A type
      // absent here falls back to a non-streaming call rather than
      // failing, but it must then also be absent from the switch below.
      //
      // Every chat-completions vendor streams through callOpenAIStream, so
      // membership is derived from the protocol rather than listed by
      // hand. The names below are the ones with no profile or a protocol
      // of their own.
      const profile = providerProfile(provider.type);
      const supportsStreaming =
        (profile && preferredBinding(profile).protocol === 'chat_completions') ||
        [
          LlmProviderType.AZURE_OPENAI,
          LlmProviderType.HUGGINGFACE,
          LlmProviderType.OLLAMA,
          LlmProviderType.ANTHROPIC,
          LlmProviderType.PERPLEXITY,
          LlmProviderType.VERTEX_AI,
        ].includes(provider.type);

      if (!supportsStreaming) {
        // Fall back to non-streaming for unsupported providers.
        //
        // With the ORIGINAL request, the way the safety net below already
        // does. The local `request` has had its routing policy erased and
        // its model pinned to the head of the plan a few lines up, and
        // `providerId` is undefined on a routed call -- so handing that to
        // chat() made it re-plan with an EMPTY policy: privacyTier,
        // regions, capabilities and the price ceiling were all silently
        // dropped, the provider came from the unconstrained plan while the
        // model id came from the constrained one, and nothing stamped the
        // routing attribution on the response, the node result or the
        // audit log. Gemini and custom endpoints are the types that take
        // this branch.
        return this.chat(providerId, originalRequest, organizationId, principal);
      }

      // Get or create session
      let session: Conversation;
      if (request.sessionId) {
        session = await this.conversationRepository.findOne({
          where: { id: request.sessionId, organizationId },
        });
        if (!session) {
          throw new NotFoundException('Session not found');
        }
      } else {
        session = Conversation.createConversation({
          providerId: provider.id,
          organizationId,
          gatewayId: request.gatewayId,
          userId,
          context: {
            model: request.model || provider.configuration.model,
            maxTokens: request.maxTokens || provider.configuration.maxTokens,
            temperature: request.temperature ?? provider.configuration.temperature,
            topP: request.topP ?? provider.configuration.topP,
            topK: request.topK ?? provider.configuration.topK,
            frequencyPenalty: request.frequencyPenalty ?? provider.configuration.frequencyPenalty,
            presencePenalty: request.presencePenalty ?? provider.configuration.presencePenalty,
            stopSequences: request.stopSequences,
            toolsEnabled: (request.tools && request.tools.length > 0) || (request.toolIds && request.toolIds.length > 0),
          },
        });
        session = await this.conversationRepository.save(session);
      }

      // Resolve tools.
      //
      // Agent-runtime callers pass skipToolExecution: true together
      // with fully-inline tool defs (built-ins like request_approval /
      // wait, plus sub-agent function shims) that have no DB Tool
      // row. Re-resolving by name through prepareTools would silently
      // drop those — which is how request_approval ended up unreachable
      // in the dashboard's autonomous-agent flow. When the caller has
      // already inlined the shape, hand it to the provider verbatim
      // (the provider only reads .name / .description / .parameters).
      let tools: Tool[] = [];
      if (request.toolIds && request.toolIds.length > 0) {
        tools = await this.offeredTools(await this.toolRepository.find({
          where: request.toolIds.map(id => ({ id, organizationId, status: ToolStatus.ACTIVE })),
        }), principal);
      } else if (request.skipToolExecution && Array.isArray(request.tools) && request.tools.length > 0) {
        tools = request.tools.map(t => ({
          name: t.name,
          description: (t as any).description ?? '',
          parameters: (t as any).parameters ?? { type: 'object', properties: {} },
        })) as unknown as Tool[];
      } else {
        tools = await this.offeredTools(await this.runner.prepareTools(request.tools || [], organizationId), principal);
      }

      // Price on the model that goes on the wire, not on the provider's
      // configured one: a routed stream reassigns request.model to the
      // candidate's vendor id just above, and this closure reads it at
      // call time so the reassignment below is picked up too.
      let streamCharge: Charge | undefined;
      const costFn = (p: LlmProvider, inputTokens: number, outputTokens: number) => {
        streamCharge = priceWith(this.modelsHelper, p, inputTokens, outputTokens, request.model);
        return usdPart(streamCharge);
      };
      // Streaming bypasses the runner, so settle the model here the same
      // way: configured, else the vendor's current list. Never a literal.
      if (!request.model) {
        request = { ...request, model: await this.defaultModels.resolve(provider) };
      }
      assertModelAllowed(provider, request.model);
      // A model priced in a currency no spending limit here covers is refused before the call.
      this.runner.assertPricedWithinLimits?.(provider, request.model);
      // The files a message refers to, as this model can read them.
      request = await this.runner.resolveAttachments(organizationId, provider, request);
      // As much room to write as the model has, unless the call says less (output-limit.ts).
      request = await this.runner.resolveOutputLimit(organizationId, provider, request);
      let response: ChatResponse;


      // Streaming dispatches straight to callOpenAIStream/callAnthropicStream
      // (bypassing runner.callLlmProvider), so warm the org's DEK here too
      // before the sync getAuthHeaders read. No-op for non-KMS orgs.
      await this.envelopeCrypto.warmOrg(provider.organizationId);
      // And resolve its keys as the principal, as the runner does for a
      // non-streaming call: a team or private connection behind the
      // provider is used only for whom it is scoped to.
      await this.runner.resolveProviderSecrets(provider, principal);
      // This call counts toward the starter connection's per-minute limit.
      await this.runner.assertStarterUsable?.(provider);

      if (profile && preferredBinding(profile).protocol === 'chat_completions') {
        response = await callOpenAIStream(provider, request, session, tools, startTime, costFn, onChunk);
      } else {
      switch (provider.type) {
        // The chat-completions vendors with no profile of their own.
        case LlmProviderType.AZURE_OPENAI:
        case LlmProviderType.HUGGINGFACE:
        case LlmProviderType.OLLAMA:
          response = await callOpenAIStream(provider, request, session, tools, startTime, costFn, onChunk);
          break;
        case LlmProviderType.ANTHROPIC:
          response = await callAnthropicStream(provider, request, session, tools, startTime, costFn, onChunk);
          break;
        case LlmProviderType.PERPLEXITY:
          response = await callPerplexityStream(provider, request, session, tools, startTime, costFn, onChunk);
          break;
        case LlmProviderType.VERTEX_AI:
          response = await callVertexStream(provider, request, session, tools, startTime, costFn, onChunk);
          break;
        default:
          // Should not reach here due to supportsStreaming check, but safety net
        return this.chat(providerId, originalRequest, organizationId, principal);
      }
      }

      // The full price in its own currency, and the same as a map, the
      // shape every total adds up (common/money.ts).
      if (streamCharge) response.charge = streamCharge;
      response.costs = chargeCosts(streamCharge ?? { amount: response.cost || 0, currency: 'USD' });
      // A call on the starter connection counts against the organization's allowance.
      await this.runner.recordStarterSpend?.(provider, response.cost);
      // Save final message to database
      const message = this.messageRepository.create({
        conversationId: session.id,
        role: response.message.role,
        type: response.message.toolCalls?.length > 0 ? MessageType.TOOL_CALL : MessageType.TEXT,
        content: response.message.content,
        toolCalls: response.message.toolCalls,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cost: response.cost * 100,
        charge: response.charge ?? null,
        responseTime: response.responseTime,
        model: response.model,
        finishReason: response.message.finishReason,
        status: MessageStatus.COMPLETED,
      });

      const savedMessage = await this.messageRepository.save(message);

      // Update session stats atomically
      const hasToolCalls = (response.message.toolCalls?.length || 0) > 0;
      await this.stats.bumpSessionStats(session.id, {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        cost: response.cost * 100,
        costs: response.costs,
        toolCall: hasToolCalls,
        toolCallSuccess: hasToolCalls,
      });

      // Update provider stats atomically
      await this.stats.bumpProviderStats(provider.id, {
        tokens: response.usage.totalTokens,
        cost: response.cost * 100,
        costs: response.costs,
        success: true,
      });

      const routing = routed
        ? {
            modelId: routed.candidate.modelId,
            modelVersionId: routed.candidate.modelVersionId,
            vendorModelId: routed.candidate.vendorModelId,
            providerId: routed.candidate.card.providerId,
            rationale: routed.candidate.rationale,
            attempt: 1,
            tried: [],
            rejected: routed.rejected,
          }
        : undefined;
      if (routing) {
        this.runner.recordRoute(organizationId, routing, {
          userId,
          conversationId: session.id,
          cost: response.cost,
          tokens: response.usage?.totalTokens,
        });
      }
      return {
        ...response,
        conversationId: session.id,
        messageId: savedMessage.id,
        ...(routing ? { routing } : {}),
      };
    } catch (error) {
      // Its run was cancelled (the signal fired): not a provider failure, so
      // nothing is marked on the provider. The call costs what it got to: the
      // prompt and what streamed once the vendor had started answering,
      // nothing before (aborted-call.ts).
      if (isAbort(error, request.signal)) {
        let spent = { cost: 0, costs: {} as Costs, tokens: 0, inputTokens: 0, outputTokens: 0 };
        if (streamed.started && wireProvider) {
          const inputTokens = roughTokens(request.messages);
          const outputTokens = Math.ceil(streamed.chars / 4);
          try {
            const charge = priceWith(this.modelsHelper, wireProvider, inputTokens, outputTokens, request.model);
            spent = { cost: usdPart(charge), costs: chargeCosts(charge), tokens: inputTokens + outputTokens, inputTokens, outputTokens };
          } catch {
            spent = { ...spent, tokens: inputTokens + outputTokens, inputTokens, outputTokens };
          }
        }
        throw new AbortedModelCallError(spent);
      }
      // A vendor that refuses the output limit says what it allows
      // ("max_tokens is too large: 1048576. This model supports at most
      // 262144 completion tokens", Mistral code 3058). Nothing has gone
      // out yet: remember it for the model and stream once more, which
      // then asks for no more (output-limit.ts). Once: the second call's
      // limit is the stated one, so a second refusal is not retried.
      const refusedStatus = error.response?.status || error.status;
      const statedCap = refusedStatus === 400 || refusedStatus === 422 ? outputCapFromError(error) : null;
      if (wireProvider && request.model && statedCap && (request.maxTokens === undefined || statedCap < request.maxTokens)) {
        await this.runner.learnOutputCap(wireProvider, request.model, statedCap);
        this.logger.warn(`Retrying the stream with the output limit the vendor states: ${statedCap} tokens`);
        return this.chatStream(providerId, originalRequest, organizationId, principal, onChunk);
      }
      const safeBody = safeErrorBody(error.response?.data);
      const safeMsg = safeErrorMessage(error);
      this.logger.error(
        `Chat stream request failed: ${safeMsg}` +
        (safeBody ? ` response_body=${safeBody}` : ''),
        error.stack,
      );

      // Persist the UPSTREAM provider message (redacted) — and never
      // our own health-gate wording, which would overwrite the real
      // upstream error with a circular "not healthy" note.
      const upstreamMsg = extractUpstreamErrorMessage(error);
      try {
        await this.stats.bumpProviderStats(providerId, {
          tokens: 0,
          cost: 0,
          success: false,
        });
        if (!isHealthGateMessage(upstreamMsg)) {
          await this.llmProviderRepository.update(
            { id: providerId, organizationId },
            { lastError: upstreamMsg, lastErrorAt: new Date() },
          );
        }
      } catch (updateError: any) {
        this.logger.warn(`Failed to update provider error stats: ${updateError.message}`);
      }

      // A retired model id is not transient; hand callers the typed error
      // so schedules stop and the UI can say which model to replace.
      const status = error.response?.status || error.status;
      if (isModelNotFoundResponse(status, error.response?.data)) {
        this.defaultModels.invalidate(providerId);
        throw new ModelNotFoundError(
          request.model ?? 'unknown',
          providerId,
          undefined,
          vendorMessage(error.response?.data),
        );
      }
      // An account out of credits: the provider is marked unhealthy with the
      // reason, its models leave the lists, and the run fails saying so
      // (agent runs stream, so this path must do what callWithRetries does).
      const noCredits = wireProvider ? this.runner.outOfCreditsFrom(wireProvider, error) : null;
      if (noCredits) throw noCredits;
      throw error;
    }
  }



}