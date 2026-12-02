/**
 * Money in more than one currency.
 *
 * A vendor bills in the currency it bills in: the price feeds publish USD,
 * Hetzner and Privatemode publish EUR, Infomaniak CHF. Nothing here
 * converts between them, because any rate we picked would be a number we
 * made up on the customer's invoice.
 *
 * A cost is a `Costs` map, whole units per ISO 4217 code ({ USD: 0.4,
 * EUR: 1.2 }), and USD is one entry in it like any other. A call has one
 * charge in one currency; everything that adds calls up (a step, a node,
 * a run, a sub-agent's result folded into its parent) adds the maps,
 * currency by currency, on the same path and in the same write as before.
 * The older dollar columns (`totalCost`, a step's `cost`) are kept as the
 * USD entry of the map, so existing reads keep working; `addSpend` is the
 * one place that moves both.
 */

/** A call's price in the currency it was charged in. */
export interface Charge {
  amount: number;
  currency: string;
}

/** Amounts per currency, whole units of each, keyed by ISO 4217 code. */
export type Costs = Record<string, number>;

export const BASE_CURRENCY = 'USD';

/** An ISO 4217 code, upper-cased; USD for anything missing or malformed. */
export function normaliseCurrency(code: unknown): string {
  if (typeof code !== 'string') return BASE_CURRENCY;
  const upper = code.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(upper) ? upper : BASE_CURRENCY;
}

/** Whether `code` is a well-formed ISO 4217 code (three capital letters). */
export function isCurrencyCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code);
}

export function isBaseCurrency(code: unknown): boolean {
  return normaliseCurrency(code) === BASE_CURRENCY;
}

/** The USD part of a charge: its amount when it is in USD, else 0. */
export function usdPart(charge: Charge | null | undefined): number {
  if (!charge || !Number.isFinite(charge.amount)) return 0;
  return isBaseCurrency(charge.currency) ? charge.amount : 0;
}

/** Round to a ten-billionth, so equal sums compare equal and a sub-cent call keeps its precision. */
export function roundMoney(n: number): number {
  return Math.round(n * 1e10) / 1e10;
}

/** A jsonb value as the driver may hand it back (object or text), as a clean map. */
export function parseCosts(value: unknown): Costs {
  let v = value;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Costs = {};
  for (const [currency, amount] of Object.entries(v as Record<string, unknown>)) {
    // Only currency codes: a stray key is never read as dollars.
    if (!/^[A-Za-z]{3}$/.test(currency)) continue;
    const n = Number(amount);
    if (!Number.isFinite(n) || n === 0) continue;
    const code = normaliseCurrency(currency);
    out[code] = roundMoney((out[code] ?? 0) + n);
  }
  return out;
}

/** One charge as a map: { EUR: 0.02 }. Empty for no charge or a zero one. */
export function chargeCosts(charge: Charge | null | undefined): Costs {
  if (!charge || !Number.isFinite(charge.amount) || charge.amount === 0) return {};
  return { [normaliseCurrency(charge.currency)]: roundMoney(charge.amount) };
}

/** Two maps added currency by currency, never across currencies. A new object. */
export function addCosts(a: Costs | null | undefined, b: Costs | null | undefined): Costs {
  const out: Costs = { ...parseCosts(a) };
  for (const [currency, amount] of Object.entries(parseCosts(b))) {
    const sum = roundMoney((out[currency] ?? 0) + amount);
    if (sum === 0) delete out[currency];
    else out[currency] = sum;
  }
  return out;
}

/** `a` minus `b`, currency by currency. */
export function subtractCosts(a: Costs | null | undefined, b: Costs | null | undefined): Costs {
  const negated: Costs = {};
  for (const [currency, amount] of Object.entries(parseCosts(b))) negated[currency] = -amount;
  return addCosts(a, negated);
}

/** Anything that spent: a step, a node result, a helper's answer. */
export interface Spent {
  /** The USD figure older code carries. Read only when `costs` is absent. */
  cost?: number | null;
  costs?: Costs | null;
}

/**
 * Something that spent, rather than a cost map: it has a `cost` or
 * `costs`, or any key that is not a currency code (a node result with no
 * cost at all is not a map of its executionTime).
 */
function isSpent(v: unknown): v is Spent {
  if (!v || typeof v !== 'object') return false;
  if ('cost' in (v as object) || 'costs' in (v as object)) return true;
  return Object.keys(v as object).some((k) => !/^[A-Za-z]{3}$/.test(k));
}

/**
 * What something spent, per currency: its `costs` map when it has one. A
 * thing that carries only the older dollar figure spent that in USD.
 */
export function spentCosts(spent: Spent | Costs | null | undefined): Costs {
  if (!spent) return {};
  if (isSpent(spent)) {
    if (spent.costs) return parseCosts(spent.costs);
    const dollars = Number(spent.cost) || 0;
    return dollars ? { [BASE_CURRENCY]: roundMoney(dollars) } : {};
  }
  return parseCosts(spent);
}

/** A row's spend per currency: its `costs` map, or for a row written before it had one, its USD column. */
export function costsOf(row: { totalCost?: number | string | null; costs?: Costs | string | null } | null | undefined): Costs {
  if (!row) return {};
  const map = parseCosts(row.costs);
  if (Object.keys(map).length > 0) return map;
  const dollars = Number(row.totalCost) || 0;
  return dollars ? { [BASE_CURRENCY]: roundMoney(dollars) } : {};
}

/** The USD entry of a map. */
export function usdOf(costs: Costs | null | undefined): number {
  return parseCosts(costs)[BASE_CURRENCY] ?? 0;
}

/**
 * Add what was spent to a run, an execution or any total that carries
 * `costs` and the older `totalCost`: the one place a total grows. The map
 * is added currency by currency, and `totalCost` is set to its USD entry,
 * so the two never disagree. Returns what it added.
 */
export function addSpend(target: { totalCost?: number | null; costs?: Costs | null }, spent: Spent | Costs | null | undefined): Costs {
  const delta = spentCosts(spent);
  const next = addCosts(costsOf(target), delta);
  target.costs = next;
  target.totalCost = usdOf(next);
  return delta;
}

/** Set a total to a map outright (a projection, a replay). */
export function setSpend(target: { totalCost?: number | null; costs?: Costs | null }, costs: Costs | null | undefined): void {
  const next = parseCosts(costs);
  target.costs = next;
  target.totalCost = usdOf(next);
}

/** The amount in `currency`, in cents, fractions kept to a hundredth of a cent. */
export function centsIn(costs: Costs | null | undefined, currency: string): number {
  return Math.round((parseCosts(costs)[normaliseCurrency(currency)] ?? 0) * 1_000_000) / 10_000;
}

/** A map in cents of each currency. */
export function costsInCents(costs: Costs | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const currency of Object.keys(parseCosts(costs))) out[currency] = centsIn(costs, currency);
  return out;
}

/** Every currency but USD, for figures that keep dollars in a field of their own. */
export function otherThanUsd(costs: Costs | null | undefined): Costs {
  const { [BASE_CURRENCY]: _usd, ...rest } = parseCosts(costs);
  return rest;
}
