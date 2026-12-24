import { BadRequestException, Injectable, Logger, Inject, Optional, forwardRef } from '@nestjs/common';

import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import {
  callOpenAI,
  callAnthropic,
  callGoogle,
  callPerplexity,
  callVertex,
  callCustomProvider,
} from './providers';
import { LlmProvider, LlmProviderType, LlmProviderConfig, OLLAMA_DEFAULT_URL, isOllamaCloudUrl } from '../../entities/llm-provider.entity';
import { Conversation } from '../../entities/conversation.entity';
import { Tool } from '../../entities/tool.entity';
import { ToolCall } from '../../entities/message.entity';
import { ToolExecutorService, ToolExecutionOptions } from '../tools/tool-executor.service';
import { ChatRequest, ChatResponse } from './dto/llm-providers.dto';
import { safeErrorBody, safeErrorMessage } from './llm-providers.service';
import { LlmModelsHelper, priceWith } from './llm-models.helper';
import { DefaultModelResolver } from './default-model.resolver';
import { ModelNotFoundError, ProviderOutOfCreditsError, isModelNotFoundResponse, isOutOfCredits, isOutOfCreditsResponse, retryAfterMs, vendorMessage } from './model-errors';
import { Charge, chargeCosts, usdPart } from '../../common/money';
import { assertCostGates, gateCurrencies } from '../../common/cost-caps';
import { getRequestContext } from '../../common/request-context';

/** The longest a vendor's Retry-After may ask a call to wait before it is retried, rather than failed. */
export const MAX_RETRY_AFTER_MS = 20_000;
import { batchAsync } from '../../common/utils/batch-async';

/**
 * How many of one model turn's tool calls run at once. Matches the bound the
 * agent runtime uses, so neither path can exhaust the connection pool.
 */
const TOOL_CALL_CONCURRENCY = 3;
import { ModelRouterService, NoRouteError, ResolvedCandidate, RouteAttribution } from '../model-catalog/routing/model-router.service';


import {
  validateUrl,
  validateUrlAllowingPrivate,
  ollamaPrivateUrlsAllowed,
} from '../../common/security/url-validator';
import { EnvelopeCryptoService } from '../kms/envelope-crypto.service';
import { LlmProviderSecretsHelper } from './llm-provider-secrets.helper';
import { assertModelAllowed } from './allowed-models';
import { connectFieldErrors, preferredBinding, providerProfile } from './provider-profile';
import { MessageAttachmentResolver } from './message-attachments.resolver';
import { OutputLimitResolver, outputCapFromError, rememberOutputCap } from './output-limit';
import { StarterModelService } from './starter-model.service';
import { allowanceUsedMessage } from './starter-model.config';
import { type ActingAs, type ExecutionPrincipal, asPrincipal, userPrincipal } from '../../common/authorization/execution-access.service';
import { LLM_CALL_CEILING_MS, providerCallTimeout } from './call-timeout';
import { getProviderDisplayName } from './llm-provider-catalog';

/** The provider as its owner knows it: the name they gave it, else the vendor's. */
export function providerDisplayName(provider: Pick<LlmProvider, 'name' | 'type'>): string {
  return provider.name?.trim() || getProviderDisplayName(provider.type);
}

/**
 * Provider-call mechanics extracted from LlmChatHelper:
 * retry/backoff loop (`callLlmProvider`), per-provider dispatch,
 * tool-call execution, request-shape validation, and the small
 * timeout/sleep utilities.
 */
@Injectable()
export class LlmChatRunnerHelper {
  private readonly logger = new Logger(LlmChatRunnerHelper.name);

  constructor(
    @InjectRepository(Tool)
    private readonly toolRepository: Repository<Tool>,
    @Inject(forwardRef(() => ToolExecutorService))
    private readonly toolExecutorService: ToolExecutorService,
    private readonly modelsHelper: LlmModelsHelper,
    private readonly envelopeCrypto: EnvelopeCryptoService,
    private readonly defaultModels: DefaultModelResolver,
    @Optional() private readonly router?: ModelRouterService,
    @Optional() private readonly secrets?: LlmProviderSecretsHelper,
    // Optional for specs that build the runner by hand; the module wires it.
    @Optional() private readonly attachments?: MessageAttachmentResolver,
    // The model card's output limit for a call that names none. Optional
    // for hand-built specs; the module wires it.
    @Optional() private readonly outputLimits?: OutputLimitResolver,
    // The starter connection's gate and spend (starter-model.service.ts).
    // Optional for hand-built specs; the module wires it.
    @Optional() private readonly starter?: StarterModelService,
  ) {}

