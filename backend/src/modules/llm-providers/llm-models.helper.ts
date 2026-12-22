import { Injectable, Logger, Optional } from '@nestjs/common';

import { callLlmProviderHttp, llmCallOptionsFor } from './providers/safe-request';
import { LlmProvider, LlmProviderType, isSelfHostedOllama } from '../../entities/llm-provider.entity';
import { EnvelopeCryptoService } from '../kms/envelope-crypto.service';
import { PriceFeedService } from '../model-catalog/pricing/price-feed.service';
import { BASE_CURRENCY, Charge, normaliseCurrency, usdPart } from '../../common/money';
import { LlmProviderSecretsHelper } from './llm-provider-secrets.helper';
import { ollamaCloudPrice, preferredBinding, providerListsModels, providerProfile, vendorListPrice } from './provider-profile';

/** A model as a vendor's listing describes it. */
export interface ListedModel {
  id: string;
  name: string;
  created?: number;
  owned_by?: string;
  /** Context window in tokens, when the listing states it. */
  contextLength?: number;
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
}

@Injectable()
export class LlmModelsHelper {
  private readonly logger = new Logger(LlmModelsHelper.name);

  constructor(
    private readonly envelopeCrypto: EnvelopeCryptoService,
    // Absent in specs that build the helper by hand and in any module
    // that does not import ModelCatalogModule; the seed table then applies.
    @Optional() private readonly priceFeed?: PriceFeedService,
    @Optional() private readonly secrets?: LlmProviderSecretsHelper,
  ) {}

  async fetchModelsFromProvider(provider: LlmProvider): Promise<ListedModel[]> {
    // Warm the org's DEK cache so the sync getDecryptedApiKey reads below can
    // unwrap a customer-managed key. No-op for non-KMS orgs.
    await this.envelopeCrypto.warmOrg(provider.organizationId);
    // Credential reference: policy check and a fresh read of the row.
    if (this.secrets && provider.credentialId) {
      await this.secrets.withResolvedSecrets(provider, {
        context: { purpose: 'model_list', resourceType: 'llm_provider', resourceId: provider.id },
      });
    }
    try {
      switch (provider.type) {
        case LlmProviderType.OPENAI:
        case LlmProviderType.MISTRAL:
        case LlmProviderType.XAI:
        case LlmProviderType.DEEPSEEK:
        case LlmProviderType.GROQ:
        case LlmProviderType.TOGETHER:
        case LlmProviderType.OPENROUTER:
        // OpenAI-compatible inference hosts: GET <base>/models (or the
        // documented override in getModelsUrl). Z.ai, SambaNova and
        // Fireworks' OpenAI surface do not document a listing at all; a
        // failed list rejects like every other type (test-connection
        // reports it) and DefaultModelResolver turns it into
        // NO_MODEL_CONFIGURED rather than guessing an id.
        case LlmProviderType.FIREWORKS:
        case LlmProviderType.CEREBRAS:
        case LlmProviderType.DEEPINFRA:
        case LlmProviderType.NOVITA:
        case LlmProviderType.PERPLEXITY:
        case LlmProviderType.ZAI:
        case LlmProviderType.BASETEN:
        case LlmProviderType.NEBIUS:
        case LlmProviderType.SAMBANOVA:
        // Cloud and aggregator surfaces that also serve an OpenAI-shaped
        // list: Azure's /openai/v1/models, Bedrock's /openai/v1/models
        // (bearer, no SigV4), Cohere's native /v1/models and the Hugging
        // Face router's /v1/models. All verified 2026-09-09.
        case LlmProviderType.AZURE_OPENAI:
        case LlmProviderType.AWS_BEDROCK:
        case LlmProviderType.COHERE:
        case LlmProviderType.HUGGINGFACE:
        // Moonshot's /v1/models is OpenAI-shaped (with extra
        // context_length / supports_* fields we ignore).
        case LlmProviderType.MOONSHOT:
        // Vendor serverless catalogs. DigitalOcean and Modal list what the
        // token can reach; RunPod's listing is scoped to the one endpoint
        // in the URL, so it returns that endpoint's model.
        case LlmProviderType.AZURE_AI_FOUNDRY:
        case LlmProviderType.DIGITALOCEAN:
        case LlmProviderType.RUNPOD:
        case LlmProviderType.MODAL:
        // Added 2026-09-10. MiniMax's /v1/models is OpenAI-shaped. Writer
        // answers {models:[{id,name}]} where name is a display label, which
        // the parser handles by preferring id. Upstage documents no listing
        // at all, but the route answers, so it is attempted and a failure
        // becomes NO_MODEL_CONFIGURED rather than a guessed id.
        case LlmProviderType.MINIMAX:
        case LlmProviderType.UPSTAGE:
        case LlmProviderType.WRITER:
        // Qianfan documents GET /v2/models returning {data:[...]} with
        // per-model pricing and context length inline. TokenHub's /models
        // is undocumented but answers 401 on GET and 405 on POST while a
        // bogus path 404s, so the route exists; a parse miss falls through
        // to NO_MODEL_CONFIGURED rather than a guessed id.
        case LlmProviderType.QIANFAN:
        case LlmProviderType.HUNYUAN:
        // Your own OpenAI-compatible server (vLLM, LM Studio, a proxy):
        // <apiUrl>/models is part of the surface it serves, and connecting
        // one without naming a model probes the first model it lists.
        case LlmProviderType.CUSTOM:
          return this.fetchOpenAIModels(provider);
        case LlmProviderType.OLLAMA:
          // Native /api/tags — lists locally pulled models. Works
          // without an API key (fetchModelsByType may pass an empty
          // one for the pre-creation probe).
          return this.fetchOllamaModels(provider);
        case LlmProviderType.ANTHROPIC:
          return this.fetchAnthropicModels(provider);
        case LlmProviderType.GOOGLE:
          return this.fetchGoogleModels(provider);
        // Deliberately NOT listed here, with the reason recorded rather
        // than a guess shipped:
        //   qwen       - QwenCloud's compatible-mode enumerates exactly six
        //                OpenAI APIs and /models is not one of them.
        //   vertex_ai  - no /models on the endpoints/openapi surface.
        //   zai,
        //   sambanova  - no documented listing on either.
        //   volcengine - Ark has no /models: the vendor's own Python SDK
        //                ships no models resource, and its auth gate answers
        //                401 to any path, so attempting it would produce a
        //                misleading credential error rather than an empty
        //                list. The customer must also activate each model
        //                family in the Ark console before its id answers.
        // For these, `configuration.model` must be set; DefaultModelResolver
        // reports NO_MODEL_CONFIGURED with the vendor's own reason instead
        // of naming a model id we cannot know is served.
        // Straitly's profile names a /models listing, but its models were
        // never read from it here; the profile-row listing below would
        // change that silently. Kept as it was until it is checked live.
        case LlmProviderType.STRAITLY:
          return this.getDefaultCapabilities(provider.type).supportedModels.map(m => ({ id: m, name: m }));
        default:
          // A vendor that is a profile row with a listing is asked through
          // the shared OpenAI-shaped reader, so a new row needs no case here.
          if (providerProfile(provider.type) && providerListsModels(provider.type)) {
            return this.fetchOpenAIModels(provider);
          }
          // For other providers, return the hardcoded defaults
          return this.getDefaultCapabilities(provider.type).supportedModels.map(m => ({
            id: m,
            name: m,
          }));
      }
    } catch (error) {
      this.logger.warn(`Failed to fetch models from ${provider.type} API: ${error.message}`);
      // Fallback to hardcoded defaults
      return this.getDefaultCapabilities(provider.type).supportedModels.map(m => ({
        id: m,
        name: m,
      }));
    }
  }

