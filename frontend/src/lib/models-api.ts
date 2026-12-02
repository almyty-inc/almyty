import { apiGet, apiPost, apiPatch } from './api'
import type {
  ListModelsQuery,
  ModelCard,
  SyncModelsResult,
  UpdateModelBody,
} from '@/types/models'

/**
 * The model catalog client. Every helper unwraps the `{ success, data }`
 * envelope, so callers get cards, not responses.
 */
export const modelsApi = {
  list: (query?: ListModelsQuery) =>
    apiGet<ModelCard[]>('/models', query && Object.keys(query).length ? { params: query } : undefined),

  /** One provider when given; every configured provider when omitted. */
  sync: (providerId?: string) =>
    providerId
      ? apiPost<SyncModelsResult>('/models/sync', { providerId })
      : apiPost<SyncModelsResult>('/models/sync'),

  update: (id: string, body: UpdateModelBody) => apiPatch<ModelCard>(`/models/${id}`, body),

  /** The models an agent names that cannot be used now, and why (the banner on the agent). */
  agentIssues: (agentId: string) => apiGet<AgentModelIssue[]>(`/models/agents/${agentId}/issues`),
}

/** One model an agent names that is not usable now. */
export interface AgentModelIssue {
  model: string
  modelName: string
  providerId: string
  /** Null when you may not see the connection. */
  connectionName: string | null
  reason: string
  /** Where in the agent it is named: "model", "step Summarise", "role Checker". */
  where: string[]
  since: string | null
}

/** Formats a per-million-token price pair for a table cell. */
/**
 * A card's price per million tokens in the currency it is in: "$3.00 in /
 * $15.00 out", "€0.1 in / €0.4 out", "CHF 0.2 in / CHF 0.75 out". Never
 * converted: a price in EUR reads in EUR.
 */
export function formatModelPrice(pricing: { inPerMTok: number; outPerMTok: number; currency?: string } | null | undefined): string {
  if (!pricing) return 'Price unknown'
  if (pricing.inPerMTok === 0 && pricing.outPerMTok === 0) return 'Free'
  const sym = currencyPrefix(pricing.currency)
  return `${sym}${trimPrice(pricing.inPerMTok)} in / ${sym}${trimPrice(pricing.outPerMTok)} out`
}

/** "$", "€", "CHF " ... for a currency code; the code and a space when the locale has no symbol. */
function currencyPrefix(currency?: string): string {
  const code = (currency || 'USD').toUpperCase()
  try {
    const part = new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).formatToParts(1).find((p) => p.type === 'currency')?.value
    if (!part) return `${code} `
    return /^[A-Z]{2,}$/.test(part) ? `${part} ` : part
  } catch {
    return `${code} `
  }
}

function trimPrice(n: number): string {
  if (!Number.isFinite(n)) return '0'
  if (n >= 100) return n.toFixed(0)
  if (n >= 1) return n.toFixed(2)
  return String(Number(n.toFixed(4)))
}

export const PRICING_SOURCE_LABELS: Record<string, string> = {
  'feed:litellm': 'LiteLLM feed',
  'feed:openrouter': 'OpenRouter feed',
  native: 'Provider',
  vendor_list: "Provider's price list",
  adapter: 'Reported by your cloud',
  manual: 'Override',
  unpriced: 'Price unknown',
}
