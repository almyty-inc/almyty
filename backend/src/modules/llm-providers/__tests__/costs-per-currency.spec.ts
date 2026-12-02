import { addCosts, addSpend, chargeCosts, costsOf, spentCosts, subtractCosts, usdPart } from '../../../common/money';
import { CostCapCurrencyError, assertCostGates, capTrip, costGateRefusal, gateCurrencies, remainingCap, tightestCap } from '../../../common/cost-caps';
import { Model } from '../../../entities/model.entity';
import { budgetExceededMessage, workflowCostCap } from '../../agents/agent-execution.engine';
import { DEFAULT_RUN_LIMITS, checkRunLimits, resolveRunLimits } from '../../agents/run-limits';
import { chargeRole, childBudget } from '../../agents/autonomous-strategy.runner';
import { budgetProjection, evaluateBudget } from '../../agents/strategies/budget-policy';
import { usdOnlyCents } from '../../agents/strategies/run-trace';
import { commitEvents, baselineOf, foldRunEvents } from '../../agents/run-events';
import { PriceFeedService } from '../../model-catalog/pricing/price-feed.service';
import { selectCandidates } from '../../model-catalog/routing/model-router';
import { normalizeLimits, spendCapsFrom } from '../../agent-channels/channel-rules';
import { capCurrenciesOf } from '../../gateways/channel-policy.service';

/**
 * Costs in the currency the provider charges (common/money.ts): a cost is a
 * map per currency, USD one entry like any other, added up currency by
 * currency on the same path totalCost takes, and never across currencies.
 */
describe('money in more than one currency', () => {
  it('adds per currency, never across currencies', () => {
    expect(chargeCosts({ amount: 1.5, currency: 'eur' })).toEqual({ EUR: 1.5 });
    expect(addCosts({ EUR: 1, CHF: 2 }, { EUR: 0.5, USD: 1 })).toEqual({ EUR: 1.5, CHF: 2, USD: 1 });
    expect(subtractCosts({ EUR: 1.5, USD: 1 }, { EUR: 0.5, USD: 1 })).toEqual({ EUR: 1 });
    expect(usdPart({ amount: 3.15, currency: 'EUR' })).toBe(0);
    expect(usdPart({ amount: 3.15, currency: 'USD' })).toBe(3.15);
  });

  it('reads a row written before it had a map as its USD column', () => {
    expect(costsOf({ totalCost: 3, costs: {} })).toEqual({ USD: 3 });
    expect(costsOf({ totalCost: 0, costs: { EUR: 1.5 } })).toEqual({ EUR: 1.5 });
    expect(spentCosts({ cost: 0.2 })).toEqual({ USD: 0.2 });
    expect(spentCosts({ cost: 0, costs: { EUR: 0.2 } })).toEqual({ EUR: 0.2 });
    // A result with no cost at all is not a map of its other numbers.
    expect(spentCosts({ output: 'x', executionTime: 7 } as any)).toEqual({});
    expect(addCosts({ USD: 0.0000262 }, {})).toEqual({ USD: 0.0000262 });
  });

  it('keeps totalCost the USD entry of the map it grows', () => {
    const run: { totalCost?: number; costs?: Record<string, number> } = { totalCost: 0.5, costs: {} };
    addSpend(run, { costs: { EUR: 0.25 } });
    addSpend(run, { cost: 0.1 });
    expect(run.costs).toEqual({ USD: 0.6, EUR: 0.25 });
    expect(run.totalCost).toBe(0.6);
  });
});