  private async fetchOpenAIModels(provider: LlmProvider): Promise<ListedModel[]> {
    // Per-type default base URL (api.mistral.ai for Mistral, api.groq.com
    // for Groq, ...). The previous hardcoded api.openai.com fallback broke
    // the models list for every OpenAI-compatible vendor in BOTH paths -
    // stored providers (401: their key went to OpenAI) and the pre-creation
    // fetchModelsByType probe (empty list, Codestral never surfaced) - and
    // sent foreign API keys to the wrong host. Found live on staging.
    //
    // getModelsUrl() is not always `<chat base>/models`: DeepInfra and
    // Cohere document the listing on a different path from their chat base.
    const url = provider.getApiUrl() ? provider.getModelsUrl() : 'https://api.openai.com/v1/models';
    // Azure OpenAI takes the key in `api-key`, not `Authorization`; every
    // other type on this path is a plain Bearer. getAuthHeaders() already
    // encodes that per type, so reuse it instead of hardcoding Bearer.
    const { 'Content-Type': _ct, ...authHeaders } = provider.getAuthHeaders();
    // callLlmProviderHttp runs the SSRF gate and applies the shared
    // content / redirect hygiene defaults before delegating to axios. The
    // provider's own posture (an allowlisted host, the self-hosting flag)
    // goes with it, so the list is read from wherever chat is allowed to go.
    const response = await callLlmProviderHttp({
      method: 'GET',
      url,
      headers: authHeaders,
      timeout: 10000,
    }, llmCallOptionsFor(provider));

    // Response shapes in the wild: OpenAI's `{data:[...]}` (most vendors),
    // a bare array (Together's /v1/models), and `{models:[...]}` for Cohere,
    // Google and Writer. The id is read from `id` first and `name` second,
    // which matters: Cohere puts the identifier in `name`, while Writer puts
    // a display label there ("Palmyra X5") and the real id in `id`, so
    // reading `name` first would fill the catalog with unusable strings.
    // Anything else yields an empty list, which the resolver reports as
    // NO_MODEL_CONFIGURED.
    const body = response.data;
    const models: any[] = Array.isArray(body)
      ? body
      : Array.isArray(body?.data)
        ? body.data
        : Array.isArray(body?.models)
          ? body.models
          : [];

    // Filter to chat-compatible models and sort by created date (newest first)
    const isOpenAI = provider.type === LlmProviderType.OPENAI;
    const chatModels = models
      .map((m: any) => ({ ...m, id: m.id ?? m.name }))
      .filter((m: any) => {
        const id = m.id?.toLowerCase() || '';
        // Always exclude non-chat models. 'embed' (not just 'embedding')
        // also catches Mistral's embedding models ('mistral-embed',
        // 'codestral-embed'), which its OpenAI-compat /models endpoint
        // lists alongside chat models. Codestral chat models
        // ('codestral-latest', 'codestral-2501', ...) pass through.
        if (id.includes('embed') || id.includes('whisper') || id.includes('tts')
          || id.includes('dall-e') || id.includes('realtime') || id.includes('moderation')
          // BAAI's bge family is embedding and rerank models only.
          || /(^|\/)bge-/.test(id) || id.includes('rerank')) {
          return false;
        }
        // Some vendors say what each model does (Privatemode's `tasks`:
        // generate, tool_calling, vision, embed, transcribe). A model
        // that says and does not generate text is not a chat model.
        if (Array.isArray(m.tasks) && m.tasks.length > 0 && !m.tasks.includes('generate')) {
          return false;
        }
        // For OpenAI specifically, only include GPT and o-series models
        if (isOpenAI) {
          return id.includes('gpt') || id.startsWith('o1') || id.startsWith('o3') || id.startsWith('o4');
        }
        // For other OpenAI-compatible providers, include all non-excluded models
        return true;
      })
      .sort((a: any, b: any) => (b.created || 0) - (a.created || 0))
      .map((m: any) => ({
        id: m.id,
        name: m.id,
        created: m.created,
        owned_by: m.owned_by,
        // The context window where the listing says it: vLLM-served hosts
        // (Hetzner, Exoscale) as max_model_len, others as context_length.
        contextLength: positiveInt(m.max_model_len ?? m.context_length ?? m.context_window),
      }));

    return chatModels;
  }