  /**
   * `principal` is who the call acts as (a run's own, inherited). Omitted,
   * the conversation's user stands in, as it always did for a plain chat.
   */
  async callLlmProvider(
    provider: LlmProvider,
    request: ChatRequest,
    session: Conversation,
    tools: Tool[],
    principal?: ExecutionPrincipal,
  ): Promise<ChatResponse> {
    if (request.routing) {
      return this.callRouted(provider?.organizationId ?? session.organizationId, request, session, tools, principal);
    }
    return this.callWithRetries(provider, request, session, tools, principal);
  }

  /**
   * Catalog-routed call: plan the candidate chain for the org, try each in
   * order, move on when a candidate fails for a reason that is not the
   * request's fault. The answer carries which card served it and why.
   */
  async callRouted(
    organizationId: string,
    request: ChatRequest,
    session: Conversation,
    tools: Tool[],
    principal?: ExecutionPrincipal,
  ): Promise<ChatResponse> {
    if (!this.router) {
      throw new BadRequestException({ code: 'ROUTING_UNAVAILABLE', message: 'Model routing is not available in this deployment' });
    }
    const { routing, ...plain } = request;
    const acting = principal ?? asPrincipal(session.userId ?? null);
    const plan = await this.router.plan(organizationId, this.routingWithinLimits(routing ?? {}), acting);
    if (plan.candidates.length === 0) throw new NoRouteError(plan.rejected);

    const tried: Array<{ modelId: string; reason: string }> = [];
    let lastError: any;
    for (let i = 0; i < plan.candidates.length; i++) {
      const candidate = plan.candidates[i];
      try {
        const response = await this.callWithRetries(candidate.provider, { ...plain, model: candidate.vendorModelId }, session, tools, acting);
        response.routing = {
          modelId: candidate.modelId,
          modelVersionId: candidate.modelVersionId,
          vendorModelId: candidate.vendorModelId,
          providerId: candidate.card.providerId,
          rationale: candidate.rationale,
          attempt: i + 1,
          tried,
          rejected: plan.rejected,
        };
        this.router.recordRoute(organizationId, response.routing, {
          userId: session.userId ?? undefined,
          conversationId: session.id,
          cost: response.cost,
          tokens: response.usage?.totalTokens,
        });
        if (typeof response.responseTime === 'number') void this.router.recordLatency(candidate.card, response.responseTime);
        return response;
      } catch (error) {
        lastError = error;
        if (!this.canAdvanceRoute(error, request.signal)) throw error;
        const reason = error?.code ?? error?.response?.status ?? error?.message ?? 'failed';
        tried.push({ modelId: candidate.modelId, reason: String(reason).slice(0, 200) });
        this.logger.warn(`route candidate ${candidate.vendorModelId} (${candidate.modelId}) failed: ${reason}; trying next`);
      }
    }
    throw Object.assign(lastError ?? new Error('All route candidates failed'), { code: lastError?.code ?? 'ROUTE_EXHAUSTED', tried });
  }

  /** The provider at the head of the plan; chat() uses it for the session when no provider id was given. */
  /** The head of the plan with its provider; the streaming path uses it since a stream cannot walk the chain mid-answer. */
  async planRouteHead(organizationId: string, request: ChatRequest, principal?: ActingAs): Promise<{ provider: LlmProvider; candidate: ResolvedCandidate; rejected: Array<{ modelId: string; reason: string }> }> {
    if (!this.router) {
      throw new BadRequestException({ code: 'ROUTING_UNAVAILABLE', message: 'Model routing is not available in this deployment' });
    }
    const plan = await this.router.plan(organizationId, this.routingWithinLimits(request.routing ?? {}), principal);
    if (plan.candidates.length === 0) throw new NoRouteError(plan.rejected);
    return { provider: plan.candidates[0].provider, candidate: plan.candidates[0], rejected: plan.rejected };
  }

  async headProviderForRoute(organizationId: string, request: ChatRequest, principal?: ActingAs): Promise<LlmProvider> {
    return (await this.planRouteHead(organizationId, request, principal)).provider;
  }

  /** Audit + latency bookkeeping for a routed answer produced outside the walk (the streaming head). */
  recordRoute(
    organizationId: string,
    attribution: RouteAttribution,
    context: { userId?: string; conversationId?: string; cost?: number; tokens?: number },
  ): void {
    this.router?.recordRoute(organizationId, attribution, context);
  }