describe('caps name their currency and hold each on its own', () => {
  it('trips in the currency that went over, and on spend in a currency with no limit', () => {
    expect(capTrip({ USD: 0.3, EUR: 0.3 }, { USD: 50, EUR: 50 })).toBeNull();
    expect(capTrip({ EUR: 0.6 }, { USD: 50, EUR: 50 })).toMatchObject({ currency: 'EUR', spentCents: 60, limitCents: 50 });
    expect(capTrip({ EUR: 0.01 }, { USD: 50 })).toMatchObject({ currency: 'EUR', noLimit: true });
    expect(capTrip({ EUR: 5 }, {})).toBeNull();
  });

  it('a 50-cent USD cap is not a 50-cent EUR cap: an autonomous run with a USD-only cap stops on EUR spend', () => {
    const limits = { ...DEFAULT_RUN_LIMITS, maxCostCents: 50, currency: 'USD', costCap: { USD: 50 } };
    const run = { currentStep: 1, totalTokens: 0, createdAt: new Date() } as any;
    expect(checkRunLimits({ ...run, totalCost: 0.1, costs: { USD: 0.1 } }, limits)).toBeNull();
    expect(checkRunLimits({ ...run, totalCost: 0, costs: { EUR: 0.01 } }, limits)?.code).toBe('BUDGET_EXCEEDED');
    const both = { ...limits, costCap: { USD: 50, EUR: 40 } };
    expect(checkRunLimits({ ...run, totalCost: 0.3, costs: { USD: 0.3, EUR: 0.3 } }, both)).toBeNull();
    expect(checkRunLimits({ ...run, totalCost: 0, costs: { EUR: 0.4 } }, both)?.code).toBe('BUDGET_EXCEEDED');
  });

  it('resolves the cap in the organization currency, with limits in other currencies added where a scope names them', () => {
    const org = { settings: { currency: 'EUR' }, agentDefaults: { maxCostPerRun: 2 } } as any;
    const agent = { agentConfig: { runLimits: { maxCostCentsByCurrency: { USD: 30 } } } } as any;
    const limits = resolveRunLimits({ organization: org, agent, env: {} });
    expect(limits.currency).toBe('EUR');
    expect(limits.costCap).toEqual({ EUR: 200, USD: 30 });
    // A child run carries only its parent's currencies.
    const child = resolveRunLimits({ organization: org, agent, run: { limits: { costCurrencies: ['EUR'] } } as any, env: {} });
    expect(child.costCap).toEqual({ EUR: 200 });
  });

  it('clamps each currency to its own operator ceiling', () => {
    const agent = { agentConfig: { runLimits: { maxCostCents: 400, maxCostCentsByCurrency: { EUR: 900 } } } } as any;
    const limits = resolveRunLimits({ agent, env: { RUN_LIMIT_MAX_COST_CENTS: '300', RUN_LIMIT_MAX_COST_CENTS_EUR: '700' } });
    expect(limits.costCap).toEqual({ USD: 300, EUR: 700 });
  });

  it('a workflow budgetLimit tightens the organization-currency entry only', () => {
    const cap = workflowCostCap({ ...DEFAULT_RUN_LIMITS, currency: 'USD', costCap: { USD: 100, EUR: 80 } }, 0.5);
    expect(cap).toEqual({ USD: 50, EUR: 80 });
    expect(budgetExceededMessage({ currency: 'EUR', spentCents: 90, limitCents: 80, noLimit: false })).toBe('Budget limit (€0.80) exceeded: €0.90');
  });

  it('gives a child what is left in each currency, and only the parent currencies', () => {
    const limits = { ...DEFAULT_RUN_LIMITS, currency: 'USD', costCap: { USD: 100, EUR: 50 } };
    expect(childBudget({ totalCost: 0.4, costs: { USD: 0.4, EUR: 0.1 } } as any, limits, 2)).toEqual({
      maxCostCents: 30,
      maxCostCentsByCurrency: { EUR: 20 },
      costCurrencies: ['EUR', 'USD'],
    });
    expect(remainingCap({ USD: 10 }, { USD: 0.5 })).toEqual({ USD: 0 });
    expect(tightestCap({ USD: 50 }, { USD: 30, EUR: 10 })).toEqual({ USD: 30, EUR: 10 });
  });

  it('a budget policy counts only its own currency, and stops on spend in another', () => {
    const policy = { ceilingPerRun: 100 };
    expect(evaluateBudget(policy, budgetProjection({ USD: 0.5 }, { USD: 0.2 }, 'USD')).action).toBe('continue');
    const other = evaluateBudget(policy, budgetProjection({ EUR: 0.01 }, {}, 'USD'));
    expect(other.action).toBe('stop');
    expect((other as any).reason).toContain('EUR');
  });
});