  private async fetchAnthropicModels(provider: LlmProvider): Promise<Array<{
    id: string;
    name: string;
    created?: number;
    owned_by?: string;
  }>> {
    const apiUrl = provider.configuration.apiUrl || 'https://api.anthropic.com/v1';
    // The list is cursor-paginated and defaults to 20 items, so without an
    // explicit limit the newest-first pick was made from a truncated page.
    // 1000 is the documented maximum.
    const response = await callLlmProviderHttp({
      method: 'GET',
      url: `${apiUrl}/models?limit=1000`,
      headers: {
        'x-api-key': provider.getDecryptedApiKey(),
        'anthropic-version': provider.configuration.apiVersion || '2023-06-01',
      },
      timeout: 10000,
    }, llmCallOptionsFor(provider));

    const models = response.data?.data || [];

    return models
      .sort((a: any, b: any) => {
        // Sort by created_at descending (newest first)
        const aDate = a.created_at ? new Date(a.created_at).getTime() : 0;
        const bDate = b.created_at ? new Date(b.created_at).getTime() : 0;
        return bDate - aDate;
      })
      .map((m: any) => ({
        id: m.id,
        name: m.display_name || m.id,
        created: m.created_at ? Math.floor(new Date(m.created_at).getTime() / 1000) : undefined,
        owned_by: 'anthropic',
      }));
  }

  private async fetchGoogleModels(provider: LlmProvider): Promise<Array<{
    id: string;
    name: string;
    created?: number;
    owned_by?: string;
  }>> {
    const apiKey = provider.getDecryptedApiKey();
    // The key travels in the x-goog-api-key header (Google's documented
    // scheme) rather than a ?key= query parameter. The base is the
    // provider's, so a configured apiUrl is honoured here too.
    const base = (provider.getApiUrl() || 'https://generativelanguage.googleapis.com/v1beta').replace(/(?<!\/)\/+$/, '');
    const response = await callLlmProviderHttp({
      method: 'GET',
      url: `${base}/models?pageSize=1000`,
      headers: apiKey ? { 'x-goog-api-key': apiKey } : {},
      timeout: 10000,
    }, llmCallOptionsFor(provider));
    const models = response.data?.models || [];

    return models
      .filter((m: any) => {
        // Only include generative models
        const methods = m.supportedGenerationMethods || [];
        return methods.includes('generateContent');
      })
      .map((m: any) => ({
        id: m.name?.replace('models/', '') || m.name,
        name: m.displayName || m.name,
        owned_by: 'google',
      }));
  }

  /**
   * Ollama's native model list — GET <server>/api/tags. The OpenAI-compat
   * /v1/models endpoint exists on recent Ollama versions but /api/tags is
   * the canonical surface and includes locally pulled models only.
   *
   * Keyless by default: the Authorization header is attached only when a
   * key is configured (auth proxy in front of Ollama). The tags call runs
   * through callLlmProviderHttp with llmCallOptionsFor so the
   * OLLAMA_ALLOW_PRIVATE_URLS escape hatch applies here exactly like it
   * does for chat.
   */
  private async fetchOllamaModels(provider: LlmProvider): Promise<Array<{
    id: string;
    name: string;
    created?: number;
    owned_by?: string;
  }>> {
    const baseUrl = provider.getOllamaBaseUrl();
    const headers: Record<string, string> = {};
    const apiKey = provider.getDecryptedApiKey();
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const response = await callLlmProviderHttp(
      {
        method: 'GET',
        url: `${baseUrl}/api/tags`,
        headers,
        timeout: 10000,
      },
      llmCallOptionsFor(provider),
    );

    const models = response.data?.models || [];

    return models
      .map((m: any) => ({
        id: m.name || m.model,
        name: m.name || m.model,
        created: m.modified_at ? Math.floor(new Date(m.modified_at).getTime() / 1000) : undefined,
        owned_by: 'ollama',
      }))
      .filter((m: any) => !!m.id)
      .sort((a: any, b: any) => (b.created || 0) - (a.created || 0));
  }

  /**
   * Fetch models by provider type and API key without needing a saved provider.
   * Used during provider creation to show available models before the provider is saved.
   */
  async fetchModelsByType(type: LlmProviderType, apiKey: string): Promise<Array<{
    id: string;
    name: string;
    created?: number;
    owned_by?: string;
  }>> {
    // Create a temporary provider-like object
    const tempProvider = new LlmProvider();
    tempProvider.type = type;
    tempProvider.configuration = { apiKey };

    return this.fetchModelsFromProvider(tempProvider);
  }

