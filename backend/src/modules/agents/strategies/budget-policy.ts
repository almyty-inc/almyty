/**
 * When to stop spending on a task.
 *
 * Cross-cutting rather than a layer: whichever layer is executing
 * consults it between stages. See docs/design/layers.md.
 *
 * The rule that shapes this file: **every decision records the projection
 * that caused it.** A run that stopped, degraded or continued has to be
 * explainable afterwards, and "it went over budget" is not an explanation
 * if nobody can see what the estimate was at the time.
 */
import { Costs, centsIn, normaliseCurrency, parseCosts } from '../../../common/money';

export interface BudgetPolicy {
  /**
   * Cents. Covers the whole run, nested sub-agent runs included: a
   * sub-agent node reports its run's total as its own cost, so the
   * caller's total already carries everything it set off.
   *
   * There is deliberately no per-task ceiling. A task spanning several
   * runs would need a task identity to accumulate against, and nothing
   * in the product has one — a field for it would be a gate that never
   * closes, which is worse than no field.
   */
  ceilingPerRun?: number;
  stopWhen?: {
    /** Stop as soon as the verifier passes, rather than using the rest of the budget. */
    verifierPasses?: boolean;
    /** Stop once confidence is at least this. */
    confidenceAbove?: number;
    /** Stop when another stage is projected to add less than this much value. */
    marginalGainBelow?: number;
  };
  onExceed?: 'stop' | 'degrade' | 'ask';
}

export interface StageProjection {
  /** Spent so far on this run, in cents of `currency`. */
  spentCents: number;
  /** What the next stage is projected to cost, in cents of `currency`. */
  nextStageCents: number;
  /** The currency the two figures and the policy's ceiling are in (the organization's). */
  currency?: string;
  /** Spend in any other currency, whole units of each; never added to the figures above. */
  otherCurrencies?: Costs;
  /** Whether the verifier has passed, when one has run. */
  verifierPassed?: boolean;
  confidence?: number;
  /** Projected improvement from running the next stage. */
  marginalGain?: number;
}

export type BudgetVerdict =
  | { action: 'continue'; projection: StageProjection }
  | { action: 'stop'; reason: string; projection: StageProjection }
  | { action: 'degrade'; reason: string; projection: StageProjection }
  | { action: 'ask'; reason: string; projection: StageProjection };

/**
 * Decide whether the next stage runs.
 *
 * Stop rules are checked before the ceiling, deliberately: a run that has
 * already got what it needs should stop because it is finished, not
 * because it ran out of money, and the recorded reason should say so.
 */
export function evaluateBudget(policy: BudgetPolicy | undefined, projection: StageProjection): BudgetVerdict {
  if (!policy) return { action: 'continue', projection };

  const stop = policy.stopWhen ?? {};
  if (stop.verifierPasses && projection.verifierPassed) {
    return { action: 'stop', reason: 'the verifier passed, so further stages would add nothing', projection };
  }
  if (stop.confidenceAbove !== undefined && (projection.confidence ?? 0) >= stop.confidenceAbove) {
    return {
      action: 'stop',
      reason: `confidence ${projection.confidence} reached the ${stop.confidenceAbove} threshold`,
      projection,
    };
  }
  if (stop.marginalGainBelow !== undefined && projection.marginalGain !== undefined && projection.marginalGain < stop.marginalGainBelow) {
    return {
      action: 'stop',
      reason: `the next stage is projected to add ${projection.marginalGain}, below the ${stop.marginalGainBelow} worth continuing for`,
      projection,
    };
  }

  const ceiling = policy.ceilingPerRun;
  if (ceiling !== undefined) {
    // The ceiling is in one currency; spend in any other cannot be held
    // to it, so it counts as over (fail closed, common/cost-caps.ts).
    const other = Object.entries(projection.otherCurrencies ?? {}).find(([, amount]) => amount > 0);
    if (other) {
      const reason = `this run spent ${other[1]} ${other[0]}, and the budget ceiling is in ${projection.currency ?? 'USD'} only`;
      return { action: policy.onExceed ?? 'stop', reason, projection };
    }
    const projected = projection.spentCents + projection.nextStageCents;
    if (projected > ceiling) {
      const reason =
        `the next stage would take this run to ${projected} cents, over the ${ceiling} ceiling ` +
        `(spent ${projection.spentCents}, next stage ${projection.nextStageCents})`;
      const onExceed = policy.onExceed ?? 'stop';
      return { action: onExceed, reason, projection };
    }
  }

  return { action: 'continue', projection };
}

/**
 * A run's projection from its spend per currency: cents of `currency`
 * (the organization's, which the policy's numbers are in), and what it
 * spent in any other currency set apart, never added in.
 */
export function budgetProjection(spent: Costs | null | undefined, lastStage: Costs | null | undefined, currency: string): StageProjection {
  const code = normaliseCurrency(currency);
  const otherCurrencies: Costs = {};
  for (const [c, amount] of Object.entries(parseCosts(spent))) if (c !== code) otherCurrencies[c] = amount;
  return {
    spentCents: Math.round(centsIn(spent, code)),
    nextStageCents: Math.round(centsIn(lastStage, code)),
    currency: code,
    ...(Object.keys(otherCurrencies).length ? { otherCurrencies } : {}),
  };
}