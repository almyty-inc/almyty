import { BadRequestException } from '@nestjs/common';

import { Costs, centsIn, isCurrencyCode, normaliseCurrency, parseCosts } from './money';
import { getRequestContext, updateRequestContext } from './request-context';

/**
 * Spending limits in more than one currency (common/money.ts).
 *
 * A limit names its currency: a `CostCap` is cents per currency
 * ({ USD: 100, EUR: 80 }). Spend is held against the limit in its own
 * currency only; nothing is converted, and one currency's number is never
 * applied to another's.
 *
 * Fail closed: a run or a channel with a limit uses only models priced in
 * a currency it has a limit for. A model priced in another currency is
 * refused before it is called (`assertCostGates`), with a sentence saying
 * which limit to add. A model with no known price is let through, as it
 * always was: it adds nothing to any total, so no limit could hold it.
 *
 * Every place spend is capped or compared goes through here; a guard test
 * (src/test/__tests__/cost-sums-and-caps.guard.spec.ts) fails when a new
 * dollar-only comparison appears anywhere else.
 */

/** A limit per currency, in cents of each. */
export type CostCap = Record<string, number>;

/** One currency's limit as a map, or none for an empty or non-positive limit. */
export function capOf(cents: number | null | undefined, currency: string): CostCap {
  const n = Number(cents);
  if (!Number.isFinite(n) || n < 0) return {};
  return { [normaliseCurrency(currency)]: n };
}

/** A cap as given (an API body, a json column), with the bad entries dropped. */
export function parseCap(value: unknown): CostCap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: CostCap = {};
  for (const [currency, cents] of Object.entries(value as Record<string, unknown>)) {
    const code = currency.trim().toUpperCase();
    const n = Number(cents);
    if (!isCurrencyCode(code) || !Number.isFinite(n) || n < 0) continue;
    out[code] = n;
  }
  return out;
}

/** The tightest of several caps: every currency any of them names, at the lowest limit named for it. */
export function tightestCap(...caps: Array<CostCap | null | undefined>): CostCap {
  const out: CostCap = {};
  for (const cap of caps) {
    for (const [currency, cents] of Object.entries(parseCap(cap))) {
      out[currency] = currency in out ? Math.min(out[currency], cents) : cents;
    }
  }
  return out;
}

/** The currencies a cap has a limit in. */
export function capCurrencies(cap: CostCap | null | undefined): string[] {
  return Object.keys(parseCap(cap)).sort();
}

export interface CapTrip {
  currency: string;
  spentCents: number;
  /** The limit in that currency; 0 for spend in a currency the cap has no limit for. */
  limitCents: number;
  /** True when the currency has no limit at all (spend the gate should have stopped). */
  noLimit: boolean;
}

/**
 * Whether `spent` is over `cap`, and in which currency. Each currency is
 * held to its own limit. `inclusive` trips at the limit (>=) rather than
 * above it (>). Spend in a currency the cap names no limit for trips it:
 * fail closed, since nothing could hold that spend.
 */
export function capTrip(spent: Costs | null | undefined, cap: CostCap | null | undefined, opts: { inclusive?: boolean } = {}): CapTrip | null {
  const limits = parseCap(cap);
  const map = parseCosts(spent);
  for (const currency of Object.keys(limits).sort()) {
    const spentCents = centsIn(map, currency);
    const limitCents = limits[currency];
    if (opts.inclusive ? spentCents >= limitCents : spentCents > limitCents) {
      return { currency, spentCents, limitCents, noLimit: false };
    }
  }
  if (Object.keys(limits).length === 0) return null;
  for (const currency of Object.keys(map).sort()) {
    if (!(currency in limits) && map[currency] > 0) {
      return { currency, spentCents: centsIn(map, currency), limitCents: 0, noLimit: true };
    }
  }
  return null;
}

/** What is left of a cap after `spent`, per currency, never below zero. */
export function remainingCap(cap: CostCap | null | undefined, spent: Costs | null | undefined): CostCap {
  const out: CostCap = {};
  for (const [currency, cents] of Object.entries(parseCap(cap))) {
    out[currency] = Math.max(0, cents - centsIn(spent, currency));
  }
  return out;
}