  getDefaultCapabilities(type: LlmProviderType): LlmProvider['capabilities'] {
    const baseCapabilities = {
      supportedModels: [],
      maxTokens: 4096,
      supportsFunctionCalling: false,
      supportsStreaming: false,
      supportsBatching: false,
      supportsVision: false,
      supportsAudio: false,
      supportsToolUse: false,
      supportedToolFormats: [],
    };

    // Models are fetched dynamically from provider APIs via fetchModelsFromProvider().
    // These defaults only define capability flags — supportedModels is intentionally
    // empty because the real list comes from the API at runtime.
    const openaiCompatible = {
      ...baseCapabilities,
      supportedModels: [],
      supportsFunctionCalling: true,
      supportsStreaming: true,
      supportsToolUse: true,
      supportedToolFormats: ['openai'],
    };

    switch (type) {
      case LlmProviderType.OPENAI:
        return { ...openaiCompatible, maxTokens: 128000, supportsVision: true };

      case LlmProviderType.ANTHROPIC:
        return {
          ...baseCapabilities,
          supportedModels: [],
          maxTokens: 200000,
          supportsStreaming: true,
          supportsVision: true,
          supportsToolUse: true,
          supportedToolFormats: ['anthropic'],
        };

      case LlmProviderType.GOOGLE:
        return {
          ...baseCapabilities,
          supportedModels: [],
          maxTokens: 1000000,
          supportsStreaming: true,
          supportsVision: true,
          supportsToolUse: true,
          supportedToolFormats: ['google'],
        };

      case LlmProviderType.MISTRAL:
        return { ...openaiCompatible, maxTokens: 128000 };

      case LlmProviderType.XAI:
        return { ...openaiCompatible, maxTokens: 131072, supportsVision: true };

      case LlmProviderType.DEEPSEEK:
        return { ...openaiCompatible, maxTokens: 64000 };

      case LlmProviderType.GROQ:
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.TOGETHER:
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.OPENROUTER:
        return { ...openaiCompatible, maxTokens: 200000, supportsVision: true };

      case LlmProviderType.AZURE_OPENAI:
        return { ...openaiCompatible, maxTokens: 128000, supportsVision: true };

      case LlmProviderType.AWS_BEDROCK:
        // The OpenAI-compatible surface on bedrock-runtime: chat, streaming
        // and client-side tool calling. Two honest caveats, recorded here
        // rather than papered over: Anthropic Claude models are NOT served
        // on this surface (Converse/Invoke only), and server-side tools
        // (web search and friends) are a bedrock-mantle feature. Vision is
        // per-model, so it is not claimed at the provider level.
        return { ...openaiCompatible, maxTokens: 200000 };

      case LlmProviderType.COHERE:
        // Chat rides Cohere's OpenAI-compatible Compatibility API, which
        // documents streaming, tool use and structured outputs.
        return { ...openaiCompatible, maxTokens: 128000 };

      case LlmProviderType.HUGGINGFACE:
        // The Inference Providers router is OpenAI-compatible: streaming
        // and tool calling both documented. Actual tool support varies by
        // the upstream provider a model is routed to; the router's own
        // /models listing carries a per-provider supports_tools flag.
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.OLLAMA:
        // OpenAI-compatible /v1 surface with tool calling and streaming.
        // Context window varies per local model; 32k is a conservative
        // default users can raise per provider.
        return { ...openaiCompatible, maxTokens: 32768 };

      // OpenAI-compatible inference hosts: tool calling and streaming on
      // the OpenAI path. maxTokens is a conservative context default
      // (the served models vary); the model card carries the real value.
      case LlmProviderType.FIREWORKS:
      case LlmProviderType.DEEPINFRA:
      case LlmProviderType.NOVITA:
      case LlmProviderType.BASETEN:
      case LlmProviderType.NEBIUS:
      case LlmProviderType.SAMBANOVA:
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.CEREBRAS:
        return { ...openaiCompatible, maxTokens: 65536 };

      case LlmProviderType.ZAI:
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.MOONSHOT:
        // Kimi K3 carries a 1M context window; streaming, standard OpenAI
        // tools and vision are all documented.
        return { ...openaiCompatible, maxTokens: 1000000, supportsVision: true };

      case LlmProviderType.QWEN:
        // Qwen3.8-max is ~1M in. Compatible-mode documents streaming and
        // standard OpenAI tools; it does NOT document a model listing.
        return { ...openaiCompatible, maxTokens: 1000000, supportsVision: true };

      case LlmProviderType.VERTEX_AI:
        // Gemini on Vertex through the OpenAI-compatible surface:
        // streaming and tool calling both documented.
        return { ...openaiCompatible, maxTokens: 1000000, supportsVision: true };

      case LlmProviderType.AZURE_AI_FOUNDRY:
        // The customer's own Foundry deployments; the context window is
        // whatever model they deployed, so this is a floor, not a claim.
        return { ...openaiCompatible, maxTokens: 128000, supportsVision: true };

      case LlmProviderType.DIGITALOCEAN:
        // Streaming and tool calling are not shown in a literal example on
        // the chat surface, only implied by "OpenAI-compatible". Flagged
        // here rather than asserted as verified; see
        // docs/design/call-only-vendors.md.
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.RUNPOD:
        // Streaming is documented; tool calling is explicitly
        // "depends on model and vLLM support", so it is per-model rather
        // than a provider-level guarantee.
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.MODAL:
        return { ...openaiCompatible, maxTokens: 131072 };

      case LlmProviderType.PERPLEXITY:
        // The Agent API is Responses-shaped: it streams, and it takes
        // custom function tools alongside its built-in web search. The
        // tool wire format is the flat Responses one, not Chat
        // Completions' nested {type:'function',function:{...}}.
        return {
          ...openaiCompatible,
          maxTokens: 128000,
          supportedToolFormats: ['openai_responses'],
        };

      // Profile rows that had only the base flags before profile rows got
      // the OpenAI-compatible ones below. Kept as they were: moving them is
      // its own change, with its own check per vendor.
      case LlmProviderType.STRAITLY:
      case LlmProviderType.MINIMAX:
      case LlmProviderType.UPSTAGE:
      case LlmProviderType.WRITER:
      case LlmProviderType.QIANFAN:
      case LlmProviderType.HUNYUAN:
      case LlmProviderType.VOLCENGINE:
      case LlmProviderType.SPARK:
        return baseCapabilities;
      default: {
        // A vendor that is a profile row speaking chat completions gets
        // the OpenAI-compatible flags, vision when its row says so. The
        // model card carries each model's real context window.
        const profile = providerProfile(type);
        if (profile && preferredBinding(profile).protocol === 'chat_completions') {
          return { ...openaiCompatible, maxTokens: 131072, supportsVision: profile.capabilities.includes('Vision') };
        }
        return baseCapabilities;
      }
    }
  }

