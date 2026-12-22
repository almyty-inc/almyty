import { Logger } from '@nestjs/common';
import { LlmProviderType } from '../../entities/llm-provider-type';
import { replaceDelimited } from '../../common/security/linear-text';

/**
 * A vendor as data.
 *
 * Adding an inference vendor used to mean editing eight files across two
 * languages: an enum member, a base URL case, an auth case, two dispatch
 * lists, a model-list case, a price-feed row, a usage-capability row and
 * five catalog maps. The result was predictable. The list grew by whoever
 * was cheapest to wire rather than by who mattered, three enum-derived
 * guards had to be invented to catch the half-finished ones, and the
 * question of which vendors we carry kept being reopened.
 *
 * Almost none of that is code. A vendor is a base URL, an auth header, a
 * path, a listing shape and a pricing source. That is a row.
 *
 * `provider-profile.spec.ts` proves every profile reproduces exactly what
 * the entity's switches produce today, so the switches can be replaced by
 * a lookup with evidence rather than hope.
 *
 * See docs/design/layers.md, L2.
 */

/**
 * The wire protocols we implement.
 *
 * There is no single generic path with exceptions. There are several real
 * protocols, each spoken by many vendors, and each is ONE implementation
 * that many vendors share: implement it once and every vendor speaking it
 * becomes a row.
 *
 * The registry is closed in the sense that adding an entry is a
 * deliberate code change with an implementation, a test and documentation.
 * It is not a frozen list: vendor natives keep appearing, and several
 * expose capabilities their OpenAI-compatible mode hides, which is why
 * they earn a protocol rather than a quirk field.
 */
export type Protocol =
  | 'chat_completions'
  | 'responses'
  | 'anthropic_messages'
  | 'gemini_generate_content'
  | 'bedrock_converse'
  | 'cohere_v2'
  | 'dashscope_native'
  | 'embeddings'
  | 'rerank';
/**
 * The wire shapes that can score a caller-supplied continuation.
 *
 * Same rule as `Protocol` above: a scoring shape is ONE implementation
 * that many serving engines share, so it is code, and which engine speaks
 * which shape is data. Two exist because the open serving engines settled
 * on two conventions, not because two vendors wanted different things.
 *
 * - `openai_completions_echo`: the legacy completions route with
 *   `echo: true` and `logprobs`, which returns the logprob of every prompt
 *   token as well as the generated ones. Feeding the prompt plus the
 *   option as the prompt and reading back the option's own tokens is a
 *   teacher-forced score. vLLM's `prompt_logprobs` is the same idea on the
 *   same route.
 * - `tgi_decoder_input_details`: a generate route that returns prefill
 *   token logprobs when asked for input details, which is the same
 *   measurement arrived at from the other direction.
 *
 * Neither is the chat-completions route. Chat completions can report the
 * logprobs of tokens the model CHOSE, which is a different quantity: it
 * cannot tell you the probability of a string the model did not pick, and
 * scoring options is entirely a question about strings the model did not
 * pick.
 */
export type ScoringProtocol = 'openai_completions_echo' | 'tgi_decoder_input_details';

/**
 * Where a scoring call goes, when the surface has one.
 *
 * NO SHIPPED VENDOR PROFILE SETS THIS, and that is the honest state of the
 * world rather than an omission. Every profile in this file points at a
 * chat-completions surface, and no hosted vendor in the list documents a
 * teacher-forced scoring route on it. A card that claims it can score
 * carries its own route on `endpointRef.scoring` instead, which is the
 * shape that fits the case this exists for: a serving engine the customer
 * runs, reached through a generic provider row, where the base URL is a
 * box rather than a brand.
 *
 * The field lives here anyway because this is where a vendor fact belongs
 * the day a vendor documents one, and because putting it here keeps the
 * answer to "can this surface score" in the same row as the rest of what
 * the surface can do, rather than in a second list that drifts.
 */
export interface ScoringBinding {
  protocol: ScoringProtocol;
  /** Appended to the binding's base for a scoring call. */
  path: string;
}

/**
 * How the key reaches the vendor. Orthogonal to protocol: Vertex minting a
 * one-hour token per call is auth, not a different wire shape.
 */
export type ProviderAuth =
  /** `Authorization: Bearer <key>`, the overwhelming majority. */
  | { scheme: 'bearer'; extraHeaders?: Record<string, string> }
  /** A named header carrying the raw key, e.g. Azure's `api-key`. */
  | { scheme: 'header'; header: string; extraHeaders?: Record<string, string> }
  /** The vendor supplies its own headers elsewhere; emit none here. */
  | { scheme: 'none' };

/** One protocol a vendor speaks, and everything needed to speak it. */
export interface ProtocolBinding {
  protocol: Protocol;
  /** Exactly one binding per profile is preferred. Native beats compat. */
  preferred?: boolean;
  /**
   * The base. When the vendor serves several, `bases` maps the value of
   * `basesField` to one and `baseUrl` is the default. `{dotted.path}`
   * placeholders are filled from the configuration, with `||` giving a
   * default, which is how a base embedding an account's own region,
   * resource or endpoint id stays data.
   */
  baseUrl: string;
  bases?: Record<string, string>;
  basesField?: string;
  auth: ProviderAuth;
  /** Appended to the base for a call on this protocol. */
  path: string;
  /**
   * Appended to the base to list models, or null when the vendor
   * documents none. Null is a normal answer: the user names the model and
   * a miss surfaces as NO_MODEL_CONFIGURED.
   */
  listingPath: string | null;
  /**
   * Where a teacher-forced scoring call goes on this binding, absent when
   * the surface documents none. Absent is the normal answer today.
   */
  scoring?: ScoringBinding;
  /**
   * The model a call on this binding uses when the provider names none.
   * Set on an embeddings binding, where the vendor serves one model that
   * memory can use without anyone choosing it.
   */
  defaultModel?: string;
}

