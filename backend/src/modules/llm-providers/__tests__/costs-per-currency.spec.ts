import { addNonUsd, costsOf, mergeCosts, usdPart } from '../../../common/money';
import { getRequestContext, runWithRequestContext } from '../../../common/request-context';
import { Model } from '../../../entities/model.entity';
import { overBudget } from '../../agents/agent-execution.engine';
import { DEFAULT_RUN_LIMITS, checkRunLimits } from '../../agents/run-limits';
import { PriceFeedService } from '../../model-catalog/pricing/price-feed.service';
import { selectCandidates } from '../../model-catalog/routing/model-router';
import { CostLedgerService } from '../cost-ledger.service';

/**
 * Costs in the currency the provider charges. Every existing cost column
 * stays USD; a EUR or CHF charge is recorded per currency beside it and
 * never added to a USD figure (common/money.ts).
 */
describe('money in more than one currency', () => {
  it('keeps USD out of the per-currency map and never adds across currencies', () => {
    expect(addNonUsd({}, { amount: 1.5, currency: 'eur' })).toEqual({ EUR: 1.5 });
    expect(addNonUsd({ EUR: 1.5 }, { amount: 2, currency: 'USD' })).toEqual({ EUR: 1.5 });
    expect(mergeCosts({ EUR: 1, CHF: 2 }, { EUR: 0.5 })).toEqual({ EUR: 1.5, CHF: 2 });
    expect(costsOf(3, { EUR: 1.5 })).toEqual({ USD: 3, EUR: 1.5 });
    expect(usdPart({ amount: 3.15, currency: 'EUR' })).toBe(0);
    expect(usdPart({ amount: 3.15, currency: 'USD' })).toBe(3.15);
  });
});

describe('CostLedgerService', () => {
  it('records a EUR charge on the run, the provider and the conversation, and in the run scope', async () => {
    const query = jest.fn().mockResolvedValue(undefined);
    const ledger = new CostLedgerService({ query } as any);

    await runWithRequestContext({ runId: 'run-1', nonUsdCost: {} }, async () => {
      await ledger.record({ amount: 0.25, currency: 'EUR' }, { providerId: 'prov-1', conversationId: 'conv-1' });
      await ledger.record({ amount: 0.5, currency: 'EUR' }, { providerId: 'prov-1' });
      expect(getRequestContext()?.nonUsdCost).toEqual({ EUR: 0.75 });
    });

    const tables = query.mock.calls.map(([sql]) => /UPDATE "([a-z_]+)"/.exec(sql)?.[1]);
    expect(tables).toEqual(expect.arrayContaining(['agent_runs', 'agent_executions', 'llm_providers', 'conversations']));
    for (const [sql, params] of query.mock.calls) {
      // One atomic jsonb increment per row, never a read-modify-write.
      expect(sql).toContain('jsonb_set');
      expect(params.slice(0, 2)).toEqual(['EUR', expect.any(Number)]);
    }
  });

  it('records nothing for a USD charge: the dollars already reach the USD columns', async () => {
    const query = jest.fn();
    await new CostLedgerService({ query } as any).record({ amount: 1, currency: 'USD' }, { providerId: 'p' });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('a cost ceiling holds each currency on its own', () => {
  const limits = { ...DEFAULT_RUN_LIMITS, maxCostCents: 50 };
  const run = { currentStep: 1, totalTokens: 0, createdAt: new Date() } as any;

  it('stops an autonomous run at the cap in EUR, as it would in USD', () => {
    expect(checkRunLimits({ ...run, totalCost: 0.1, nonUsdCost: { EUR: 0.2 } }, limits)).toBeNull();
    expect(checkRunLimits({ ...run, totalCost: 0.1, nonUsdCost: { EUR: 0.5 } }, limits)?.code).toBe('BUDGET_EXCEEDED');
    // 0.3 USD + 0.3 EUR is not 0.6 of anything: neither reached the cap.
    expect(checkRunLimits({ ...run, totalCost: 0.3, nonUsdCost: { EUR: 0.3 } }, limits)).toBeNull();
  });

  it('stops a workflow run over its ceiling in the currency it went over in', () => {
    runWithRequestContext({ nonUsdCost: { EUR: 0.6 } }, () => {
      expect(overBudget(0.1, 0.5)).toEqual({ amount: 0.6, currency: 'EUR' });
    });
    runWithRequestContext({ nonUsdCost: { EUR: 0.3 } }, () => {
      expect(overBudget(0.3, 0.5)).toBeNull();
    });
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

  it('ranks USD prices, then each other currency by its own prices, and says so', () => {
    const { candidates } = selectCandidates([card('eur-cheap', 0.1, 'EUR'), card('usd', 1, 'USD'), card('eur-dear', 2, 'EUR')], { objective: 'cheapest' });
    expect(candidates.map((c) => c.modelId)).toEqual(['usd', 'eur-cheap', 'eur-dear']);
    expect(candidates[1].rationale).toContain('EUR/M blended, not compared with other currencies');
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
