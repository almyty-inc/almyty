/**
 * Money spent and time taken, in the words people read: the same rules as
 * the dashboard (frontend/src/lib/format.ts), so an alert, an error and the
 * tech doc say what the page says.
 *
 * Cost: two decimals from one cent up ($2.47, $1,234.50), "<$0.01" under a
 * cent, "--" for zero or no data. Exports and JSON keep the raw number.
 *
 * Duration: "0.4s" under a second, whole seconds under a minute ("55s"),
 * then "1m 18s" and "2h 5m". Never a decimal minute or hour.
 */

export interface FormatOptions {
  /** What zero or missing data reads as. Default "--". */
  empty?: string;
  /** ISO 4217 code of the amount. Default USD. Amounts are never converted. */
  currency?: string;
}

const FORMATTERS = new Map<string, Intl.NumberFormat>();

function formatterFor(currency: string): Intl.NumberFormat {
  let f = FORMATTERS.get(currency);
  if (!f) {
    try {
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } catch {
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    FORMATTERS.set(currency, f);
  }
  return f;
}

/** An amount in its currency: "$2.47", "€2.47", "CHF 2.47", "<$0.01", "--". Negative amounts keep their sign. */
export function formatCost(amount: number | null | undefined, options: FormatOptions = {}): string {
  const empty = options.empty ?? '--';
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount === 0) return empty;
  const f = formatterFor((options.currency || 'USD').toUpperCase());
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  if (abs < 0.005) return `${sign}<${f.format(0.01)}`;
  return `${sign}${f.format(abs)}`;
}

/** An amount in cents (fractions allowed), shown as formatCost shows whole units. */
export function formatCostCents(cents: number | null | undefined, options: FormatOptions = {}): string {
  return formatCost(cents === null || cents === undefined ? cents : cents / 100, options);
}

/** A duration in milliseconds: "0.4s", "55s", "1m 18s", "2h 5m", "--". */
export function formatDuration(ms: number | null | undefined, options: FormatOptions = {}): string {
  const empty = options.empty ?? '--';
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return empty;
  if (ms < 50) return '<0.1s';
  if (ms < 950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}
