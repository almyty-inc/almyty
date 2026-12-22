/**
 * The one way the app shows money spent and time taken.
 *
 * Cost: two decimals from ten cents up ($2.47, $1,234.50, $0.12); under ten
 * cents, three decimals, so a run that cost $0.0157 reads "$0.016" in its
 * header, its steps and its cost by role alike, and two small steps never
 * read "<$0.01" and "$0.01" under a "$0.02" total. A trailing zero past the
 * cents is dropped ("$0.05", not "$0.050"). Under a tenth of a cent:
 * "<$0.001". "--" for zero or no data. Full precision belongs in a `title`
 * tooltip (costTitle) and in exports, never in the visible text.
 *
 * Duration: "0.4s" under a second, whole seconds under a minute ("55s"),
 * then "1m 18s" and "2h 5m". Never a decimal minute or hour.
 */

export interface FormatOptions {
  /** What zero or missing data reads as. Default "--". */
  empty?: string
  /** ISO 4217 code of the amount. Default USD. Amounts are never converted. */
  currency?: string
}

const FORMATTERS = new Map<string, Intl.NumberFormat>()

function formatterFor(currency: string, decimals = 2): Intl.NumberFormat {
  const key = `${currency}:${decimals}`
  let f = FORMATTERS.get(key)
  if (!f) {
    const digits = { minimumFractionDigits: 2, maximumFractionDigits: decimals }
    try {
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency, ...digits })
    } catch {
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', ...digits })
    }
    FORMATTERS.set(key, f)
  }
  return f
}

/** Below this an amount reads "<$0.001". */
const SMALLEST_SHOWN = 0.001
/** Below this an amount gets a third decimal. */
const SMALL_AMOUNT = 0.1

/** An amount in its currency: "$2.47", "€2.47", "CHF 2.47", "$0.016", "<$0.001", "--". Negative amounts keep their sign. */
export function formatCost(amount: number | null | undefined, options: FormatOptions = {}): string {
  const empty = options.empty ?? '--'
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount === 0) return empty
  const currency = (options.currency || 'USD').toUpperCase()
  const sign = amount < 0 ? '-' : ''
  const abs = Math.abs(amount)
  if (abs < SMALLEST_SHOWN) return `${sign}<${formatterFor(currency, 3).format(SMALLEST_SHOWN)}`
  return `${sign}${formatterFor(currency, abs < SMALL_AMOUNT ? 3 : 2).format(abs)}`
}

/** An amount in cents (fractions allowed), shown as formatCost shows whole units. */
export function formatCostCents(cents: number | null | undefined, options: FormatOptions = {}): string {
  return formatCost(cents === null || cents === undefined ? cents : cents / 100, options)
}

/** The exact amount for a tooltip ("$2.4665", "€0.0012"), or undefined when there is none. */
export function costTitle(amount: number | null | undefined, currency = 'USD'): string | undefined {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount === 0) return undefined
  const sign = amount < 0 ? '-' : ''
  const symbol = formatterFor(currency.toUpperCase()).format(0).replace(/[\d.,\s]/g, '')
  return `${sign}${symbol || `${currency} `}${parseFloat(Math.abs(amount).toFixed(8))}`
}

/** costTitle for an amount in cents. */
export function costTitleCents(cents: number | null | undefined, currency = 'USD'): string | undefined {
  return costTitle(cents === null || cents === undefined ? cents : cents / 100, currency)
}

/**
 * Spend in several currencies, each in its own: "$1.20 + €0.40". Never one
 * number: amounts in different currencies are not added (the server keeps
 * USD in one field and the rest per currency). `usd` and `other` are whole
 * units, or cents with `cents: true`. "--" (or `empty`) when nothing was spent.
 */
export function formatSpend(
  usd: number | null | undefined,
  other?: Record<string, number> | null,
  options: { empty?: string; cents?: boolean } = {},
): string {
  const scale = options.cents ? 100 : 1
  const parts: string[] = []
  if (usd && Number.isFinite(usd)) parts.push(formatCost(usd / scale))
  for (const [currency, amount] of Object.entries(other ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const n = Number(amount)
    if (n && Number.isFinite(n)) parts.push(formatCost(n / scale, { currency }))
  }
  return parts.length > 0 ? parts.join(' + ') : (options.empty ?? '--')
}

/**
 * What something spent, per currency: a step, a role, a run. `costs` is the
 * server's map of whole units per currency, USD one entry like any other;
 * a record from before it had one shows its USD figure. Each currency in
 * its own: "$0.40 + €1.20", never one number.
 */
export function formatCosts(costs: Record<string, number> | null | undefined, usd?: number | null, options: { empty?: string } = {}): string {
  const map = costs && Object.keys(costs).length > 0 ? costs : usd ? { USD: usd } : {}
  const { USD, ...rest } = map
  return formatSpend(USD, rest, options)
}

/** The exact amounts for a tooltip, per currency, or undefined when there is none. */
export function costsTitle(costs: Record<string, number> | null | undefined, usd?: number | null): string | undefined {
  const map = costs && Object.keys(costs).length > 0 ? costs : usd ? { USD: usd } : {}
  const parts = Object.entries(map)
    .sort(([a], [b]) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)))
    .map(([currency, amount]) => costTitle(Number(amount), currency))
    .filter(Boolean)
  return parts.length ? parts.join(' + ') : undefined
}

/** Two cost maps added currency by currency, never across currencies. */
export function addCosts(a: Record<string, number> | null | undefined, b: Record<string, number> | null | undefined): Record<string, number> {
  const out: Record<string, number> = { ...(a ?? {}) }
  for (const [currency, amount] of Object.entries(b ?? {})) {
    const n = Number(amount)
    if (!Number.isFinite(n) || n === 0) continue
    out[currency] = Math.round(((out[currency] ?? 0) + n) * 1e10) / 1e10
  }
  return out
}

/** A record's spend per currency: its `costs` map, or its USD figure when it has none. */
export function costsOf(x: { cost?: number | null; costs?: Record<string, number> | null } | null | undefined): Record<string, number> {
  if (!x) return {}
  if (x.costs && Object.keys(x.costs).length > 0) return x.costs
  return x.cost ? { USD: x.cost } : {}
}

/** A duration in milliseconds: "0.4s", "55s", "1m 18s", "2h 5m", "--". */
export function formatDuration(ms: number | null | undefined, options: FormatOptions = {}): string {
  const empty = options.empty ?? '--'
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return empty
  if (ms < 50) return '<0.1s'
  if (ms < 950) return `${(ms / 1000).toFixed(1)}s`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60)
    const s = seconds % 60
    return s ? `${m}m ${s}s` : `${m}m`
  }
  const minutes = Math.round(seconds / 60)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h}h ${m}m` : `${h}h`
}