  /**
   * What a provider call cost, in the currency it was priced in.
   *
   * `requestedModel` is the id that actually went on the wire: the provider
   * implementations send `request.model || provider.configuration.model`
   * (see requireModel), so pricing has to settle the same way. Pricing off
   * `provider.configuration.model` alone charged every routed call, every
   * `llm_call` node naming its own model and every OpenAI-compatible
   * request at whatever the provider row happened to be configured with,
   * and priced a provider with no configured model at exactly zero.
   *
   * Explicit metadata pricing wins, then the live price feed (or the
   * vendor's own price list on its profile), then the offline seed table.
   * Nothing is converted: a EUR price gives a EUR charge.
   */
  priceCall(
    provider: LlmProvider,
    inputTokens: number,
    outputTokens: number,
    requestedModel?: string,
  ): Charge {
    const configured = provider.configuration?.model || '';
    const model = (requestedModel || configured).toLowerCase();

    // 1. The provider's configured pricing from metadata. It describes that
    //    provider's own configured model, so a call that named a different
    //    model is not covered by it and falls through to the feed.
    const modelInfo = provider.metadata?.modelInfo;
    if (
      modelInfo?.inputTokenCost &&
      modelInfo?.outputTokenCost &&
      model === configured.toLowerCase()
    ) {
      return {
        amount: ((inputTokens / 1000) * modelInfo.inputTokenCost) + ((outputTokens / 1000) * modelInfo.outputTokenCost),
        currency: normaliseCurrency(modelInfo.currency),
      };
    }

    // 2. Feed first, seed table second (per 1K tokens)
    const pricing = this.getModelPricing(model, provider.type, ollamaHost(provider));
    if (pricing) {
      return {
        amount: ((inputTokens / 1000) * pricing.input) + ((outputTokens / 1000) * pricing.output),
        currency: pricing.currency,
      };
    }

    return { amount: 0, currency: BASE_CURRENCY };
  }

  /**
   * The USD part of a call's cost: its price when that is in dollars, and 0
   * when the call is priced in another currency. Every existing cost
   * column is dollars, so this is what may be added to one; the call's
   * full price is priceCall's, recorded per currency.
   */
  calculateProviderCost(
    provider: LlmProvider,
    inputTokens: number,
    outputTokens: number,
    requestedModel?: string,
  ): number {
    return usdPart(this.priceCall(provider, inputTokens, outputTokens, requestedModel));
  }

  /**
   * The currency a call to this model would be priced in, or null when the
   * model has no known price. What a spending limit's currency gate reads
   * before the call (common/cost-caps.ts).
   */
  pricedCurrency(provider: LlmProvider, requestedModel?: string): string | null {
    const configured = provider.configuration?.model || '';
    const model = (requestedModel || configured).toLowerCase();
    const modelInfo = provider.metadata?.modelInfo;
    if (modelInfo?.inputTokenCost && modelInfo?.outputTokenCost && model === configured.toLowerCase()) {
      return normaliseCurrency(modelInfo.currency);
    }
    const pricing = this.getModelPricing(model, provider.type, ollamaHost(provider));
    if (!pricing || (!pricing.input && !pricing.output)) return null;
    return normaliseCurrency(pricing.currency);
  }

  /**
   * Price for a (model, providerType) pair per 1K tokens, with its
   * currency: the feed's quote when it has one (feed prices are per 1M,
   * hence the division), else the offline seed table. Identical to the
   * table alone when no feed is wired in.
   */
  getModelPricing(
    model: string,
    providerType: LlmProviderType,
    opts: { selfHosted?: boolean } = {},
  ): { input: number; output: number; currency: string } | null {
    if (!model) return null;
    const quote = this.priceFeed?.lookup(providerType, model, opts);
    if (quote) {
      return { input: quote.inPerMTok / 1000, output: quote.outPerMTok / 1000, currency: normaliseCurrency(quote.currency) };
    }
    return getDefaultModelPricing(model, providerType, opts);
  }
}

/** Where an Ollama provider runs, for pricing: Ollama Cloud is priced, a server someone runs is free. */
function ollamaHost(provider: Pick<LlmProvider, 'type' | 'configuration'>): { selfHosted?: boolean } {
  return provider.type === LlmProviderType.OLLAMA ? { selfHosted: isSelfHostedOllama(provider) } : {};
}

/**
 * A call's charge from a models helper. A helper that only knows the USD
 * cost (a stand-in built for a spec, an older caller) is read as USD,
 * which is what its number has always been.
 */
export function priceWith(
  helper: Pick<LlmModelsHelper, 'calculateProviderCost'> & Partial<Pick<LlmModelsHelper, 'priceCall'>>,
  provider: LlmProvider,
  inputTokens: number,
  outputTokens: number,
  requestedModel?: string,
): Charge {
  if (typeof helper.priceCall === 'function') return helper.priceCall(provider, inputTokens, outputTokens, requestedModel);
  return { amount: helper.calculateProviderCost(provider, inputTokens, outputTokens, requestedModel) || 0, currency: BASE_CURRENCY };
}

// ────────────────────────────────────────────────────────────────────────
// Default model pricing catalog: OFFLINE SEED ONLY
//
// Live prices come from PriceFeedService (LiteLLM + OpenRouter) and win
// whenever the feed has an entry. This table is the fallback for
// air-gapped installs (MODEL_PRICE_FEED_DISABLED=true), for a replica
// that has not fetched yet, and for models absent from both feeds. It is
// not maintained as a source of truth.
//
// Dollars per 1K tokens (published per-1M prices divided by 1000).
// Substring rules: the lowercased model id is matched against `match`
// via includes(); the FIRST matching rule in a provider's list wins, so
// more specific ids must precede their prefixes (gpt-4o-mini before
// gpt-4o, gpt-4.1 before gpt-4, ...).
//
// These are list prices for estimation only. Reconciliation against
// provider actuals lives in the provider-usage module.
// ────────────────────────────────────────────────────────────────────────

export interface DefaultModelPricing {
  /** Substring matched against the lowercased model id; first hit wins. */
  match: string;
  /** Dollars per 1K input tokens. */
  input: number;
  /** Dollars per 1K output tokens. */
  output: number;
}

