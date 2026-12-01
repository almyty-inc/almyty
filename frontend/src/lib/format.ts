/**
 * The one way the app shows money spent and time taken.
 *
 * Cost: two decimals from one cent up ($2.47, $1,234.50), "<$0.01" for
 * anything under a cent, "--" for zero or no data. Full precision belongs in
 * a `title` tooltip (costTitle) and in exports, never in the visible text.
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

function formatterFor(currency: string): Intl.NumberFormat {
  let f = FORMATTERS.get(currency)
  if (!f) {
    try {
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 })
    } catch {
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
    }
    FORMATTERS.set(currency, f)
  }
  return f
}

/** An amount in its currency: "$2.47", "€2.47", "CHF 2.47", "<$0.01", "--". Negative amounts keep their sign. */
export function formatCost(amount: number | null | undefined, options: FormatOptions = {}): string {
  const empty = options.empty ?? '--'
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount === 0) return empty
  const f = formatterFor((options.currency || 'USD').toUpperCase())
  const sign = amount < 0 ? '-' : ''
  const abs = Math.abs(amount)
  if (abs < 0.005) return `${sign}<${f.format(0.01)}`
  return `${sign}${f.format(abs)}`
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
