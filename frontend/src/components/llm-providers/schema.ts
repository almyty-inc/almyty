/**
 * Provider form rules and request bodies: what connecting a provider needs
 * (checked before anything is sent) and the POST/PATCH bodies the connect
 * form and a provider's page send.
 */
import * as z from 'zod'

/** Types whose server URL is part of the form (sent as configuration.apiUrl). */
export function baseUrlSupported(type: string | undefined | null): type is 'ollama' | 'custom' {
  return type === 'ollama' || type === 'custom'
}

/**
 * Structural configuration a provider needs before it can be called at all:
 * a region, a project, a resource, an endpoint. These are NOT secrets - they
 * are what makes the base URL resolvable - and without them the backend
 * rejects the save. AWS Bedrock and Azure OpenAI were both selectable in the
 * create dialog with no field for theirs, so neither could ever be created.
 */
export const STRUCTURAL_FIELDS: Record<string, Array<{
  name: 'region' | 'resourceName' | 'deploymentName' | 'projectId' | 'location' | 'endpointId'
  label: string
  placeholder: string
  required: boolean
  hint?: string
}>> = {
  aws_bedrock: [
    { name: 'region', label: 'AWS region', placeholder: 'us-east-1', required: true,
      hint: 'Selects the bedrock-runtime host and which models are available there.' },
  ],
  azure_openai: [
    { name: 'resourceName', label: 'Resource name', placeholder: 'my-openai-resource', required: true },
    { name: 'deploymentName', label: 'Model name in Azure', placeholder: 'gpt-4o', required: true,
      hint: 'The name you gave the model when you set it up in Azure. Calls use it as the model.' },
  ],
  azure_ai_foundry: [
    { name: 'resourceName', label: 'Resource name', placeholder: 'my-foundry-resource', required: true },
    { name: 'deploymentName', label: 'Model name in Azure', placeholder: 'deepseek-v3', required: true,
      hint: 'The name you gave the model when you set it up in Azure. Calls use it as the model.' },
  ],
  vertex_ai: [
    { name: 'projectId', label: 'Google Cloud project ID', placeholder: 'my-project-123', required: true },
    { name: 'location', label: 'Location', placeholder: 'global', required: false,
      hint: 'global (default) or a region such as us-central1.' },
  ],
  runpod: [
    { name: 'endpointId', label: 'Endpoint', placeholder: 'gpt-oss-120b', required: true,
      hint: 'A public model slug (ready to use as is) or your own serverless endpoint id.' },
  ],
}

export function structuralFieldsFor(type: string | undefined | null) {
  return (type && STRUCTURAL_FIELDS[type]) || []
}


/**
 * A value connecting a provider asks for, as the provider's profile on the
 * server describes it (GET /llm-providers/provider-types `fields`): an
 * account's product id, a deployment's id and zone, a proxy address. The
 * form renders these as given, so a new provider needs no form code.
 */
export interface ProviderConfigField {
  /** Where the value goes in the configuration, dotted ('infomaniak.productId'), or 'apiUrl'. */
  path: string
  label: string
  placeholder?: string
  hint?: string
  required: boolean
  options?: Array<{ value: string; label: string }>
}

/** The fields' values as configuration: dotted paths nested, blanks left out. */
export function configFromFields(values: Record<string, string | undefined>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [path, raw] of Object.entries(values)) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value) continue
    const parts = path.split('.')
    let at = out
    parts.slice(0, -1).forEach((p) => {
      at[p] = at[p] && typeof at[p] === 'object' ? at[p] : {}
      at = at[p]
    })
    at[parts[parts.length - 1]] = value
  }
  return out
}

/** The required profile fields with nothing in them, as form errors keyed by path. */
export function missingProfileFields(fields: ProviderConfigField[], values: Record<string, string | undefined>): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const f of fields) {
    if (f.required && !values[f.path]?.trim()) errors[f.path] = `${f.label} is required`
  }
  return errors
}
/** Shown under every Base URL field: the server refuses private hosts unless told otherwise. */
export const BASE_URL_PRIVATE_HOST_HINT =
  'Private or LAN hosts (10.x, 192.168.x, .internal, localhost) need LLM_ALLOW_PRIVATE_URLS=true on the almyty server.'

function isHttpUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