// OpenAI list prices as of 2026-01 (platform.openai.com/docs/pricing).
const OPENAI_PRICING: DefaultModelPricing[] = [
  { match: 'gpt-5-mini', input: 0.00025, output: 0.002 },
  { match: 'gpt-5-nano', input: 0.00005, output: 0.0004 },
  { match: 'gpt-5', input: 0.00125, output: 0.01 },
  { match: 'gpt-4.1-mini', input: 0.0004, output: 0.0016 },
  { match: 'gpt-4.1-nano', input: 0.0001, output: 0.0004 },
  { match: 'gpt-4.1', input: 0.002, output: 0.008 },
  { match: 'gpt-4o-mini', input: 0.00015, output: 0.0006 },
  { match: 'gpt-4o', input: 0.0025, output: 0.01 },
  { match: 'gpt-4-turbo', input: 0.01, output: 0.03 },
  { match: 'gpt-4-1106', input: 0.01, output: 0.03 },
  { match: 'gpt-4', input: 0.03, output: 0.06 },
  { match: 'gpt-3.5-turbo', input: 0.0005, output: 0.0015 },
  { match: 'o4-mini', input: 0.0011, output: 0.0044 },
  { match: 'o3-mini', input: 0.0011, output: 0.0044 },
  { match: 'o3', input: 0.002, output: 0.008 },
  { match: 'o1-mini', input: 0.003, output: 0.012 },
  { match: 'o1', input: 0.015, output: 0.06 },
  { match: 'text-embedding-3-small', input: 0.00002, output: 0 },
  { match: 'text-embedding-3-large', input: 0.00013, output: 0 },
];

// Anthropic list prices as of 2026-01 (docs.anthropic.com pricing).
// Anthropic list prices as of 2026-09 (claude.com/pricing). Rules are
// substring matches evaluated in order, so the more specific Opus 4.5+
// and Haiku 4.5 rules must precede the bare 'claude-opus-4' /
// 'claude-haiku-4' rules they would otherwise be shadowed by.
const ANTHROPIC_PRICING: DefaultModelPricing[] = [
  { match: 'claude-fable-5', input: 0.01, output: 0.05 },
  { match: 'claude-opus-5', input: 0.005, output: 0.025 },
  { match: 'claude-sonnet-5', input: 0.002, output: 0.01 },
  // Claude Haiku 5.5, prompts up to 100K tokens (the starter model's default).
  { match: 'claude-haiku-5', input: 0.0001, output: 0.0005 },
  { match: 'claude-haiku-4-5', input: 0.001, output: 0.005 },
  { match: 'claude-opus-4-5', input: 0.005, output: 0.025 },
  { match: 'claude-opus-4-6', input: 0.005, output: 0.025 },
  { match: 'claude-opus-4-7', input: 0.005, output: 0.025 },
  { match: 'claude-opus-4-8', input: 0.005, output: 0.025 },
  { match: 'claude-3-5-sonnet', input: 0.003, output: 0.015 },
  { match: 'claude-3-7-sonnet', input: 0.003, output: 0.015 },
  { match: 'claude-sonnet-4', input: 0.003, output: 0.015 },
  { match: 'claude-3-opus', input: 0.015, output: 0.075 },
  { match: 'claude-opus-4', input: 0.015, output: 0.075 },
  { match: 'claude-haiku-4', input: 0.001, output: 0.005 },
  { match: 'claude-3-5-haiku', input: 0.0008, output: 0.004 },
  { match: 'claude-3-haiku', input: 0.00025, output: 0.00125 },
];

// Google Gemini list prices as of 2026-01 (ai.google.dev/pricing);
// pro-tier prices are the <=200k-token prompt bracket.
const GOOGLE_PRICING: DefaultModelPricing[] = [
  { match: 'gemini-2.5-flash-lite', input: 0.0001, output: 0.0004 },
  { match: 'gemini-2.5-flash', input: 0.0003, output: 0.0025 },
  { match: 'gemini-2.5-pro', input: 0.00125, output: 0.01 },
  { match: 'gemini-2.0-flash', input: 0.0001, output: 0.0004 },
  { match: 'gemini-1.5-flash', input: 0.000075, output: 0.0003 },
  { match: 'gemini-1.5-pro', input: 0.00125, output: 0.005 },
  { match: 'gemini-pro', input: 0.00125, output: 0.005 },
  { match: 'gemini-2', input: 0.00125, output: 0.005 },
];

// Mistral La Plateforme list prices as of 2026-01 (mistral.ai/pricing).
const MISTRAL_PRICING: DefaultModelPricing[] = [
  { match: 'mistral-large', input: 0.002, output: 0.006 },
  { match: 'mistral-medium', input: 0.0004, output: 0.002 },
  { match: 'mistral-small', input: 0.0001, output: 0.0003 },
  { match: 'codestral', input: 0.0003, output: 0.0009 },
  { match: 'ministral-8b', input: 0.0001, output: 0.0001 },
  { match: 'ministral-3b', input: 0.00004, output: 0.00004 },
  { match: 'open-mistral-nemo', input: 0.00015, output: 0.00015 },
  { match: 'pixtral-large', input: 0.002, output: 0.006 },
  { match: 'pixtral', input: 0.00015, output: 0.00015 },
  // Embeddings are billed on input only.
  { match: 'mistral-embed', input: 0.0001, output: 0 },
];

// xAI list prices as of 2026-01 (docs.x.ai pricing).
const XAI_PRICING: DefaultModelPricing[] = [
  { match: 'grok-code', input: 0.0002, output: 0.0015 },
  { match: 'grok-4-fast', input: 0.0002, output: 0.0005 },
  { match: 'grok-4', input: 0.003, output: 0.015 },
  { match: 'grok-3-mini', input: 0.0003, output: 0.0005 },
  { match: 'grok-3', input: 0.003, output: 0.015 },
  { match: 'grok-2', input: 0.002, output: 0.01 },
];