/** A cap trip as a person reads it: "EUR 1.20 of the EUR 1.00 limit". */
export function describeCapTrip(trip: CapTrip): string {
  const amount = (cents: number) => `${trip.currency} ${(cents / 100).toFixed(2)}`;
  if (trip.noLimit) return `${amount(trip.spentCents)} spent with no ${trip.currency} limit`;
  return `${amount(trip.spentCents)} of the ${amount(trip.limitCents)} limit`;
}

/**
 * A gate on which currencies may be spent in a scope: a run's limits, a
 * channel's visitor limits. Gates nest: a sub-agent inside a run is held
 * by the run's gate and its own.
 */
export interface CostGate {
  currencies: string[];
  /** Whose limit it is, for the sentence that says which limit to add. */
  owner: 'agent' | 'channel';
}

/** Thrown before a model priced in a currency no limit covers is called. */
export class CostCapCurrencyError extends BadRequestException {
  readonly code = 'COST_CAP_CURRENCY';
  constructor(
    message: string,
    readonly currency: string,
    readonly owner: CostGate['owner'],
  ) {
    super({ message, code: 'COST_CAP_CURRENCY', currency });
  }
}

/** The sentence a refused model gets: what it is priced in, what the limit is in, which limit to add. */
export function costGateRefusal(gate: CostGate, model: string, currency: string): string {
  const has = gate.currencies.length ? gate.currencies.join(' and ') : 'no currency';
  if (gate.owner === 'channel') {
    return (
      `${model} is priced in ${currency}, and this channel's visitor spending limit is in ${has} only. ` +
      `Add a ${currency} limit to the channel's visitor spending limits to use it here.`
    );
  }
  return (
    `${model} is priced in ${currency}, and this agent's spending limit is in ${has} only. ` +
    `Add a ${currency} spending limit to the agent's run limits to use it.`
  );
}

/** The first gate that refuses `currency`, or null. An unpriced model (no currency) passes. */
export function refusingGate(gates: CostGate[] | null | undefined, currency: string | null | undefined): CostGate | null {
  if (!currency) return null;
  const code = normaliseCurrency(currency);
  for (const gate of gates ?? []) {
    if (!gate.currencies.includes(code)) return gate;
  }
  return null;
}

/** Throw CostCapCurrencyError when a gate in the current scope refuses a model priced in `currency`. */
export function assertCostGates(model: string, currency: string | null | undefined, gates: CostGate[] | null | undefined = getRequestContext()?.costGates): void {
  const gate = refusingGate(gates, currency);
  if (gate) throw new CostCapCurrencyError(costGateRefusal(gate, model, normaliseCurrency(currency)), normaliseCurrency(currency), gate.owner);
}

/**
 * Add a gate to the current scope. The caller opens the scope
 * (runWithRequestContext) so the gate ends with it; gates already in the
 * scope (an enclosing run's) stay.
 */
export function addCostGate(gate: CostGate): void {
  const current = getRequestContext()?.costGates ?? [];
  updateRequestContext({ costGates: [...current, { currencies: [...gate.currencies].sort(), owner: gate.owner }] });
}

/** Currencies allowed by every gate: null when there is no gate. */
export function gateCurrencies(gates: CostGate[] | null | undefined): string[] | null {
  if (!gates || gates.length === 0) return null;
  let allowed: string[] | null = null;
  for (const gate of gates) allowed = allowed === null ? [...gate.currencies] : allowed.filter((c) => gate.currencies.includes(c));
  return allowed ?? [];
}

/**
 * Whether a spend budget is reached. `spentCents` is the period's spend in
 * the budget's own currency (SpendService.periodToDateCents with the
 * budget's currency); a budget counts only spend in its own currency, so
 * spend in any other currency neither fills it nor trips it.
 */
export function budgetReached(spentCents: number, budget: { limitCents: number; currency?: string | null }): boolean {
  return capTrip({ [normaliseCurrency(budget.currency)]: (Number(spentCents) || 0) / 100 }, capOf(budget.limitCents, budget.currency ?? 'USD'), { inclusive: true }) !== null;
}