  /**
   * Whether a failed candidate should be walked past.
 Request-shaped
   * failures (bad input, payload too large, unprocessable) and a caller
   * abort stop the walk; everything else (retired model, quota, outage,
   * auth on that one provider) moves to the next card.
   */
  private canAdvanceRoute(error: any, signal?: AbortSignal): boolean {
    if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'CanceledError') return false;
    const status = error?.response?.status ?? error?.status ?? 0;
    return ![400, 413, 422].includes(status);
  }

  /**
   * The credential reference: policy check (grants seam), the team and
   * private rules, and a fresh read of the row before the sync getters
   * run -- resolved as the principal the call acts as (a run's own, so a
   * gateway run is judged by its gateway). Undefined is the system acting
   * for the provider itself (a health check). Optional only for specs that
   * build the runner by hand; the module always wires it.
   */
  async resolveProviderSecrets(provider: LlmProvider, principal: ExecutionPrincipal | { id: string } | undefined): Promise<void> {
    if (!this.secrets) return;
    await this.secrets.withResolvedSecrets(provider, {
      principal,
      context: { purpose: 'llm_call', resourceType: 'llm_provider', resourceId: provider.id },
    });
  }

  /**
   * Refuse a call on the starter connection the organization may not make
   * (starter-model.service.ts). Shared with the streaming path.
   * `countRate: false` for a check ahead of the call that counts.
   */
  async assertStarterUsable(provider: LlmProvider, opts: { countRate?: boolean } = {}): Promise<void> {
    if (!provider?.starter || !this.starter) return;
    await this.starter.assertUsable(provider, opts);
  }

  /**
   * Count a call on the starter connection against the organization's
   * allowance. The call that spends the last of it takes the starter's
   * models out of the lists, with the reason in plain words, as an account
   * out of credits does (the readiness rule). Shared with the streaming path.
   */
  async recordStarterSpend(provider: LlmProvider, usd: number | undefined): Promise<void> {
    if (!provider?.starter || !this.starter) return;
    const usedUp = await this.starter.recordSpend(provider, usd);
    if (usedUp && this.router && provider.organizationId) {
      const cfg = this.starter.config();
      void this.router.markProviderOutOfCredits(provider.organizationId, provider.id, allowanceUsedMessage(cfg?.allowanceUsd ?? 0));
    }
  }

  /**
   * A vendor answer that says the account has no credits (402, "Add usage
   * credits", insufficient_quota): the provider is marked unhealthy with
   * "Out of credits at <provider>" and its checked models leave the lists,
   * the way a refused key takes them out (readiness rule; the next passing
   * key check restores them). Returns the typed error to throw, whose
   * words the failed run shows; null when the answer says something else.
   * Shared with the streaming path, which agent runs take.
   */
  outOfCreditsFrom(provider: LlmProvider, error: any): ProviderOutOfCreditsError | null {
    if (error instanceof ProviderOutOfCreditsError) return error;
    const body = error?.response?.data || error?.response?.body;
    const statusCode = error?.response?.status || error?.status;
    if (!isOutOfCreditsResponse(statusCode, body, provider.type) && !isOutOfCredits(error, provider.type)) return null;
    const noCredits = new ProviderOutOfCreditsError(
      provider.id,
      provider.type,
      vendorMessage(body) ?? (typeof error?.message === 'string' ? error.message.slice(0, 200) : undefined),
      providerDisplayName(provider),
    );
    if (this.router && provider.organizationId) {
      void this.router.markProviderOutOfCredits(provider.organizationId, provider.id, noCredits.vendorMessage ?? '', noCredits.providerName);
    }
    return noCredits;
  }

  /**
   * The request with the files its messages refer to resolved for this
   * provider and model (message-attachments.resolver.ts). Shared with the
   * streaming path, which dispatches without callWithRetries.
   */
  async resolveAttachments(organizationId: string | undefined, provider: LlmProvider, request: ChatRequest): Promise<ChatRequest> {
    return this.attachments ? this.attachments.resolve(organizationId, provider, request) : request;
  }

  /**
   * The request with the most it may write: the caller's limit, else the
   * provider's, else the model card's (output-limit.ts). Shared with the
   * streaming path, which dispatches without callWithRetries.
   */
  async resolveOutputLimit(organizationId: string | undefined, provider: LlmProvider, request: ChatRequest): Promise<ChatRequest> {
    return this.outputLimits ? this.outputLimits.resolve(organizationId, provider, request) : request;
  }
  /**
   * Remember the output limit a vendor stated when it refused ours: for
   * this process, and on the model's cards (output-limit.ts).
   */
  async learnOutputCap(provider: LlmProvider, model: string, cap: number): Promise<void> {
    if (this.outputLimits) await this.outputLimits.learn(provider, model, cap);
    else rememberOutputCap(provider.id, model, cap);
  }


  async callWithRetries(
    provider: LlmProvider,
    request: ChatRequest,
    session: Conversation,
    tools: Tool[],
    principal?: ExecutionPrincipal,
  ): Promise<ChatResponse> {
    // Warm the org's DEK cache before any sync key read (getAuthHeaders /
    // getDecryptedApiKey). No-op for non-KMS orgs. This is the single choke
    // point for outbound provider calls, so it covers chat, streaming, and the
    // health check path.
    await this.envelopeCrypto.warmOrg(provider.organizationId);
    await this.resolveProviderSecrets(provider, principal ?? (session?.userId ? { id: session.userId } : undefined));
    // The starter connection (almyty's key): on, verified owner, allowance left, under its rate.
    await this.assertStarterUsable(provider);

    // Settle the model once, up front. Provider implementations never
    // guess: when neither the request nor the provider names one, the
    // vendor's current list decides (see DefaultModelResolver).
    if (!request.model) {
      request = { ...request, model: await this.defaultModels.resolve(provider) };
    }
    // A model the connection's owner unticked is never sent through it.
    assertModelAllowed(provider, request.model);
    // The files a message refers to, as this model can read them: its own
    // content parts when its card says it takes them, else their text.
    request = await this.resolveAttachments(session?.organizationId ?? provider.organizationId, provider, request);
    // As much room to write as the model has, unless the call says less.
    request = await this.resolveOutputLimit(session?.organizationId ?? provider.organizationId, provider, request);
    const maxRetries = 2;
    const backoffDelays = [1000, 3000]; // 1s, 3s exponential backoff
    // Asked once more with the output limit the vendor states, when it refuses ours (below).
    let cappedRetry = false;
    let lastError: any;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const startTime = Date.now();

      try {
        const callPromise = this.dispatchProviderCall(provider, request, session, tools, startTime);

        // Enforce a hard timeout per call (its provider timeout, or the
        // longer one the call asked for, + 5s buffer; never past the ceiling)
        const callTimeout = Math.min(providerCallTimeout(provider, request) + 5000, LLM_CALL_CEILING_MS);

        const response = await this.withCallTimeout(callPromise, callTimeout);
        await this.recordStarterSpend(provider, response?.cost);
        return response;

      } catch (error) {
        const responseTime = Date.now() - startTime;
        lastError = error;

        // Log a sanitized view of the provider error — the raw body
        // can echo Authorization headers and other secrets.
        const statusCode = error.response?.status || error.status || 0;
        const safeBody = safeErrorBody(error.response?.data || error.response?.body);
        const safeMsg = safeErrorMessage(error);
        this.logger.error(
          `LLM provider call failed (attempt ${attempt + 1}/${maxRetries + 1}) after ${responseTime}ms: ` +
          `status=${statusCode} message=${safeMsg}` +
          (safeBody ? ` body=${safeBody}` : ''),
        );

        // The old shape tried to update provider health metrics on
        // every failed attempt, but only mutated the in-memory
        // `provider` object and never saved it — so the counters
        // were lost the moment this function returned. The outer
        // catch in chat() now issues a single atomic failure bump
        // via bumpProviderStats, which is the right place for the
        // persistent record. Keep the per-attempt log above.

        // A vendor that refuses the output limit says what it allows
        // ("max_tokens is too large: 1048576. This model supports at most
        // 262144 completion tokens", Mistral code 3058): asked once more
        // with that, and remembered for the model, so the next call asks
        // for no more. Not a retry of a transient error: it does not count.
        const statedCap = !cappedRetry && (statusCode === 400 || statusCode === 422) ? outputCapFromError(error) : null;
        if (statedCap && (request.maxTokens === undefined || statedCap < request.maxTokens)) {
          cappedRetry = true;
          if (request.model) await this.learnOutputCap(provider, request.model, statedCap);
          this.logger.warn(`Retrying LLM call with the output limit the vendor states: ${statedCap} tokens`);
          request = { ...request, maxTokens: statedCap };
          attempt--;
          continue;
        }

        // A retired or mistyped model id is not transient: surface it as
        // a typed error the scheduler and UI can act on, forget any
        // cached default so the next call re-asks the vendor, and mark
        // the model unavailable so no list offers it again. A vendor whose
        // profile says it answers an unknown model with a 401 is asked for
        // its list once: a key that can list models, in a list without
        // this one, refused the model and not the key.
        if (
          isModelNotFoundResponse(statusCode, error.response?.data || error.response?.body) ||
          (await this.refusedTheModelNotTheKey(provider, request.model, statusCode))
        ) {
          this.defaultModels.invalidate(provider.id);
          const notFound = new ModelNotFoundError(
            request.model ?? provider.configuration?.model ?? 'unknown',
            provider.id,
            provider.type,
            vendorMessage(error.response?.data || error.response?.body),
          );
          if (this.router && provider.organizationId && notFound.model !== 'unknown') {
            void this.router.markModelNotFound(provider.organizationId, provider.id, notFound.model, notFound.message);
          }
          throw notFound;
        }

        // An account with no credits is not transient either, and says
        // nothing about this one model: every model of the account is out
        // until it is topped up. Take them out of the lists with that
        // reason (the readiness rule), and surface a typed error whose
        // words say so, instead of retrying a 429 insufficient_quota.
        const noCredits = this.outOfCreditsFrom(provider, error);
        if (noCredits) throw noCredits;
        // Retry only on retryable status codes (429, 500, 502, 503)

        const isRetryable = [429, 500, 502, 503].includes(statusCode) ||
          error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';

        if (isRetryable && attempt < maxRetries) {
          // The vendor's own Retry-After wins over our backoff. One that
          // asks for longer than a call may wait is not retried here: the
          // caller gets the 429 now rather than a timeout later.
          const asked = [429, 503].includes(statusCode) ? retryAfterMs(error.response?.headers) : undefined;
          if (asked !== undefined && asked > MAX_RETRY_AFTER_MS) throw error;
          const delay = asked ?? backoffDelays[attempt] ?? 3000;
          this.logger.warn(`Retrying LLM call after ${delay}ms (attempt ${attempt + 2}/${maxRetries + 1})`);
          await this.sleep(delay);
          continue;
        }

        // Not retryable or exhausted retries
        throw error;
      }
    }

    // Should never reach here, but safety net
    throw lastError;
  }

  /**
   * Refuse, before anything is sent, a model priced in a currency no
   * spending limit of this scope covers (common/cost-caps.ts: a run's or a
   * channel's limits). An unpriced model passes, as it always has. Called
   * on every path that reaches a vendor, streaming included.
   */
  assertPricedWithinLimits(provider: LlmProvider, model: string | undefined): void {
    const gates = getRequestContext()?.costGates;
    if (!gates?.length) return;
    const wanted = model || provider.configuration?.model || provider.name;
    const currency = typeof this.modelsHelper.pricedCurrency === 'function' ? this.modelsHelper.pricedCurrency(provider, model) : null;
    assertCostGates(wanted, currency, gates);
  }

  /** A routing policy narrowed to the currencies this scope's spending limits allow. */
  routingWithinLimits<T extends Record<string, any>>(routing: T): T {
    const allowed = gateCurrencies(getRequestContext()?.costGates);
    return allowed ? { ...routing, allowedCurrencies: allowed } : routing;
  }

  /**
   * Dispatch call to the appropriate provider-specific method.
   *
   * The call is priced in the currency its price is in (priceCall). The
   * response's `cost` is the USD part, kept for the older dollar columns;
   * `charge` is the full price and `costs` the same as a per-currency map,
   * which is what every total adds up (common/money.ts). Nothing here
   * writes a total: the caller adds the response to its own.
   */
  async dispatchProviderCall(
    provider: LlmProvider,
    request: ChatRequest,
    session: Conversation,
    tools: Tool[],
    startTime: number,
  ): Promise<ChatResponse> {
    this.assertPricedWithinLimits(provider, request.model);
    let charge: Charge | undefined;
    // Price the call on the model that actually goes on the wire
    // (requireModel: request.model wins over the provider's configured
    // one), not on whatever the provider row is configured with. A routed
    // call and an llm_call node both name their own model here.
    const costFn = (p: LlmProvider, inputTokens: number, outputTokens: number) => {
      charge = priceWith(this.modelsHelper, p, inputTokens, outputTokens, request.model);
      return usdPart(charge);
    };
    const response = await this.dispatchPriced(provider, request, session, tools, startTime, costFn);
    if (charge) response.charge = charge;
    response.costs = chargeCosts(charge ?? { amount: response.cost || 0, currency: 'USD' });
    return response;
  }

  private async dispatchPriced(
    provider: LlmProvider,
    request: ChatRequest,
    session: Conversation,
    tools: Tool[],
    startTime: number,
    costFn: (p: LlmProvider, inputTokens: number, outputTokens: number) => number,
  ): Promise<ChatResponse> {
    // One implementation per protocol, shared by every vendor that speaks
    // it. This replaced a list of twenty-odd case labels that had to be
    // edited by hand for each new vendor, which is how AWS_BEDROCK ended
    // up in it twice and how a vendor could be added everywhere else and
    // still fall through to the default branch.
    const profile = providerProfile(provider.type);
    if (profile && preferredBinding(profile).protocol === 'chat_completions') {
      return callOpenAI(provider, request, session, tools, startTime, costFn);
    }
    switch (provider.type) {
      // The chat-completions vendors with no profile: Hugging Face gives
      // its endpoint field precedence over apiUrl, Ollama treats apiUrl as
      // the server root rather than the base, and Azure OpenAI builds its
      // host from a resource name.
      case LlmProviderType.AZURE_OPENAI:
      case LlmProviderType.HUGGINGFACE:
      case LlmProviderType.OLLAMA:
        return callOpenAI(provider, request, session, tools, startTime, costFn);
      case LlmProviderType.ANTHROPIC:
        return callAnthropic(provider, request, session, tools, startTime, costFn);
      case LlmProviderType.GOOGLE:
        return callGoogle(provider, request, session, tools, startTime, costFn);
      // Perplexity's generally available surface is Responses-shaped, not
      // chat-completions shaped, so it has its own dispatch.
      case LlmProviderType.PERPLEXITY:
        return callPerplexity(provider, request, session, tools, startTime, costFn);
      // Vertex speaks the OpenAI shape but cannot use the synchronous
      // getAuthHeaders(): its adapter mints a short-lived OAuth token from
      // the service-account key first.
      case LlmProviderType.VERTEX_AI:
        return callVertex(provider, request, session, tools, startTime, costFn);
      case LlmProviderType.CUSTOM:
        // Your own server speaking the OpenAI format gets the full chat
        // completions client: tools offered, tool calls read back. The
        // custom client below sends text only, for the other formats.
        if ((provider.configuration?.custom?.requestFormat || 'openai') === 'openai') {
          return callOpenAI(provider, request, session, tools, startTime, costFn);
        }
        return callCustomProvider(provider, request, session, tools, startTime);
      default:
        throw new BadRequestException(`Unsupported LLM provider type: ${provider.type}`);
    }
  }

  /**
   * For a vendor whose profile says it answers an unknown model with a 401
   * (`unknownModelStatus`), whether this 401 refused the model rather than
   * the key: the key still lists models, and the model is not among them.
   * One listing call, made only on such a 401.
   */
  async refusedTheModelNotTheKey(provider: LlmProvider, model: string | undefined, statusCode: number): Promise<boolean> {
    if (!model || statusCode !== 401) return false;
    if (providerProfile(provider.type)?.unknownModelStatus !== 401) return false;
    try {
      // fetchModelsFromProvider answers an empty list when the key is
      // refused, so an empty list says nothing about the model.
      const listed = await this.modelsHelper.fetchModelsFromProvider(provider);
      if (listed.length === 0) return false;
      const wanted = model.toLowerCase();
      return !listed.some((m) => m.id.toLowerCase() === wanted);
    } catch {
      return false;
    }
  }

  withCallTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error(`LLM call timed out after ${timeoutMs}ms`), { code: 'ECONNABORTED' })),
        timeoutMs,
      );
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
      clearTimeout(timer);
    });
  }

  sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async prepareTools(
    requestTools: ChatRequest['tools'],
    organizationId: string
  ): Promise<Tool[]> {
    if (!requestTools || requestTools.length === 0) {
      return [];
    }

    // Find tools by name SCOPED to the caller's organization. Previously
    // the query had no organizationId filter and only filtered by name on
    // the single-tool path — when more than one tool was requested, the
    // `where` resolved to `{ name: undefined }` (no filter) and fetched
    // EVERY tool in the database, then narrowed by name in JS. Both shapes
    // could surface tools from other organizations to the caller.
    const toolNames = requestTools.map(t => t.name);
    const tools = await this.toolRepository.find({
      where: toolNames.map(name => ({ name, organizationId })),
    });

    // Defense in depth: even though the query is now scoped, double-check
    // every returned tool's organization before handing it to the LLM.
    return tools.filter(tool => tool.organizationId === organizationId && toolNames.includes(tool.name));
  }

  async executeToolCalls(
    toolCalls: ToolCall[],
    session: Conversation,
    organizationId: string,
    signal?: AbortSignal,
    principal?: ExecutionPrincipal,
  ): Promise<void> {
    if (!toolCalls.length) return;

    // Resolve every requested tool in ONE org-scoped query rather than a
    // findOne per call. `prepareTools` ten lines above already had this
    // shape; the loop was issuing N of them for one model turn.
    //
    // CRITICAL: the lookup stays scoped to the caller's organization. An
    // unscoped `{ name }` query let an LLM in org A resolve and execute
    // org B's tool of the same name — the downstream `use_tools` check was
    // satisfied trivially because the user does have that permission in
    // their OWN org, not in the org that owns the tool.
    const requested = [...new Set(toolCalls.map((c) => c.name))];
    const rows = await this.toolRepository.find({
      where: requested.map((name) => ({ name, organizationId })),
    });
    const byName = new Map<string, Tool>();
    for (const tool of rows) {
      // Defense in depth: re-check the org on every row before it can be
      // matched to a call.
      if (tool.organizationId === organizationId) byName.set(tool.name, tool);
    }

    // Bounded concurrency, the same shape the agent runtime uses for a
    // turn's tool calls. Strictly serial round trips made N parallel calls
    // from one model turn take N times as long for no ordering guarantee
    // the model asked for.
    await batchAsync(toolCalls, TOOL_CALL_CONCURRENCY, async (toolCall) => {
      try {
        const tool = byName.get(toolCall.name);

        if (!tool) {
          toolCall.error = `Tool '${toolCall.name}' not found`;
          return;
        }

        // Execute the tool. Forward the caller's cancellation
        // context so a client disconnect mid-tool-call-loop aborts
        // the outbound tool HTTP request and the LLM provider
        // follow-up both, not just one.
        const executionOptions: ToolExecutionOptions = {
          userId: session.userId ?? undefined,
          // A chat's tool loop runs as the principal the chat was given (a
          // run passes its own, inherited), else as the chat's user: a team
          // tool only for its team, a private one only for its owner,
          // nothing but org tools for a chat with no one behind it.
          principal: principal ?? userPrincipal(session.userId ?? null),
          organizationId,
          signal,
        };

        const result = await this.toolExecutorService.executeTool(
          tool.id,
          toolCall.parameters,
          executionOptions
        );

        toolCall.result = result.data;
        toolCall.error = result.success ? undefined : result.error;
        toolCall.executionTime = result.executionTime;
        toolCall.cached = result.cached;

      } catch (error) {
        toolCall.error = error.message;
      }
    });
  }

  validateProviderConfiguration(type: LlmProviderType, config: LlmProviderConfig): void {
    // Optional admin-scoped usage/cost API key (issue #241). Accepted for
    // any type (the capability map decides whether it is used), but it
    // must be a non-empty string when present.
    if (
      config.usageApiKey !== undefined &&
      (typeof config.usageApiKey !== 'string' || config.usageApiKey.length === 0)
    ) {
      throw new BadRequestException('usageApiKey must be a non-empty string when provided');
    }

    switch (type) {
      case LlmProviderType.OPENAI:
      case LlmProviderType.ANTHROPIC:
      case LlmProviderType.GOOGLE:
      case LlmProviderType.MISTRAL:
      case LlmProviderType.XAI:
      case LlmProviderType.DEEPSEEK:
      case LlmProviderType.GROQ:
      case LlmProviderType.TOGETHER:
      case LlmProviderType.OPENROUTER:
      case LlmProviderType.COHERE:
      case LlmProviderType.HUGGINGFACE:
      case LlmProviderType.FIREWORKS:
      case LlmProviderType.CEREBRAS:
      case LlmProviderType.DEEPINFRA:
      case LlmProviderType.NOVITA:
      case LlmProviderType.PERPLEXITY:
      case LlmProviderType.ZAI:
      case LlmProviderType.BASETEN:
      case LlmProviderType.NEBIUS:
      case LlmProviderType.SAMBANOVA:
      case LlmProviderType.MOONSHOT:
      case LlmProviderType.QWEN:
      case LlmProviderType.MINIMAX:
      case LlmProviderType.UPSTAGE:
      case LlmProviderType.WRITER:
      case LlmProviderType.QIANFAN:
      case LlmProviderType.HUNYUAN:
      case LlmProviderType.VOLCENGINE:
      case LlmProviderType.SPARK:
      case LlmProviderType.DIGITALOCEAN:
      case LlmProviderType.MODAL:
        if (!config.apiKey) {
          throw new BadRequestException(`${type} provider requires an API key`);
        }
        break;

      case LlmProviderType.AZURE_AI_FOUNDRY:
      case LlmProviderType.AZURE_OPENAI:
        // `model` is the customer's deployment name on these surfaces, so
        // a resource with no deployment named cannot be called at all. The
        // resource and that name are connect fields (provider-profile).
        if (!config.apiKey) {
          throw new BadRequestException(`${type === LlmProviderType.AZURE_OPENAI ? 'Azure OpenAI' : 'Azure AI Foundry'} provider requires an API key`);
        }
        this.assertConnectFields(type, config);
        break;

      case LlmProviderType.RUNPOD:
        // Every RunPod URL carries an endpoint: a public catalog slug
        // (nothing to deploy) or the customer's own serverless endpoint id.
        // There is no shared base without one (a connect field).
        if (!config.apiKey) {
          throw new BadRequestException('RunPod provider requires an API key');
        }
        this.assertConnectFields(type, config);
        break;

      case LlmProviderType.VERTEX_AI:
        // The credential is a service-account JSON key (or a current access
        // token); the project selects whose quota is spent. Location
        // defaults to `global`. There is no model listing on this surface,
        // so a model must be named up front rather than discovered.
        if (!config.apiKey) {
          throw new BadRequestException(
            'Vertex AI provider requires a Google Cloud service-account JSON key as its credential',
          );
        }
        this.assertConnectFields(type, config);
        if (!config.model) {
          throw new BadRequestException(
            'Vertex AI provider requires a model (e.g. google/gemini-3.5-flash): this surface serves no model list to choose from',
          );
        }
        break;

      case LlmProviderType.OLLAMA: {
        // Ollama is keyless by design — the API-key requirement above
        // deliberately does not apply (an optional key is sent as a
        // Bearer token for deployments fronting Ollama with an auth
        // proxy). Validate the effective server URL instead, at save
        // time, so a blocked URL fails fast here rather than on the
        // first chat call. callLlmProviderHttp re-runs the same gate on
        // every outbound request (defense in depth).
        const effectiveUrl = config.apiUrl || OLLAMA_DEFAULT_URL;
        // Ollama Cloud is Ollama's own hosted API: it answers only with a
        // key, so a missing one is said here rather than as a 401 later.
        if (isOllamaCloudUrl(effectiveUrl) && !config.apiKey) {
          throw new BadRequestException('Ollama Cloud needs an API key. Create one at https://ollama.com/settings/keys');
        }
        const validation = ollamaPrivateUrlsAllowed()
          ? validateUrlAllowingPrivate(effectiveUrl)
          : validateUrl(effectiveUrl);
        if (!validation.valid) {
          throw new BadRequestException(
            `Ollama URL rejected: ${validation.error}. ` +
            'On hosted almyty the Ollama server must be reachable at a public URL; ' +
            'self-hosted deployments can set OLLAMA_ALLOW_PRIVATE_URLS=true to allow ' +
            'localhost/private-network Ollama servers.',
          );
        }
        break;
      }

      case LlmProviderType.AWS_BEDROCK:
        // Region selects the host and the model set (a connect field); the
        // Bedrock API key is the bearer token on the OpenAI-compatible
        // surface. Requiring the key here is new: before this change
        // Bedrock validated with a region alone, and then had no dispatch
        // path at all, so a provider saved cleanly and every chat through
        // it threw "Unsupported LLM provider type".
        this.assertConnectFields(type, config);
        if (!config.apiKey) {
          throw new BadRequestException('AWS Bedrock provider requires a Bedrock API key');
        }
        break;

      case LlmProviderType.CUSTOM:
        if (!config.apiUrl) {
          throw new BadRequestException('Custom provider requires API URL');
        }
        break;

      default: {
        // Every other vendor is a profile row: it needs a key, and its
        // connect fields (an account's product id, a deployment's id and
        // zone) present and well formed. Read off the row, so a new vendor
        // needs no case here. Straitly lands here too: it is a bearer
        // aggregator, so saving it without a key is refused like every
        // other keyed vendor (it was the one keyed vendor that was not).
        const profile = providerProfile(type);
        if (!profile) break;
        if (!config.apiKey) {
          throw new BadRequestException(`${profile.displayName} provider requires an API key`);
        }
        this.assertConnectFields(type, config);
        break;
      }
    }
  }

  /**
   * The provider's connect fields (provider-profile connectFields), checked
   * the one way for every vendor: the first thing wrong, in the words the
   * form shows. A value that would go into the base address must match its
   * field's pattern, so a configuration cannot point the key at a host the
   * vendor does not own.
   */
  private assertConnectFields(type: LlmProviderType, config: LlmProviderConfig): void {
    const [first] = connectFieldErrors(type, config as Record<string, any>);
    if (first) throw new BadRequestException(first.message);
  }
}
