import type { OrganizationAgentDefaults } from '@/types'

/**
 * Spending limits per currency, as the backend holds them
 * (backend/src/common/cost-caps.ts). Nothing is converted: a model priced
 * in EUR is used only by an agent that has a limit in EUR, either its own
 * or the organization's default (agentDefaults.maxCostPerRunByCurrency).
 * The organization's own currency always has a default limit.
 */

/** An ISO 4217 code: three capital letters. */
export function isCurrencyCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code)
}

/** The organization's currency: its setting, USD when unset. */
export function organizationCurrency(org: { settings?: { currency?: string } | null } | null | undefined): string {
  const code = String(org?.settings?.currency ?? '').toUpperCase()
  return isCurrencyCode(code) ? code : 'USD'
}

/** The currencies a list of models is priced in, sorted; a model with no known price adds none. */
export function currenciesOf(models: Array<{ pricing?: { currency?: string } | null }> | null | undefined): string[] {
  const out = new Set<string>()
  for (const m of models ?? []) {
    if (!m?.pricing) continue
    const code = String(m.pricing.currency ?? 'USD').toUpperCase()
    out.add(isCurrencyCode(code) ? code : 'USD')
  }
  return [...out].sort()
}

/** Whether the organization's defaults cover `currency` with a per-run limit. */
export function orgDefaultCovers(
  currency: string,
  org: { settings?: { currency?: string } | null; agentDefaults?: OrganizationAgentDefaults | null } | null | undefined,
): boolean {
  if (currency === organizationCurrency(org)) return true
  const limit = org?.agentDefaults?.maxCostPerRunByCurrency?.[currency]
  return typeof limit === 'number' && limit > 0
}

/** An amount as typed ("1.00", "2,5"), or null for empty or unusable input. */
export function parseAmount(text: string): number | null {
  const trimmed = text.trim().replace(',', '.')
  if (!trimmed) return null
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : null
}