export interface ProviderProfile {
  key: LlmProviderType;
  displayName: string;
  /** One line on what this vendor serves, for the picker. */
  blurb: string;
  /** Protocols this vendor speaks. Most speak exactly one today. */
  protocols: ProtocolBinding[];
  /** Where live prices come from, or null when absent from the feed. */
  pricing: { litellm: string[]; openrouterPrefix: string | null } | null;
  capabilities: string[];
  /**
   * A gateway reaching many vendors behind one key. The routing decision
   * continues below us and which provider actually served a request is
   * not ours to know, so the route trace attributes it as a provider-side
   * hop with opaque cost. Where the response names the underlying
   * provider, record it and flag divergence.
   */
  aggregator?: boolean;
  keyUrl: string;
  docsUrl: string;
  /** The date this vendor's surface was last checked against its docs. */
  verified: string;
  /**
   * The vendor refuses an image given as a link, for every model it
   * serves, and takes only inline (base64 data URL) images. A linked
   * image is then described in text rather than sent and refused.
   */
  inlineImagesOnly?: boolean;
  /**
   * The chat completions field for the output limit, when it is not
   * `max_tokens`. OpenAI refuses `max_tokens` on its GPT-5 and o-series
   * models and takes `max_completion_tokens` on all of them.
   */
  outputLimitParam?: 'max_completion_tokens';
  /**
   * The status the vendor answers a model it does not serve (or the key may
   * not use) with, when that is not a 404. Hetzner answers 401, the same as
   * a refused key, so on such a 401 the runner asks for the model list to
   * tell the two apart (llm-chat-runner refusedTheModelNotTheKey).
   */
  unknownModelStatus?: 401;
  /**
   * How this vendor says the account's quota is used up, when its words
   * are its own: a response with this status whose body matches `pattern`
   * (and not `unless`) means out of credits, not a rate limit. Consulted
   * for this vendor only (model-errors isOutOfCreditsResponse).
   */
  quotaExhausted?: { status: number; pattern: RegExp; unless?: RegExp };
  /**
   * The vendor's own published price list, for a vendor neither price feed
   * carries. Prices stay in the currency the vendor charges in; nothing
   * converts them. Cards it prices carry pricingSource 'vendor_list'.
   * A list whose `checked` date is older than PRICE_LIST_STALE_DAYS is
   * still used, and said to be old (priceListStale).
   */
  prices?: VendorPriceList;
  /**
   * What connecting this vendor asks for besides the key: the values its
   * base template reads (`path` is where the value goes in the
   * configuration), or `apiUrl` for an address that replaces the base.
   * The one mechanism for such values: the connect form and the edit
   * page render these as they are, and validateProviderConfiguration
   * checks them (connectFieldErrors).
   */
  fields?: ProviderConfigField[];
}

/** One value the connect form asks for, as the profile describes it. */
export interface ProviderConfigField {
  path: string;
  label: string;
  placeholder?: string;
  hint?: string;
  required: boolean;
  /** A fixed choice, shown as a select. */
  options?: Array<{ value: string; label: string }>;
  /**
   * What a value must look like (a regular expression's source, anchored),
   * checked on the server and in the form. A value that goes into a host
   * name or a path has one, so it cannot change where the key is sent.
   */
  pattern?: string;
  /** Said when a required value is missing. A plain sentence. */
  missingMessage?: string;
  /** Said when a value does not match `pattern`. A plain sentence. */
  invalidMessage?: string;
}

/** A vendor's published per-token prices, in the currency it bills in. */
export interface VendorPriceList {
  /** ISO 4217 code, e.g. 'EUR', 'CHF'. */
  currency: string;
  /** Where the numbers were read, and when. */
  source: string;
  checked: string;
  /** Per million tokens, keyed by the model id the vendor's /models lists. */
  models: Record<string, { inPerMTok: number; outPerMTok: number }>;
}

const BEARER: ProviderAuth = { scheme: 'bearer' };

/** The region a Bedrock key calls in: it picks the host and which models are there. */
const BEDROCK_REGION_FIELD: ProviderConfigField = {
  path: 'bedrock.region',
  label: 'AWS region',
  placeholder: 'us-east-1',
  required: true,
  hint: 'Selects the bedrock-runtime host and which models are available there.',
  missingMessage: 'Add the AWS region your Bedrock models are in, such as us-east-1.',
};

/** Azure's resource and the name the customer gave the model (the `model` a call sends). */
function azureFields(resourcePlaceholder: string, deploymentPlaceholder: string): ProviderConfigField[] {
  return [
    {
      path: 'azure.resourceName',
      label: 'Resource name',
      placeholder: resourcePlaceholder,
      required: true,
      missingMessage: 'Add the name of your Azure resource. It is the first part of the resource\'s address in the Azure portal.',
    },
    {
      path: 'azure.deploymentName',
      label: 'Model name in Azure',
      placeholder: deploymentPlaceholder,
      required: true,
      hint: 'The name you gave the model when you set it up in Azure. Calls use it as the model.',
      missingMessage: 'Add the name you gave the model when you set it up in Azure.',
    },
  ];
}

/** Every RunPod URL carries an endpoint; there is no shared base without one. */
const RUNPOD_ENDPOINT_FIELD: ProviderConfigField = {
  path: 'runpod.endpointId',
  label: 'Endpoint',
  placeholder: 'gpt-oss-120b',
  required: true,
  hint: 'A public model slug (ready to use as is) or your own serverless endpoint id.',
  missingMessage: 'Add the RunPod endpoint: a public model slug such as gpt-oss-120b, or the id of your own serverless endpoint.',
};

/**
 * What connecting a vendor without a profile row asks for. Azure OpenAI
 * and Vertex AI build their URLs and auth in code of their own (a
 * deployment-scoped surface, a minted Google token), so they have no row;
 * their fields are still data, read through the same connectFields.
 */
const FIELDS_WITHOUT_PROFILE: Partial<Record<LlmProviderType, ProviderConfigField[]>> = {
  [LlmProviderType.AZURE_OPENAI]: azureFields('my-openai-resource', 'gpt-4o'),
  [LlmProviderType.VERTEX_AI]: [
    {
      path: 'vertex.projectId',
      label: 'Google Cloud project ID',
      placeholder: 'my-project-123',
      required: true,
      missingMessage: 'Add your Google Cloud project ID. It decides whose quota the calls use.',
    },
    {
      path: 'vertex.location',
      label: 'Location',
      placeholder: 'global',
      required: false,
      hint: 'global (default) or a region such as us-central1.',
    },
  ],
};

/**
 * The built-in vendors. Ordered as the create form offers them.
 */