// Zod schema for create provider form with API key validation.
// Ollama is keyless (local inference; an optional key covers auth
// proxies) — every other type requires a key of at least 8 chars. A
// custom (OpenAI-compatible) provider has no default host, so its base
// URL is required.
export const createProviderSchema = z.object({
  name: z.string().min(1, 'Provider name is required'),
  type: z.string().min(1, 'Provider type is required'),
  apiKey: z.string().optional(),
  // Server URL, sent as configuration.apiUrl: optional for Ollama
  // (default http://localhost:11434), required for custom.
  apiUrl: z.string().optional(),
  organizationId: z.string().optional(),
  // Optional admin-scoped key for the provider's usage/cost API (issue
  // #241) — only rendered for types in providerUsageApiSupport.
  usageApiKey: z.string().optional(),
  // Set when the user picked a saved key in Credentials instead of pasting
  // one; the backend resolves the secret from it.
  credentialId: z.string().optional(),
  // Structural configuration (see STRUCTURAL_FIELDS). Flat on the form,
  // nested into configuration.{bedrock,azure,vertex,runpod} on submit.
  region: z.string().optional(),
  resourceName: z.string().optional(),
  deploymentName: z.string().optional(),
  projectId: z.string().optional(),
  location: z.string().optional(),
  endpointId: z.string().optional(),
  // Vertex takes a service-account JSON key rather than an API key, and a
  // model must be named because that surface serves no model list.
  model: z.string().optional(),
}).superRefine((data, ctx) => {
  if (data.type === 'custom' && !isHttpUrl(data.apiUrl)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter the server URL, starting with http:// or https://', path: ['apiUrl'] })
  }
  // Every structural field the chosen type marks required. Without this the
  // form submits, the backend rejects it, and the user sees a bare 400.
  for (const field of structuralFieldsFor(data.type)) {
    if (field.required && !(data as Record<string, any>)[field.name]?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${field.label} is required`, path: [field.name] })
    }
  }
  if (data.type === 'vertex_ai' && !data.model?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Name the model to use: Vertex AI does not list its models',
      path: ['model'],
    })
  }
  if (data.type === 'ollama' || data.type === 'custom') {
    // Your own server and Ollama: the key is optional (only a server behind
    // an authenticating proxy asks for one); when given it still has to
    // look like a token.
    if (data.apiKey && data.apiKey.length < 8) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API key is too short', path: ['apiKey'] })
    }
    return
  }
  // A saved key stands in for a pasted one.
  if (data.credentialId) return
  if (!data.apiKey) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Paste your API key', path: ['apiKey'] })
  } else if (data.apiKey.length < 8) {
    // Just check it's not comically short — actual validation happens
    // when we test the connection.
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'API key is too short', path: ['apiKey'] })
  }
})

export type CreateProviderFormData = z.infer<typeof createProviderSchema>


/** The API's placeholder for a stored key; never sent back as a key. */
export const MASKED_PROVIDER_KEY = '***masked***'

function isMasked(value: unknown): boolean {
  return typeof value === 'string' && /^\*+masked\*+$/.test(value)
}

/** A typed, non-masked key; anything else means "nothing pasted". */
function pastedKey(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && !isMasked(value) ? value : undefined
}

/**
 * POST /llm-providers body from the create form. A connected account or a
 * vault credential goes up as `credentialId`; a pasted key rides inside
 * `configuration`; the masked marker never does.
 */
/**
 * `visibility`/`teamId` are not on CreateProviderFormData -- the dialog
 * holds them in their own state and spreads them onto the mutation
 * argument -- so they arrive here as extra keys on `data`. They were
 * then dropped, because this builds a hand-written literal rather than
 * spreading, and every provider was created org-wide however you set the
 * picker. Every other create surface in the app forwards them.
 */
type ProviderCreateInput = CreateProviderFormData & {
  visibility?: 'private' | 'team' | 'org'
  teamId?: string | null
  /** Values for the provider's profile fields, already nested (configFromFields). */
  profileConfig?: Record<string, any>
}

export function buildProviderCreateBody(data: ProviderCreateInput): Record<string, any> {
  const credentialId = data.credentialId || undefined
  const apiKey = credentialId ? undefined : pastedKey(data.apiKey)
  const usageApiKey = pastedKey(data.usageApiKey)
  const trimmed = (value?: string) => (value?.trim() ? value.trim() : undefined)
  // Structural config, nested the way the entity reads it.
  const bedrock = trimmed(data.region) ? { region: trimmed(data.region) } : undefined
  const azure = trimmed(data.resourceName) || trimmed(data.deploymentName)
    ? { resourceName: trimmed(data.resourceName), deploymentName: trimmed(data.deploymentName) }
    : undefined
  const vertex = trimmed(data.projectId) || trimmed(data.location)
    ? { projectId: trimmed(data.projectId), location: trimmed(data.location) }
    : undefined
  const runpod = trimmed(data.endpointId) ? { endpointId: trimmed(data.endpointId) } : undefined
  return {
    name: data.name,
    type: data.type,
    ...(data.visibility && { visibility: data.visibility }),
    ...(data.teamId !== undefined && { teamId: data.teamId }),
    ...(credentialId && { credentialId }),
    configuration: {
      // Ollama is keyless: only send the key when one was typed (the zod
      // schema enforces presence for all other types).
      ...(apiKey && { apiKey }),
      // Optional server URL (Ollama base URL field).
      ...(data.apiUrl && { apiUrl: data.apiUrl }),
      ...(data.organizationId && { organizationId: data.organizationId }),
      // Admin-scoped usage/cost API key, only when one was typed.
      ...(usageApiKey && { usageApiKey }),
      ...(trimmed(data.model) && { model: trimmed(data.model) }),
      ...(bedrock && { bedrock }),
      ...(azure && { azure }),
      ...(vertex && { vertex }),
      ...(runpod && { runpod }),
      // What the provider's profile asked for (configFromFields), nested.
      ...(data.profileConfig ?? {}),
    },
  }
}

export interface ProviderUpdateFormData {
  name?: string
  model?: string
  maxTokens?: number
  temperature?: number
  apiKey?: string
  usageApiKey?: string
  /** Server URL (ollama, custom); blank keeps the stored one. Sent as configuration.apiUrl. */
  apiUrl?: string
  /** undefined keeps the current connection, an id points at one, null clears it. */
  credentialId?: string | null
  usageCredentialId?: string | null
  /** Sent only when the picker changed: 'private' (just me), a team, or org-wide. */
  visibility?: 'private' | 'team' | 'org'
  teamId?: string | null
}

/**
 * PATCH /llm-providers/:id body from the edit form. `credentialId` /
 * `usageCredentialId` travel only when the form set them (a picked
 * connection or an explicit null); a blank or masked key is left out, so
 * the stored key survives an unrelated edit.
 */
export function buildProviderUpdateBody(data: ProviderUpdateFormData): Record<string, any> {
  const apiKey = data.credentialId ? undefined : pastedKey(data.apiKey)
  const usageApiKey = data.usageCredentialId ? undefined : pastedKey(data.usageApiKey)
  const apiUrl = typeof data.apiUrl === 'string' && data.apiUrl.trim() ? data.apiUrl.trim() : undefined
  return {
    name: data.name,
    ...(data.credentialId !== undefined && { credentialId: data.credentialId }),
    ...(data.usageCredentialId !== undefined && { usageCredentialId: data.usageCredentialId }),
    ...(data.visibility && { visibility: data.visibility }),
    ...(data.visibility && data.teamId !== undefined && { teamId: data.teamId }),
    configuration: {
      model: data.model,
      maxTokens: data.maxTokens,
      temperature: data.temperature,
      ...(apiUrl && { apiUrl }),
      ...(apiKey && { apiKey }),
      ...(usageApiKey && { usageApiKey }),
    },
  }
}
export type LlmProviderType =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'mistral'
  | 'xai'
  | 'deepseek'
  | 'groq'
  | 'together'
  | 'openrouter'
  | 'straitly'
  | 'azure_openai'
  | 'aws_bedrock'
  | 'cohere'
  | 'huggingface'
  | 'ollama'
  | 'fireworks'
  | 'cerebras'
  | 'deepinfra'
  | 'novita'
  | 'perplexity'
  | 'zai'
  | 'baseten'
  | 'nebius'
  | 'sambanova'
  | 'moonshot'
  | 'qwen'
  | 'minimax'
  | 'upstage'
  | 'writer'
  | 'qianfan'
  | 'hunyuan'
  | 'volcengine'
  | 'spark'
  | 'vertex_ai'
  | 'azure_ai_foundry'
  | 'digitalocean'
  | 'runpod'
  | 'modal'
  | 'hetzner'
  | 'infomaniak'
  | 'exoscale'
  | 'privatemode'
  | 'custom'

export type LlmProviderStatus = 'active' | 'inactive' | 'error' | 'configuring'

/** What the API shows about the connection backing a provider. Never the config. */
export interface LlmProviderCredentialRef {
  id: string
  name: string | null
  connectorKey: string | null
  healthStatus: string | null
}

export interface LlmProvider {
  id: string
  name: string
  description?: string
  type: LlmProviderType
  status: LlmProviderStatus
  organizationId: string
  /** The connection behind the inference key, when it is one. */
  credentialRef?: LlmProviderCredentialRef | null
  /** The connection behind the usage/admin key, when it is one. */
  usageCredentialRef?: LlmProviderCredentialRef | null
  /**
   * Which models this connection may be used for (lib/model-access.ts). On:
   * every model except `hiddenModels`, new ones too. Off: only `allowedModels`.
   */
  allowNewModels?: boolean
  hiddenModels?: string[] | null
  allowedModels?: string[] | null
  /** Private to its owner, a team's, or everyone's in the organization. */
  visibility?: 'org' | 'team' | 'private'
  teamId?: string | null
  ownerUserId?: string | null
  /** The key check passed and the connection is on: every model it lists is usable. */
  keyChecked?: boolean
  configuration: {
    apiKey?: string
    usageApiKey?: string
    baseUrl?: string
    /** Server URL for ollama / custom (what the backend reads). */
    apiUrl?: string
    region?: string
    model?: string
    maxTokens?: number
    temperature?: number
    customHeaders?: Record<string, string>
  }
  capabilities?: {
    supportedModels: string[]
    maxTokens: number
    supportsFunctionCalling: boolean
    supportsStreaming: boolean
    supportsBatching: boolean
    supportsVision: boolean
    supportsAudio: boolean
    supportsToolUse: boolean
    supportedToolFormats: string[]
  }
  metadata?: any
  totalRequests: number
  successfulRequests: number
  totalTokensUsed: number
  totalCost: number
  lastRequestAt?: string
  lastHealthCheckAt?: string
  isHealthy: boolean
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface Model {
  id: string
  name: string
  description: string
  maxTokens: number
  pricing: {
    input: number  // per 1K tokens
    output: number // per 1K tokens
  }
  capabilities: string[]
  status: 'available' | 'deprecated' | 'beta'
}