describe('fail closed: a model priced in a currency no limit covers is refused, with the limit to add', () => {
  it('refuses EUR under a USD-only agent limit and names the EUR limit to add', () => {
    const gates = [{ currencies: ['USD'], owner: 'agent' as const }];
    expect(() => assertCostGates('GLM-5.3', 'EUR', gates)).toThrow(CostCapCurrencyError);
    expect(() => assertCostGates('GLM-5.3', 'EUR', gates)).toThrow(/Add a EUR spending limit to the agent's run limits/);
    expect(() => assertCostGates('gpt-4o', 'USD', gates)).not.toThrow();
    // Unpriced passes, as it does every cap today.
    expect(() => assertCostGates('local', null, gates)).not.toThrow();
    // Adding a EUR limit allows it.
    expect(() => assertCostGates('GLM-5.3', 'EUR', [{ currencies: ['EUR', 'USD'], owner: 'agent' }])).not.toThrow();
  });

  it('a channel gate says it is the channel that needs the limit, and nested gates intersect', () => {
    expect(costGateRefusal({ currencies: ['USD'], owner: 'channel' }, 'GLM', 'EUR')).toMatch(/channel's visitor spending limits/);
    expect(gateCurrencies([{ currencies: ['USD', 'EUR'], owner: 'agent' }, { currencies: ['EUR'], owner: 'channel' }])).toEqual(['EUR']);
    expect(gateCurrencies(undefined)).toBeNull();
  });
});

describe('a channel names its caps by currency', () => {
  it('keeps ceilings in other currencies, refuses a code that is not one, and lists the currencies it allows', () => {
    const limits = normalizeLimits({ dailySpendCapCents: 500, spendCapsByCurrency: { EUR: { dailySpendCapCents: 80 } } })!;
    expect(limits.spendCapsByCurrency).toEqual({ EUR: { dailySpendCapCents: 80, monthlySpendCapCents: null } });
    expect(() => normalizeLimits({ spendCapsByCurrency: { euro: { dailySpendCapCents: 1 } } })).toThrow(/not a currency code/);
    const caps = spendCapsFrom({ limits, authMode: 'public_link' as any });
    expect(capCurrenciesOf(caps, 'USD')).toEqual(['EUR', 'USD']);
    // A gated channel with no ceilings at all holds nothing and gates nothing.
    expect(capCurrenciesOf(spendCapsFrom({ limits: {}, authMode: 'sso' as any }), 'USD')).toBeNull();
  });
});

describe('a role line keeps its spend per currency', () => {
  it('adds a EUR call to the role in EUR', () => {
    const run = { metadata: {} } as any;
    chargeRole(run, { key: 'main', name: 'Main', purpose: '', kind: 'model' } as any, { costs: { EUR: 0.2 } }, 10);
    chargeRole(run, { key: 'main', name: 'Main', purpose: '', kind: 'model' } as any, 0.1, 5);
    expect(run.metadata.roleCosts.main).toMatchObject({ cost: 0.1, costs: { EUR: 0.2, USD: 0.1 }, tokens: 15, calls: 2 });
  });
});

describe('the durable run log carries costs, so a replay rebuilds them', () => {
  it('folds step_committed costs back into the projection', () => {
    const base = baselineOf({ status: 'running', currentStep: 0, output: null, error: null, workingMemory: null, metadata: null, steps: [] } as any);
    const events = commitEvents(base, { status: 'running', currentStep: 1, totalCost: 0.1, costs: { USD: 0.1, EUR: 0.4 }, totalTokens: 3, toolCallCount: 0, executionTime: 5, output: null, error: null, workingMemory: null, metadata: null, steps: [] } as any, []);
    const projected = foldRunEvents(null, events.map((e, i) => ({ ...e, seq: i + 1 })));
    expect(projected?.costs).toEqual({ USD: 0.1, EUR: 0.4 });
    expect(projected?.totalCost).toBe(0.1);
  });
});

describe('a step priced in another currency reads as opaque in the run trace', () => {
  it('gives cents for USD only, undefined (not $0) for EUR', () => {
    expect(usdOnlyCents({ cost: 0.02 })).toBe(2);
    expect(usdOnlyCents({ cost: 0, costs: { EUR: 0.02 } })).toBeUndefined();
    expect(usdOnlyCents({ cost: 0, costs: {} })).toBe(0);
  });
});
describe('routing compares prices within one currency only', () => {
  const card = (id: string, inPerMTok: number, currency: string): Model =>
    Object.assign(new Model(), {
      id,
      vendorModelId: id,
      providerId: 'p',
      status: 'active',
      validationStatus: 'passed',
      privacyTier: 'public',
      capabilities: {},
      pricing: { inPerMTok, outPerMTok: inPerMTok, currency },
      pricingOverride: null,
      measuredLatencyMs: null,
    });

  it('ranks USD prices first by default, then each other currency by its own prices, and names the currency', () => {
    const { candidates } = selectCandidates([card('eur-cheap', 0.1, 'EUR'), card('usd', 1, 'USD'), card('eur-dear', 2, 'EUR')], { objective: 'cheapest' });
    expect(candidates.map((c) => c.modelId)).toEqual(['usd', 'eur-cheap', 'eur-dear']);
    expect(candidates[0].rationale).toContain('1.00 USD/M blended');
    expect(candidates[1].rationale).toContain('EUR/M blended, ranked after USD prices, not compared with them');
  });

  it('with the organization currency EUR, prefers the EUR model and says it is priced in EUR', () => {
    const { candidates } = selectCandidates([card('usd-cheap', 0.01, 'USD'), card('eur', 1, 'EUR')], { objective: 'cheapest', currency: 'EUR' });
    expect(candidates.map((c) => c.modelId)).toEqual(['eur', 'usd-cheap']);
    expect(candidates[0].rationale).toContain('1.00 EUR/M blended');
    expect(candidates[1].rationale).toContain('ranked after EUR prices');
  });

  it('leaves out a model priced in a currency the run has no limit for, saying why', () => {
    const { candidates, rejected } = selectCandidates([card('eur', 0.1, 'EUR'), card('usd', 1, 'USD')], { objective: 'cheapest', allowedCurrencies: ['USD'] });
    expect(candidates.map((c) => c.modelId)).toEqual(['usd']);
    expect(rejected).toEqual([expect.objectContaining({ modelId: 'eur', reason: expect.stringContaining('priced in EUR') })]);
  });

  it('holds a price ceiling only to models priced in its own currency', () => {
    const { candidates } = selectCandidates([card('eur', 0.1, 'EUR'), card('usd', 1, 'USD')], { objective: 'cheapest', maxBlendedPricePerMTok: 5 });
    expect(candidates.map((c) => c.modelId)).toEqual(['usd']);
  });
});

describe('the price feed falls back to the vendor price list, in its currency', () => {
  it('quotes a Hetzner model in EUR from the profile, with its own source', () => {
    const feed = new PriceFeedService({} as any);
    const quote = feed.lookup('hetzner', 'zai-org/GLM-5.3');
    expect(quote).toMatchObject({ inPerMTok: 0.63, outPerMTok: 2.52, currency: 'EUR', source: 'vendor_list' });
    expect(feed.lookup('hetzner', 'unknown-model')).toBeNull();
    expect(feed.lookup('infomaniak', 'google/gemma-4-31B-it')).toMatchObject({ currency: 'CHF' });
  });
});