// DeepSeek list prices as of 2026-01 (api-docs.deepseek.com pricing,
// cache-miss input rate).
const DEEPSEEK_PRICING: DefaultModelPricing[] = [
  { match: 'deepseek-chat', input: 0.00027, output: 0.0011 },
  { match: 'deepseek-v3', input: 0.00027, output: 0.0011 },
  { match: 'deepseek-reasoner', input: 0.00055, output: 0.0022 },
  { match: 'deepseek-r1', input: 0.00055, output: 0.0022 },
];

// Groq list prices as of 2026-01 (groq.com/pricing). Groq hosts open
// models at its own rates — do not reuse for other hosts.
const GROQ_PRICING: DefaultModelPricing[] = [
  { match: 'llama-4-scout', input: 0.00011, output: 0.00034 },
  { match: 'llama-4-maverick', input: 0.0002, output: 0.0006 },
  { match: 'llama-3.3-70b', input: 0.00059, output: 0.00079 },
  { match: 'llama-3.1-8b', input: 0.00005, output: 0.00008 },
  { match: 'gpt-oss-120b', input: 0.00015, output: 0.0006 },
  { match: 'gpt-oss-20b', input: 0.0001, output: 0.0005 },
  { match: 'gemma2', input: 0.0002, output: 0.0002 },
];

// Together list prices as of 2026-01 (together.ai/pricing).
const TOGETHER_PRICING: DefaultModelPricing[] = [
  { match: 'llama-4-scout', input: 0.00018, output: 0.00059 },
  { match: 'llama-4-maverick', input: 0.00027, output: 0.00085 },
  { match: 'llama-3.3-70b', input: 0.00088, output: 0.00088 },
  { match: 'llama-3.1-405b', input: 0.0035, output: 0.0035 },
  { match: 'llama-3.1-70b', input: 0.00088, output: 0.00088 },
  { match: 'llama-3.1-8b', input: 0.00018, output: 0.00018 },
  { match: 'qwen2.5-72b', input: 0.0012, output: 0.0012 },
];

// Cohere list prices as of 2026-01 (cohere.com/pricing).
const COHERE_PRICING: DefaultModelPricing[] = [
  { match: 'command-a', input: 0.0025, output: 0.01 },
  { match: 'command-r-plus', input: 0.0025, output: 0.01 },
  { match: 'command-r7b', input: 0.0000375, output: 0.00015 },
  { match: 'command-r', input: 0.00015, output: 0.0006 },
];

/**
 * Per-provider default pricing. A full Record so adding a new
 * LlmProviderType without deciding on pricing is a compile error; the
 * completeness spec additionally enforces non-empty tables for every
 * provider type whose chat dispatch computes cost from this catalog.
 *
 * Empty tables are deliberate:
 *  - AWS_BEDROCK has no chat dispatch implementation yet.
 *  - HUGGINGFACE and CUSTOM serve arbitrary models; their dispatch does
 *    not take the cost function and pricing must come from
 *    `metadata.modelInfo` on the provider.
 *  - OLLAMA is local inference and always costs $0. The zero table is
 *    load-bearing: getDefaultModelPricing() short-circuits for OLLAMA
 *    before the cross-provider fallback so a locally served
 *    'mistral-large' is never billed at Mistral's hosted list price.
 */
const SEED_PRICING: Partial<Record<LlmProviderType, DefaultModelPricing[]>> = {
  [LlmProviderType.OPENAI]: OPENAI_PRICING,
  // Azure OpenAI list prices track OpenAI's per-token list prices.
  [LlmProviderType.AZURE_OPENAI]: OPENAI_PRICING,
  [LlmProviderType.ANTHROPIC]: ANTHROPIC_PRICING,
  [LlmProviderType.GOOGLE]: GOOGLE_PRICING,
  [LlmProviderType.MISTRAL]: MISTRAL_PRICING,
  [LlmProviderType.XAI]: XAI_PRICING,
  [LlmProviderType.DEEPSEEK]: DEEPSEEK_PRICING,
  [LlmProviderType.GROQ]: GROQ_PRICING,
  [LlmProviderType.TOGETHER]: TOGETHER_PRICING,
  [LlmProviderType.COHERE]: COHERE_PRICING,
  // OpenRouter passes vendor models through at (approximately) vendor
  // list prices; ids like 'openai/gpt-4o' substring-match the vendor
  // rules. Groq/Together host-specific open-model rates are excluded —
  // OpenRouter routes those to many hosts at varying prices.
  [LlmProviderType.OPENROUTER]: [
    ...OPENAI_PRICING,
    ...ANTHROPIC_PRICING,
    ...GOOGLE_PRICING,
    ...MISTRAL_PRICING,
    ...XAI_PRICING,
    ...DEEPSEEK_PRICING,
    ...COHERE_PRICING,
  ],
  [LlmProviderType.AWS_BEDROCK]: [],
  [LlmProviderType.HUGGINGFACE]: [],
  // Zero-cost by design (local inference) — see doc comment above.
  [LlmProviderType.OLLAMA]: [],
  // OpenAI-compatible inference hosts added 2026-09: priced by the live
  // feed only (LiteLLM carries fireworks_ai, cerebras, deepinfra, novita,
  // perplexity, zai, baseten, nebius and sambanova). No seed rows on
  // purpose: prices are automatic, and the hosts' rates for shared open
  // models must not be borrowed from a vendor table (see
  // HOSTED_OPEN_MODEL_TYPES below).
  [LlmProviderType.FIREWORKS]: [],
  [LlmProviderType.CEREBRAS]: [],
  [LlmProviderType.DEEPINFRA]: [],
  [LlmProviderType.NOVITA]: [],
  [LlmProviderType.PERPLEXITY]: [],
  [LlmProviderType.ZAI]: [],
  [LlmProviderType.BASETEN]: [],
  [LlmProviderType.NEBIUS]: [],
  [LlmProviderType.SAMBANOVA]: [],
  // No seed prices for any of these: the live feed carries Moonshot and
  // Qwen, and the rest either price by the customer's own deployment or
  // have no feed namespace. An unpriced model is surfaced as unpriced
  // rather than billed at some other vendor's list price.
  [LlmProviderType.MOONSHOT]: [],
  [LlmProviderType.MINIMAX]: [],
  [LlmProviderType.UPSTAGE]: [],
  [LlmProviderType.WRITER]: [],
  [LlmProviderType.QIANFAN]: [],
  [LlmProviderType.HUNYUAN]: [],
  [LlmProviderType.VOLCENGINE]: [],
  [LlmProviderType.SPARK]: [],
  [LlmProviderType.QWEN]: [],
  [LlmProviderType.VERTEX_AI]: [],
  [LlmProviderType.AZURE_AI_FOUNDRY]: [],
  [LlmProviderType.DIGITALOCEAN]: [],
  [LlmProviderType.RUNPOD]: [],
  [LlmProviderType.MODAL]: [],
  [LlmProviderType.CUSTOM]: [],
};

