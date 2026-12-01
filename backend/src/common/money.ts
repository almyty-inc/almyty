/**
 * Money in more than one currency.
 *
 * A vendor bills in the currency it bills in: the price feeds publish USD,
 * Hetzner and Privatemode publish EUR, Infomaniak CHF. Nothing here
 * converts between them, because any rate we picked would be a number we
 * made up on the customer's invoice.
 *
 * The rule the rest of the code keeps: every existing cost column
 * (`totalCost`, `cost`, `spentCents`, ...) is US dollars, exactly as before.
 * A cost in another currency is never added to one of those. It is
 * recorded next to it, in a `nonUsdCost` map keyed by ISO 4217 code, and
 * every total that is shown or compared is shown or compared per currency.
 */

/** A call's price in the currency it was charged in. */
export interface Charge {
  amount: number;
  currency: string;
}

/** Amounts in currencies other than USD, keyed by ISO 4217 code. */
export type CostByCurrency = Record<string, number>;

export const BASE_CURRENCY = 'USD';

/** An ISO 4217 code, upper-cased; USD for anything missing or malformed. */
export function normaliseCurrency(code: unknown): string {
  if (typeof code !== 'string') return BASE_CURRENCY;
  const upper = code.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(upper) ? upper : BASE_CURRENCY;
}

export function isBaseCurrency(code: unknown): boolean {
  return normaliseCurrency(code) === BASE_CURRENCY;
}

/** The USD part of a charge: its amount when it is in USD, else 0. */
export function usdPart(charge: Charge | null | undefined): number {
  if (!charge || !Number.isFinite(charge.amount)) return 0;
  return isBaseCurrency(charge.currency) ? charge.amount : 0;
}

/**
 * `map` with `amount` added under `currency`, as a new object. USD is not
 * kept here (it lives in the USD column), so a USD amount returns the map
 * unchanged.
 */
export function addNonUsd(map: CostByCurrency | null | undefined, charge: Charge | null | undefined): CostByCurrency {
  const next: CostByCurrency = { ...(map ?? {}) };
  if (!charge || !Number.isFinite(charge.amount) || charge.amount === 0) return next;
  const currency = normaliseCurrency(charge.currency);
  if (currency === BASE_CURRENCY) return next;
  next[currency] = roundMoney((next[currency] ?? 0) + charge.amount);
  return next;
}

/** Two maps added currency by currency, never across currencies. */
export function mergeCosts(a: CostByCurrency | null | undefined, b: CostByCurrency | null | undefined): CostByCurrency {
  let out: CostByCurrency = { ...(a ?? {}) };
  for (const [currency, amount] of Object.entries(b ?? {})) {
    out = addNonUsd(out, { currency, amount: Number(amount) || 0 });
  }
  return out;
}

/**
 * Every currency a record spent in: USD from its USD column, the rest from
 * its map. Zero amounts are left out, so an all-USD record is `{ USD: x }`.
 */
export function costsOf(usd: number | string | null | undefined, nonUsd: CostByCurrency | null | undefined): CostByCurrency {
  const out: CostByCurrency = {};
  const dollars = Number(usd) || 0;
  if (dollars) out[BASE_CURRENCY] = dollars;
  for (const [currency, amount] of Object.entries(nonUsd ?? {})) {
    const n = Number(amount) || 0;
    if (n && normaliseCurrency(currency) !== BASE_CURRENCY) out[normaliseCurrency(currency)] = n;
  }
  return out;
}

/** Round to a millionth, so equal sums compare equal. */
export function roundMoney(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