export const PROVIDER_PROFILES: ProviderProfile[] = [
  {
    key: LlmProviderType.XAI,
    displayName: 'xAI (Grok)',
    blurb: 'Grok 4 and the Grok code models',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.x.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['xai'], openrouterPrefix: 'x-ai/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://console.x.ai',
    docsUrl: 'https://docs.x.ai/api',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.DEEPSEEK,
    displayName: 'DeepSeek',
    blurb: 'DeepSeek V4 and the reasoning line',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // Documented with no /v1 segment: chat at <base>/chat/completions.
        baseUrl: 'https://api.deepseek.com',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['deepseek'], openrouterPrefix: 'deepseek/' },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.MOONSHOT,
    displayName: 'Moonshot (Kimi)',
    blurb: 'Kimi K3 and the K2.7 coding models',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // api.moonshot.cn is the mainland platform and a separate account
        // namespace, not a mirror, so it is an apiUrl override.
        baseUrl: 'https://api.moonshot.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['moonshot'], openrouterPrefix: 'moonshotai/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision', '1M Context'],
    keyUrl: 'https://platform.kimi.ai/console/api-keys',
    docsUrl: 'https://platform.kimi.ai/docs',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.QWEN,
    displayName: 'Qwen (QwenCloud)',
    blurb: 'Qwen3 Max, Plus and Flash on QwenCloud',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        auth: BEARER,
        path: '/chat/completions',
        // Compatible-mode enumerates six OpenAI APIs and /models is not one.
        listingPath: null,
      },
    ],
    pricing: { litellm: ['dashscope'], openrouterPrefix: 'qwen/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision', '1M Context'],
    keyUrl: 'https://home.qwencloud.com/api-keys',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.ZAI,
    displayName: 'Z.ai (GLM)',
    blurb: 'GLM 5.3 and the GLM coding models',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.z.ai/api/paas/v4',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: null,
      },
    ],
    pricing: { litellm: ['zai'], openrouterPrefix: 'z-ai/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://z.ai/manage-apikey/apikey-list',
    docsUrl: 'https://docs.z.ai/api-reference',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.GROQ,
    displayName: 'Groq',
    blurb: 'Open models at very low latency',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.groq.com/openai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['groq'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://console.groq.com/keys',
    docsUrl: 'https://console.groq.com/docs',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.TOGETHER,
    displayName: 'Together AI',
    blurb: 'A large open-model catalog, and your own fine-tunes',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // api.together.xyz is an undocumented legacy alias that still answers.
        baseUrl: 'https://api.together.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['together_ai'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://api.together.ai/settings/api-keys',
    docsUrl: 'https://docs.together.ai',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.FIREWORKS,
    displayName: 'Fireworks AI',
    blurb: 'Open models and your own fine-tunes on dedicated GPUs',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.fireworks.ai/inference/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: null,
      },
    ],
    pricing: { litellm: ['fireworks_ai'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://fireworks.ai/account/api-keys',
    docsUrl: 'https://docs.fireworks.ai',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.CEREBRAS,
    displayName: 'Cerebras',
    blurb: 'Open models on wafer-scale hardware',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.cerebras.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['cerebras'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://cloud.cerebras.ai',
    docsUrl: 'https://inference-docs.cerebras.ai',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.DEEPINFRA,
    displayName: 'DeepInfra',
    blurb: 'Open models per token, and your own weights on dedicated GPUs',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.deepinfra.com/v1/openai',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['deepinfra'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://deepinfra.com/dash/api_keys',
    docsUrl: 'https://deepinfra.com/docs',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.NOVITA,
    displayName: 'Novita',
    blurb: 'Open models, and any Hugging Face repo on a dedicated endpoint',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.novita.ai/openai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['novita'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://novita.ai/settings/key-management',
    docsUrl: 'https://novita.ai/docs',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.BASETEN,
    displayName: 'Baseten',
    blurb: 'Open models, and your own weights or container',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://inference.baseten.co/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['baseten'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://app.baseten.co/settings/api_keys',
    docsUrl: 'https://docs.baseten.co',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.NEBIUS,
    displayName: 'Nebius Token Factory',
    blurb: 'Open models, and LoRA adapters on curated bases',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // Formerly Nebius AI Studio; api.studio.nebius.com still answers but
        // is undocumented.
        baseUrl: 'https://api.tokenfactory.nebius.com/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['nebius'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://tokenfactory.nebius.com',
    docsUrl: 'https://docs.tokenfactory.nebius.com',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.SAMBANOVA,
    displayName: 'SambaNova',
    blurb: 'Open models on RDU hardware',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.sambanova.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: null,
      },
    ],
    pricing: { litellm: ['sambanova'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://cloud.sambanova.ai/apis',
    docsUrl: 'https://docs.sambanova.ai',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.COHERE,
    displayName: 'Cohere',
    blurb: 'Command and the Cohere retrieval models',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // The native /v2/chat surface is not OpenAI-shaped, so chat rides the
        // Compatibility API; the model list stays on the native /v1/models.
        baseUrl: 'https://api.cohere.ai/compatibility/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['cohere_chat'], openrouterPrefix: 'cohere/' },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://dashboard.cohere.com/api-keys',
    docsUrl: 'https://docs.cohere.com/reference/about',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.DIGITALOCEAN,
    displayName: 'DigitalOcean Gradient',
    blurb: 'Open models on DigitalOcean serverless inference',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://inference.do-ai.run/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Streaming'],
    keyUrl: 'https://cloud.digitalocean.com/gen-ai',
    docsUrl: 'https://docs.digitalocean.com/products/gradient-ai-platform/',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.MODAL,
    displayName: 'Modal',
    blurb: 'Your own endpoints on Modal',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://inference.us-west.modal.direct/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Streaming'],
    keyUrl: 'https://modal.com/settings/tokens',
    docsUrl: 'https://modal.com/docs',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.AWS_BEDROCK,
    displayName: 'AWS Bedrock',
    blurb: 'Bedrock models in your own AWS account',
    fields: [BEDROCK_REGION_FIELD],
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // A Bedrock API key as a plain bearer; SigV4 is not needed here.
        baseUrl: 'https://bedrock-runtime.{bedrock.region||us-east-1}.amazonaws.com/openai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['bedrock'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://console.aws.amazon.com/bedrock',
    docsUrl: 'https://docs.aws.amazon.com/bedrock/',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.AZURE_AI_FOUNDRY,
    displayName: 'Azure AI Foundry',
    blurb: 'Foundry model deployments in your own Azure subscription',
    fields: azureFields('my-foundry-resource', 'deepseek-v3'),
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://{azure.resourceName}.services.ai.azure.com/openai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://ai.azure.com',
    docsUrl: 'https://learn.microsoft.com/azure/ai-foundry/',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.RUNPOD,
    displayName: 'RunPod',
    blurb: 'Your own serverless vLLM worker',
    fields: [RUNPOD_ENDPOINT_FIELD],
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // RunPod always carries an endpoint in the path; there is no shared
        // base without one.
        baseUrl: 'https://api.runpod.ai/v2/{runpod.endpointId}/openai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Streaming'],
    keyUrl: 'https://www.runpod.io/console/user/settings',
    docsUrl: 'https://docs.runpod.io',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.HETZNER,
    displayName: 'Hetzner',
    blurb: 'Open models run in Germany, prompts not stored',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // One host for every model; GET /models answers {data:[{id,
        // max_model_len}]}. An unknown or unauthorised model id answers
        // 401 rather than 404 (see model-errors.ts).
        baseUrl: 'https://inference.hetzner.com/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
      {
        // Anthropic Messages on the same token. Bearer only: the host
        // refuses x-api-key.
        protocol: 'anthropic_messages',
        baseUrl: 'https://inference.hetzner.com',
        auth: BEARER,
        path: '/v1/messages',
        listingPath: '/v1/models',
      },
      {
        protocol: 'embeddings',
        baseUrl: 'https://inference.hetzner.com/v1',
        auth: BEARER,
        path: '/embeddings',
        listingPath: '/models',
        defaultModel: 'BAAI/bge-m3',
      },
    ],
    pricing: null,
    prices: {
      currency: 'EUR',
      source: 'https://docs.hetzner.com/ai/inference-api/',
      checked: '2026-12-01',
      models: {
        'zai-org/GLM-5.3': { inPerMTok: 0.63, outPerMTok: 2.52 },
        'zai-org/GLM-5.3-Flash': { inPerMTok: 0.1, outPerMTok: 0.4 },
        'Aleph-Alpha/Kolibri-1': { inPerMTok: 0.07, outPerMTok: 0.28 },
        'BAAI/bge-m3': { inPerMTok: 0.01, outPerMTok: 0 },
      },
    },
    capabilities: ['Tool Use', 'Streaming', 'Vision', 'Embeddings'],
    // Hetzner's compatibility page lists, for all endpoints: "The API
    // rejects images from external URLs with status code 400". That is
    // the whole API, not one model (GLM-5.3-Flash is the only vision
    // model today), so it is a vendor fact.
    inlineImagesOnly: true,
    unknownModelStatus: 401,
    // A 429 that is a usage cap rather than a rate limit: "ResourceExhausted
    // - token limit exceeded" once the project's monthly token limit is
    // used up, "... rate limit exceeded" for a per-minute limit that
    // clears on its own. Only the first is out of quota.
    quotaExhausted: { status: 429, pattern: /\btoken limit exceeded\b/i, unless: /\brate limit\b/i },
    keyUrl: 'https://console.hetzner.com/create/inference-token',
    docsUrl: 'https://docs.hetzner.com/ai/inference-api/',
    verified: '2026-12-01',
  },
  {
    key: LlmProviderType.INFOMANIAK,
    displayName: 'Infomaniak',
    blurb: 'Open models run in Switzerland',
    fields: [
      {
        path: 'infomaniak.productId',
        label: 'AI product ID',
        placeholder: '104857',
        required: true,
        hint: 'The number of your AI Tools product, shown in the Infomaniak Manager under AI Tools.',
        pattern: '^\\d+$',
        missingMessage: 'Add your Infomaniak AI product ID. You find it in the Infomaniak Manager under AI Tools.',
        invalidMessage: 'The Infomaniak AI product ID is a number. You find it in the Infomaniak Manager under AI Tools.',
      },
    ],
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // The v2 surface. Its base always carries the account's AI product
        // id, an integer GET https://api.infomaniak.com/1/ai returns; there
        // is no shared base without one.
        baseUrl: 'https://api.infomaniak.com/2/ai/{infomaniak.productId}/openai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    // Keyed by the ids the models page names. Where /models answers other
    // ids, those models stay unpriced rather than guessed.
    prices: {
      currency: 'CHF',
      source: 'https://www.infomaniak.com/en/hosting/ai-services/prices',
      checked: '2026-12-01',
      models: {
        'moonshotai/Kimi-K2.6': { inPerMTok: 0.6, outPerMTok: 3 },
        'Qwen/Qwen3.5-397B-A17B-FP8': { inPerMTok: 0.8, outPerMTok: 3.6 },
        'Qwen/Qwen3.8-27B-FP8': { inPerMTok: 0.4, outPerMTok: 3 },
        'mistralai/Mistral-Small-4-119B-2603': { inPerMTok: 0.2, outPerMTok: 0.75 },
        'swiss-ai/Apertus-v1.5-70B': { inPerMTok: 0.7, outPerMTok: 2.5 },
        'google/gemma-4-31B-it': { inPerMTok: 0.2, outPerMTok: 0.4 },
        'mistralai/Ministral-3-14B-Instruct-2512': { inPerMTok: 0.3, outPerMTok: 0.4 },
        'Qwen/Qwen3-Embedding-8B': { inPerMTok: 0.07, outPerMTok: 0 },
      },
    },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://manager.infomaniak.com/v3/ng/profile/user/token/list',
    docsUrl: 'https://developer.infomaniak.com/docs/api/post/2/ai/%7Bproduct_id%7D/openai/v1/chat/completions',
    verified: '2026-12-01',
  },
  {
    key: LlmProviderType.EXOSCALE,
    displayName: 'Exoscale',
    blurb: 'Your dedicated inference deployments, or the shared on-demand endpoint',
    fields: [
      {
        path: 'exoscale.kind',
        label: 'Endpoint',
        required: false,
        options: [
          { value: 'on_demand', label: 'On-demand inference (shared)' },
          { value: 'dedicated', label: 'A dedicated deployment' },
        ],
      },
      {
        path: 'exoscale.deploymentId',
        label: 'Deployment ID',
        placeholder: '3f2a9c1e-...',
        required: false,
        hint: 'For a dedicated deployment: the first part of its address, https://<id>.inference.<zone>.exoscale-cloud.com/v1',
        pattern: '^[a-z0-9-]+$',
        missingMessage: "Add the ID of your Exoscale deployment. It is the first part of the deployment's address in the Exoscale portal.",
        invalidMessage: "A deployment ID has only lowercase letters, digits and dashes. Copy it from the deployment's address in the Exoscale portal.",
      },
      {
        path: 'exoscale.zone',
        label: 'Zone',
        placeholder: 'de-fra-1',
        required: false,
        hint: 'Where the deployment runs. On-demand inference is in at-vie-2.',
        pattern: '^[a-z0-9-]+$',
        missingMessage: 'Add the zone your Exoscale deployment runs in, such as de-fra-1.',
        invalidMessage: 'A zone has only lowercase letters, digits and dashes, such as de-fra-1.',
      },
    ],
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // Two products on one key type (an AI API key, as a bearer), both
        // vLLM. On-demand is one shared host per zone (preview, at-vie-2
        // only today); a dedicated deployment has a host of its own in the
        // zone it runs in. Its model id is the Hugging Face repo it serves.
        baseUrl: 'https://inference.{exoscale.zone||at-vie-2}.exoscale-cloud.com/v1',
        bases: {
          on_demand: 'https://inference.{exoscale.zone||at-vie-2}.exoscale-cloud.com/v1',
          dedicated: 'https://{exoscale.deploymentId}.inference.{exoscale.zone}.exoscale-cloud.com/v1',
        },
        basesField: 'exoscale.kind',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    // A dedicated deployment is billed per GPU-hour, not per token, and
    // on-demand prices are still marked tentative, so no price list yet.
    pricing: null,
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://portal.exoscale.com',
    docsUrl: 'https://community.exoscale.com/product/concrete-ai/dedicated-inference/quick-start/',
    verified: '2026-12-01',
  },
  {
    key: LlmProviderType.PRIVATEMODE,
    displayName: 'Privatemode',
    blurb: 'Open models on confidential-computing hardware',
    fields: [
      {
        path: 'apiUrl',
        label: 'Proxy address',
        placeholder: 'http://privatemode-proxy:8080/v1',
        required: false,
        hint:
          "Leave empty to use Privatemode's API directly. almyty doesn't check that Privatemode's servers " +
          'are the confidential ones; run their proxy next to almyty and enter its address here if you need that check.',
      },
    ],
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // The proxyless API: prompts are processed in encrypted memory,
        // but nothing on our side checks the hardware's attestation. That
        // check is what privatemode-proxy does; a customer who runs it
        // next to almyty sets its address as the base, and the proxy
        // passes our bearer key through unchanged.
        baseUrl: 'https://proxyless-api.privatemode.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    prices: {
      currency: 'EUR',
      source: 'https://docs.privatemode.ai/pricing/',
      checked: '2026-12-01',
      models: {
        'glm-5.3': { inPerMTok: 1.55, outPerMTok: 5.74 },
        'glm-latest': { inPerMTok: 1.55, outPerMTok: 5.74 },
        'glm-5.3-flash': { inPerMTok: 0.2, outPerMTok: 0.65 },
        'glm-flash-latest': { inPerMTok: 0.2, outPerMTok: 0.65 },
        'gpt-oss-120b': { inPerMTok: 0.2, outPerMTok: 0.65 },
        'deepseek-ocr-2': { inPerMTok: 0.77, outPerMTok: 1.27 },
        'qwen3-embedding-4b': { inPerMTok: 0.13, outPerMTok: 0 },
      },
    },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://portal.privatemode.ai',
    docsUrl: 'https://docs.privatemode.ai/api/proxyless-api/',
    verified: '2026-12-01',
  },
  {
    key: LlmProviderType.OPENAI,
    displayName: 'OpenAI',
    blurb: 'GPT-5 and the o-series',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.openai.com/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['openai'], openrouterPrefix: 'openai/' },
    outputLimitParam: 'max_completion_tokens',
    capabilities: ['Tool Use', 'Streaming', 'Vision', 'JSON Mode'],
    keyUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://platform.openai.com/docs/api-reference',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.MISTRAL,
    displayName: 'Mistral AI',
    blurb: 'Mistral Large, Medium and Codestral',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.mistral.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['mistral'], openrouterPrefix: 'mistralai/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://console.mistral.ai/api-keys',
    docsUrl: 'https://docs.mistral.ai/api/',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.MINIMAX,
    displayName: 'MiniMax',
    blurb: 'MiniMax M3 and the M2 family',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.minimax.io/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['minimax'], openrouterPrefix: 'minimax/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision', '1M Context'],
    keyUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
    docsUrl: 'https://platform.minimax.io/docs/api-reference/text-chat-openai',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.UPSTAGE,
    displayName: 'Upstage Solar',
    blurb: 'Solar Pro 4 and Solar Mini',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.upstage.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        // Undocumented, but the route answers. Attempted, and a miss degrades
        // to NO_MODEL_CONFIGURED rather than a guessed model id.
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://console.upstage.ai/api-keys',
    docsUrl: 'https://console.upstage.ai/docs/capabilities/generate/chat',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.WRITER,
    displayName: 'Writer (Palmyra)',
    blurb: 'Palmyra X6, X5 and the domain models',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.writer.com/v1',
        auth: BEARER,
        // The one vendor whose chat path is not /chat/completions. A field,
        // not a reason to skip it.
        path: '/chat',
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Tool Use', 'Streaming', '1M Context'],
    keyUrl: 'https://app.writer.com/aistudio/organization/api-keys',
    docsUrl: 'https://dev.writer.com/api-reference/completion-api/chat-completion',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.QIANFAN,
    displayName: 'Baidu ERNIE (Qianfan)',
    blurb: 'ERNIE 5.1 and the open models Qianfan hosts',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://qianfan.baidubce.com/v2',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: null,
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
    docsUrl: 'https://cloud.baidu.com/doc/qianfan-api/s/3m7of64lb',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.HUNYUAN,
    displayName: 'Tencent Hunyuan (TokenHub)',
    blurb: 'Hunyuan, plus DeepSeek, GLM, Kimi and MiniMax on TokenHub',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['tencent'], openrouterPrefix: null },
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://console.cloud.tencent.com/tokenhub/apikey',
    docsUrl: 'https://www.tencentcloud.com/act/pro/tokenhub',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.VOLCENGINE,
    displayName: 'ByteDance Doubao (Ark)',
    blurb: 'Doubao Seed 2.0, and DeepSeek on Ark',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // BytePlus and Volcengine are separate products with separate
        // accounts, keys and model names, so the edition is chosen.
        baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
        bases: {
          international: 'https://ark.ap-southeast.bytepluses.com/api/v3',
          mainland: 'https://ark.cn-beijing.volces.com/api/v3',
        },
        basesField: 'ark.edition',
        auth: BEARER,
        path: '/chat/completions',
        // Ark has no listing: the vendor's own SDK ships no models resource.
        listingPath: null,
      },
    ],
    pricing: null,
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    keyUrl: 'https://ai.byteplus.com/ark/region:ap-southeast-1/apikey',
    docsUrl: 'https://docs.byteplus.com/en/docs/ModelArk/1494384',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.SPARK,
    displayName: 'iFlytek Spark',
    blurb: 'Spark X2, X1.5 and the 4.0 Ultra line',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        // X2 and X1.5 both answer to the model id `spark-x`, so the model
        // field cannot tell them apart and the generation is required.
        baseUrl: 'https://spark-api-open.xf-yun.com/x2',
        bases: {
          x2: 'https://spark-api-open.xf-yun.com/x2',
          'x1.5': 'https://spark-api-open.xf-yun.com/v2',
          legacy: 'https://spark-api-open.xf-yun.com/v1',
        },
        basesField: 'spark.generation',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: null,
      },
    ],
    pricing: null,
    capabilities: ['Tool Use', 'Streaming'],
    keyUrl: 'https://console.xfyun.cn/services/bmx1',
    docsUrl: 'https://www.xfyun.cn/doc/spark/X1http.html',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.STRAITLY,
    displayName: 'Straitly',
    blurb: 'One key across 177 models, with cashback instead of a markup',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://api.straitly.ai/v1',
        auth: BEARER,
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    // Absent from the cost map. It bills at provider list price and
    // returns cashback, so a feed number would misstate what a customer
    // actually pays in either direction.
    pricing: null,
    capabilities: ['Tool Use', 'Streaming'],
    aggregator: true,
    keyUrl: 'https://straitly.ai',
    docsUrl: 'https://straitly.ai',
    verified: '2026-09-10',
  },
  {
    key: LlmProviderType.OPENROUTER,
    displayName: 'OpenRouter',
    blurb: 'One key across hundreds of models and providers',
    protocols: [
      {
        protocol: 'chat_completions',
        preferred: true,
        baseUrl: 'https://openrouter.ai/api/v1',
        auth: {
          scheme: 'bearer',
        // App attribution. X-OpenRouter-Title superseded X-Title, which is
        // still accepted for backwards compatibility. Categories take at
        // most two values from OpenRouter's fixed list.
          extraHeaders: {
            'HTTP-Referer': 'https://almyty.com',
            'X-OpenRouter-Title': 'almyty',
            'X-OpenRouter-Categories': 'general-chat,personal-agent',
          },
        },
        path: '/chat/completions',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['openrouter'], openrouterPrefix: '' },
    capabilities: ['Tool Use', 'Streaming', 'Vision'],
    aggregator: true,
    keyUrl: 'https://openrouter.ai/keys',
    docsUrl: 'https://openrouter.ai/docs',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.ANTHROPIC,
    displayName: 'Anthropic',
    blurb: 'Claude Opus, Sonnet and Haiku',
    protocols: [
      {
        protocol: 'anthropic_messages',
        preferred: true,
        baseUrl: 'https://api.anthropic.com/v1',
        // Not a bearer: Anthropic takes the key in x-api-key alongside a
        // required API version header.
        auth: { scheme: 'header', header: 'x-api-key', extraHeaders: { 'anthropic-version': '{apiVersion||2023-06-01}' } },
        path: '/messages',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['anthropic'], openrouterPrefix: 'anthropic/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision', '1M Context'],
    keyUrl: 'https://console.anthropic.com/settings/keys',
    docsUrl: 'https://docs.anthropic.com/en/api/',
    verified: '2026-09-09',
  },
  {
    key: LlmProviderType.GOOGLE,
    displayName: 'Google Gemini',
    blurb: 'Gemini Pro and Flash on the Gemini Developer API',
    protocols: [
      {
        protocol: 'gemini_generate_content',
        preferred: true,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        // The key goes in a header: the ?key= query parameter still works but
        // Google's own guidance calls out that it leaks through URL scans.
        auth: { scheme: 'header', header: 'x-goog-api-key' },
        path: '/models',
        listingPath: '/models',
      },
    ],
    pricing: { litellm: ['gemini'], openrouterPrefix: 'google/' },
    capabilities: ['Tool Use', 'Streaming', 'Vision', '1M Context'],
    keyUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    verified: '2026-09-09',
  },];

const BY_KEY = new Map(PROVIDER_PROFILES.map((p) => [p.key, p] as const));

export function providerProfile(type: LlmProviderType): ProviderProfile | undefined {
  return BY_KEY.get(type);
}

/**
 * Whether this vendor serves a model list, so its models can be found
 * rather than named. When it does not (Qwen, Z.ai, Fireworks, SambaNova,
 * Ark, Spark on their compatible surfaces; Vertex AI, which has no
 * profile), connecting it needs the one model to use. Types without a
 * profile otherwise list through their own code path.
 */
export function providerListsModels(type: LlmProviderType): boolean {
  const profile = BY_KEY.get(type);
  if (profile) return profile.protocols.some((b) => !!b.listingPath);
  return type !== LlmProviderType.VERTEX_AI;
}

/** The binding a call uses by default: the preferred one, else the first. */
export function preferredBinding(profile: ProviderProfile): ProtocolBinding {
  return profile.protocols.find((b) => b.preferred) ?? profile.protocols[0];
}

/** A vendor's binding for one protocol, when it speaks it. */
export function bindingFor(profile: ProviderProfile, protocol: Protocol): ProtocolBinding | undefined {
  return profile.protocols.find((b) => b.protocol === protocol);
}

/** Read a dotted path out of a provider's configuration. */
function at(configuration: Record<string, any> | undefined, path: string): string | undefined {
  const value = path.split('.').reduce<any>((acc, part) => (acc == null ? acc : acc[part]), configuration);
  return typeof value === 'string' ? value : undefined;
}

/**
 * What any value filled into a base URL must look like when its field
 * names no stricter pattern: dot-separated runs of letters, digits, `_`
 * and `-`. No `/`, `@`, `:`, `?`, `#` or `%`, so a value can name a
 * resource inside the vendor's host or path and never a different host.
 */
const SAFE_URL_VALUE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/** A configured value that would change where a base URL points. */
export class UnsafeProviderConfigValueError extends Error {
  constructor(readonly path: string, message: string) {
    super(message);
    this.name = 'UnsafeProviderConfigValueError';
  }
}

/** Every field the configuration can carry, by path, across all vendors. */
function fieldByPath(): Map<string, ProviderConfigField> {
  if (!FIELD_BY_PATH) {
    FIELD_BY_PATH = new Map();
    for (const field of [...PROVIDER_PROFILES.flatMap((p) => p.fields ?? []), ...Object.values(FIELDS_WITHOUT_PROFILE).flat()]) {
      if (field && !FIELD_BY_PATH.has(field.path)) FIELD_BY_PATH.set(field.path, field);
    }
  }
  return FIELD_BY_PATH;
}
let FIELD_BY_PATH: Map<string, ProviderConfigField> | null = null;

/** Why a value is not allowed at `path`, or null when it is. */
function unsafeValueReason(path: string, value: string): string | null {
  const field = fieldByPath().get(path);
  const pattern = field?.pattern ? new RegExp(field.pattern) : SAFE_URL_VALUE;
  if (pattern.test(value)) return null;
  return field?.invalidMessage ?? `${field?.label ?? path} has characters an address cannot carry.`;
}

/**
 * Fill `{dotted.path||default}` placeholders from the configuration. A
 * base URL (`url`) is filled only with values that pass their field's
 * pattern, so a stored value cannot send the key to another host; the
 * save path refuses such a value first (connectFieldErrors), this is the
 * same check where the URL is made.
 */
function fill(template: string, configuration: Record<string, any>, url = false): string {
  return replaceDelimited(template, '{', '}', (_match, path: string) => {
    const [dotted, fallback = ''] = path.split('||');
    const value = at(configuration, dotted.trim());
    if (value === undefined) return fallback.trim();
    if (url) {
      const reason = unsafeValueReason(dotted.trim(), value);
      if (reason) throw new UnsafeProviderConfigValueError(dotted.trim(), reason);
    }
    return value;
  });
}

/**
 * The base URL a binding resolves to for a given configuration.
 *
 * A stored `apiUrl` always wins, which is how a customer reaches a
 * regional or self-hosted variant we do not enumerate. Otherwise: the
 * selected base when the vendor serves several, then `{dotted.path}`
 * substitution.
 */
export function bindingBaseUrl(binding: ProtocolBinding, configuration: Record<string, any> = {}): string {
  const explicit = configuration.apiUrl;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  let template = binding.baseUrl;
  if (binding.bases && binding.basesField) {
    const selected = at(configuration, binding.basesField);
    if (selected && binding.bases[selected]) template = binding.bases[selected];
  }
  return fill(template, configuration, true);
}

/** The base URL this profile resolves to on its preferred protocol. */
export function profileBaseUrl(profile: ProviderProfile, configuration: Record<string, any> = {}): string {
  return bindingBaseUrl(preferredBinding(profile), configuration);
}

/**
 * Sent on every outbound call regardless of vendor, so a profile never
 * has to restate them.
 */
export const COMMON_HEADERS: Record<string, string> = {
  'User-Agent': 'almyty/1.0',
  'Content-Type': 'application/json',
};

/** The headers a binding sends for a key, matching the entity's switch exactly. */
export function bindingAuthHeaders(
  binding: ProtocolBinding,
  apiKey: string | undefined,
  configuration: Record<string, any> = {},
): Record<string, string> {
  if (binding.auth.scheme === 'none' || !apiKey) return { ...COMMON_HEADERS };
  const keyed: Record<string, string> =
    binding.auth.scheme === 'bearer'
      ? { Authorization: `Bearer ${apiKey}` }
      : { [binding.auth.header]: apiKey };
  // Extra header VALUES take the same {dotted.path||default} substitution
  // as a base URL, so a vendor header the customer can pin stays data.
  // Anthropic's version header is the case that proves it: the switch
  // honoured configuration.apiVersion and a hardcoded profile silently
  // dropped that override.
  const extra = Object.fromEntries(
    Object.entries(binding.auth.extraHeaders ?? {}).map(([k, v]) => [k, fill(v, configuration)]),
  );
  return { ...keyed, ...extra, ...COMMON_HEADERS };
}

/** The headers this profile sends on its preferred protocol. */
export function profileAuthHeaders(
  profile: ProviderProfile,
  apiKey: string | undefined,
  configuration: Record<string, any> = {},
): Record<string, string> {
  return bindingAuthHeaders(preferredBinding(profile), apiKey, configuration);
}

/**
 * The configuration fields the preferred base still needs: placeholders
 * in the selected template with no `||` default and nothing configured.
 * Empty when a stored apiUrl supplies the whole base. This is how a
 * template base (an account's product id, a deployment's host) is
 * validated without a case per vendor.
 */
export function missingBaseFields(profile: ProviderProfile, configuration: Record<string, any> = {}): string[] {
  if (typeof configuration.apiUrl === 'string' && configuration.apiUrl.length > 0) return [];
  const binding = preferredBinding(profile);
  let template = binding.baseUrl;
  if (binding.bases && binding.basesField) {
    const selected = at(configuration, binding.basesField);
    if (selected && binding.bases[selected]) template = binding.bases[selected];
  }
  const missing: string[] = [];
  for (const match of template.matchAll(/\{([^{}]+)\}/g)) {
    const [dotted, fallback] = match[1].split('||');
    if (fallback !== undefined) continue;
    const value = at(configuration, dotted.trim());
    if (!value || !value.trim()) missing.push(dotted.trim());
  }
  return missing;
}

/**
 * What connecting a vendor asks for besides the key: its profile's
 * `fields`, or for a vendor without a row (Azure OpenAI, Vertex AI) the
 * same data kept beside the rows. The one list the connect form, the
 * edit page (GET /llm-providers/provider-types) and validation read.
 */
export function connectFields(type: LlmProviderType | string): ProviderConfigField[] {
  return BY_KEY.get(type as LlmProviderType)?.fields ?? FIELDS_WITHOUT_PROFILE[type as LlmProviderType] ?? [];
}

/** One field a configuration gets wrong, in words the form can show. */
export interface ConnectFieldError {
  path: string;
  message: string;
}

/**
 * Everything wrong with a configuration's connect fields, in field order:
 * a required value missing, a value that does not match its pattern or
 * is not one of its options, and a value the vendor's base address needs
 * that is not there (an Exoscale dedicated deployment's id and zone).
 * Empty when the configuration can be used.
 */
export function connectFieldErrors(type: LlmProviderType | string, configuration: Record<string, any> = {}): ConnectFieldError[] {
  const errors: ConnectFieldError[] = [];
  const seen = new Set<string>();
  const fields = connectFields(type);
  const missingMessage = (path: string) => {
    const field = fields.find((f) => f.path === path) ?? fieldByPath().get(path);
    return field?.missingMessage ?? `Add the ${field?.label ?? path}.`;
  };
  for (const field of fields) {
    const raw = path(configuration, field.path);
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (value === undefined || value === null || value === '') {
      if (field.required) {
        errors.push({ path: field.path, message: missingMessage(field.path) });
        seen.add(field.path);
      }
      continue;
    }
    if (typeof value !== 'string') {
      errors.push({ path: field.path, message: field.invalidMessage ?? `${field.label} must be text.` });
      seen.add(field.path);
      continue;
    }
    if (field.options && !field.options.some((o) => o.value === value)) {
      errors.push({ path: field.path, message: `Choose one of: ${field.options.map((o) => o.label).join(', ')}.` });
      seen.add(field.path);
      continue;
    }
    if (field.pattern && !new RegExp(field.pattern).test(value)) {
      errors.push({ path: field.path, message: field.invalidMessage ?? `${field.label} is not in the expected form.` });
      seen.add(field.path);
    }
  }
  const profile = BY_KEY.get(type as LlmProviderType);
  if (profile) {
    for (const missing of missingBaseFields(profile, configuration)) {
      if (!seen.has(missing)) errors.push({ path: missing, message: missingMessage(missing) });
    }
  }
  return errors;
}

/** Any value at a dotted path, not only strings (`at` reads strings). */
function path(configuration: Record<string, any> | undefined, dotted: string): unknown {
  return dotted.split('.').reduce<any>((acc, part) => (acc == null ? acc : acc[part]), configuration);
}

/** A model's price from its vendor's published list, in that list's currency. */
export interface VendorListPrice {
  inPerMTok: number;
  outPerMTok: number;
  currency: string;
  source: string;
  checked: string;
}

/**
 * The vendor's own price for a model, when its profile carries a price
 * list and the list names the model (see listedPrice for how ids match).
 */
export function vendorListPrice(type: string, vendorModelId: string): VendorListPrice | null {
  const prices = BY_KEY.get(type as LlmProviderType)?.prices;
  if (!prices || !vendorModelId) return null;
  const hit = listedPrice(prices, vendorModelId);
  if (hit) warnIfPriceListStale(type);
  return hit;
}

/**
 * A model id reduced to its name: lowercased, without a namespace
 * ("moonshotai/"), a ":tag" ("deepseek-v4.1-flash:1214", ":latest") or a
 * "-cloud" suffix ("glm-5.3:cloud", "gpt-oss:120b-cloud" is "gpt-oss").
 */
export function modelNameKey(id: string): string {
  let name = id.trim().toLowerCase();
  const slash = name.lastIndexOf('/');
  if (slash >= 0) name = name.slice(slash + 1);
  const colon = name.indexOf(':');
  if (colon >= 0) name = name.slice(0, colon);
  return name.replace(/-cloud$/, '');
}

/**
 * A model's price from one price list. The id the vendor's /models lists
 * first, case-insensitively; then the same id without a "-cloud" suffix or
 * ":cloud" tag (how Ollama names its cloud models); then by name alone
 * (modelNameKey), but only when that name picks exactly one entry, so
 * "gpt-oss:20b" never takes the price of "gpt-oss:120b".
 */
export function listedPrice(list: VendorPriceList, vendorModelId: string): VendorListPrice | null {
  if (!vendorModelId) return null;
  const entries = Object.entries(list.models);
  const wanted = vendorModelId.trim().toLowerCase();
  const withoutCloud = wanted.replace(/(?::cloud|-cloud)$/, '');
  let hit = entries.find(([id]) => id.toLowerCase() === wanted) ?? entries.find(([id]) => id.toLowerCase() === withoutCloud);
  if (!hit) {
    const name = modelNameKey(wanted);
    const named = entries.filter(([id]) => modelNameKey(id) === name);
    if (named.length === 1) hit = named[0];
  }
  if (!hit) return null;
  return { ...hit[1], currency: list.currency, source: list.source, checked: list.checked };
}

/**
 * Ollama Cloud's published per-token prices (ollama.com/pricing), in US
 * dollars per million tokens. Ollama Cloud bills pay as you go per token,
 * and a plan's monthly usage credits are spent at the same rates, so a
 * call costs this either way. Not on a server someone runs (that is
 * free). The standard rate: off-peak rates (outside 12:00-18:00 UTC on
 * weekdays, and weekends) halve a few models' prices and are not
 * modelled, nor are cached-input prices.
 */
export const OLLAMA_CLOUD_PRICES: VendorPriceList = {
  currency: 'USD',
  source: 'https://ollama.com/pricing',
  checked: '2026-12-22',
  models: {
    beam: { inPerMTok: 0.125, outPerMTok: 0.4 },
    'deepseek-v4.1-flash': { inPerMTok: 0.3, outPerMTok: 1.2 },
    'deepseek-v4-pro': { inPerMTok: 1.32, outPerMTok: 3.96 },
    ergo: { inPerMTok: 1.1, outPerMTok: 3.3 },
    gemma4: { inPerMTok: 0.14, outPerMTok: 0.4 },
    'glm-5.4': { inPerMTok: 1.4, outPerMTok: 4.4 },
    'glm-5.3': { inPerMTok: 1.4, outPerMTok: 4.4 },
    'glm-5.3-flash': { inPerMTok: 0.15, outPerMTok: 0.5 },
    'glm-5.2': { inPerMTok: 1.4, outPerMTok: 4.4 },
    'gpt-oss:120b': { inPerMTok: 0.15, outPerMTok: 0.6 },
    'gpt-oss:20b': { inPerMTok: 0.07, outPerMTok: 0.3 },
    hy4: { inPerMTok: 0.834, outPerMTok: 2.501 },
    'inkling-2-small': { inPerMTok: 0.3, outPerMTok: 1.0 },
    'kimi-k3.1-pro': { inPerMTok: 2.0, outPerMTok: 10.0 },
    'kimi-k3': { inPerMTok: 3.0, outPerMTok: 15.0 },
    'kimi-k2.7-code': { inPerMTok: 0.95, outPerMTok: 4.0 },
    'kimi-k2.6': { inPerMTok: 0.95, outPerMTok: 4.0 },
    'mimo-v2.6-flash': { inPerMTok: 0.14, outPerMTok: 0.28 },
    'mimo-v2.6-pro': { inPerMTok: 0.435, outPerMTok: 0.87 },
    'minimax-m3.1-flash': { inPerMTok: 0.15, outPerMTok: 0.6 },
    'minimax-m3': { inPerMTok: 0.6, outPerMTok: 2.4 },
    'mistral-large-4': { inPerMTok: 0.7, outPerMTok: 2.1 },
    'muse-spark-open': { inPerMTok: 1.25, outPerMTok: 4.25 },
    'nemotron-3-super': { inPerMTok: 0.015, outPerMTok: 0.6 },
    'nemotron-3-ultra': { inPerMTok: 0.1, outPerMTok: 3.0 },
  },
};

/** What a model costs on Ollama Cloud, from its published list; null for a model the list does not name. */
export function ollamaCloudPrice(vendorModelId: string): VendorListPrice | null {
  return listedPrice(OLLAMA_CLOUD_PRICES, vendorModelId);
}
const STALE_PRICE_LISTS_WARNED = new Set<string>();
const priceListLogger = new Logger('VendorPriceList');

/** Log, once per vendor per process, that a price list in use is older than PRICE_LIST_STALE_DAYS. */
function warnIfPriceListStale(type: string, now: Date = new Date()): void {
  if (STALE_PRICE_LISTS_WARNED.has(type)) return;
  const checked = staleVendorPriceListChecked(type, now);
  if (!checked) return;
  STALE_PRICE_LISTS_WARNED.add(type);
  priceListLogger.warn(
    `The ${type} price list in provider-profile.ts was last checked ${checked}, more than ${PRICE_LIST_STALE_DAYS} days ago. ` +
      'Its prices are still used; check them against the vendor and update the date.',
  );
}

/** For specs: forget which stale lists were already logged. */
export function resetStalePriceListWarnings(): void {
  STALE_PRICE_LISTS_WARNED.clear();
}

/**
 * After this many days a vendor's own price list is still used, and said
 * to be old: the UI shows when it was checked, the backend logs it once.
 */
export const PRICE_LIST_STALE_DAYS = 60;

/** The date a vendor's price list was checked when that is longer ago than PRICE_LIST_STALE_DAYS, else null. */
export function staleVendorPriceListChecked(type: string, now: Date = new Date()): string | null {
  const prices = BY_KEY.get(type as LlmProviderType)?.prices;
  if (!prices) return null;
  const checked = Date.parse(prices.checked);
  if (!Number.isFinite(checked)) return prices.checked;
  return now.getTime() - checked > PRICE_LIST_STALE_DAYS * 86_400_000 ? prices.checked : null;
}