/**
 * The offline seed, one entry per provider type.
 *
 * Only vendors with a hand-written seed table need an entry above.
 * Everything else defaults to empty, which is correct: live prices come
 * from the feed, and an empty seed is what a vendor the feed does not
 * cover should report rather than someone else's numbers.
 */
export const DEFAULT_MODEL_PRICING: Record<LlmProviderType, DefaultModelPricing[]> = Object.fromEntries(
  Object.values(LlmProviderType).map((type) => [type, SEED_PRICING[type] ?? []]),
) as Record<LlmProviderType, DefaultModelPricing[]>;

/**
 * Cross-provider fallback scan, preserving the historical behavior where
 * a known model name was priced regardless of provider type (e.g. a
 * CUSTOM provider proxying gpt-4o). Vendor tables only — host-specific
 * open-model rates (Groq/Together) are excluded because the same model
 * id costs different amounts per host.
 */
const GLOBAL_PRICING_FALLBACK: DefaultModelPricing[] = [
  ...OPENAI_PRICING,
  ...ANTHROPIC_PRICING,
  ...GOOGLE_PRICING,
  ...MISTRAL_PRICING,
  ...XAI_PRICING,
  ...DEEPSEEK_PRICING,
  ...COHERE_PRICING,
];

/**
 * Hosts that serve other vendors' open models at host-specific rates.
 * Priced by the live feed (LiteLLM lists every one of them); the seed
 * table stays empty and the cross-provider fallback is skipped for them.
 */
export const HOSTED_OPEN_MODEL_TYPES: ReadonlySet<LlmProviderType> = new Set([
  LlmProviderType.FIREWORKS,
  LlmProviderType.CEREBRAS,
  LlmProviderType.DEEPINFRA,
  LlmProviderType.NOVITA,
  LlmProviderType.BASETEN,
  LlmProviderType.NEBIUS,
  LlmProviderType.SAMBANOVA,
  // Serverless catalogs and the customer's own cloud: a model here is
  // billed at this host's rate (or the customer's own deployment cost),
  // never at the model author's list price.
  LlmProviderType.DIGITALOCEAN,
  LlmProviderType.RUNPOD,
  LlmProviderType.MODAL,
  LlmProviderType.AZURE_AI_FOUNDRY,
  LlmProviderType.AWS_BEDROCK,
  // Exoscale serves Hugging Face repos: a dedicated deployment is billed
  // per GPU-hour and on-demand per token at its own (tentative) rates.
  LlmProviderType.EXOSCALE,
]);

/**
 * Default pricing lookup for a (model, providerType) pair.
 * Returns { input, output } per 1K tokens with the currency they are in,
 * or null if unknown. The hand tables are USD; a vendor whose profile
 * carries its own price list is priced from that, in its currency.
 */
export function getDefaultModelPricing(
  model: string,
  providerType: LlmProviderType,
  opts: { selfHosted?: boolean } = {},
): { input: number; output: number; currency: string } | null {
  if (!model) return null;
  // Local inference is free: never price a model on an Ollama server
  // someone runs, and never fall through to the global vendor fallback —
  // a local 'mistral-large' or 'gpt-oss' would otherwise be billed at the
  // hosted vendor's list price. Explicit per-provider overrides via
  // metadata.modelInfo still apply (handled in priceCall). Ollama Cloud
  // is priced from its own published list only.
  if (providerType === LlmProviderType.OLLAMA) {
    if (opts.selfHosted !== false) return null;
    const listed = ollamaCloudPrice(model);
    return listed ? { input: listed.inPerMTok / 1000, output: listed.outPerMTok / 1000, currency: listed.currency } : null;
  }
  // The vendor's own published list, when its profile has one. Such a
  // vendor is never priced from anybody else's table either: a model it
  // does not list stays unpriced.
  if (providerProfile(providerType)?.prices) {
    const listed = vendorListPrice(providerType, model);
    return listed ? { input: listed.inPerMTok / 1000, output: listed.outPerMTok / 1000, currency: listed.currency } : null;
  }
  // Hosted open-model vendors serve the same model ids as each other and
  // as the model authors, at their own rates. Never price them from a
  // vendor table via the fallback ('deepseek-v3' on Novita is not billed
  // at DeepSeek's list price); the live feed prices them per host.
  if (HOSTED_OPEN_MODEL_TYPES.has(providerType)) return null;
  const rules = DEFAULT_MODEL_PRICING[providerType] ?? [];
  for (const rule of rules) {
    if (model.includes(rule.match)) return { input: rule.input, output: rule.output, currency: BASE_CURRENCY };
  }
  for (const rule of GLOBAL_PRICING_FALLBACK) {
    if (model.includes(rule.match)) return { input: rule.input, output: rule.output, currency: BASE_CURRENCY };
  }
  return null;
}
