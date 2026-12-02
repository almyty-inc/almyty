import { resolveRunLimits, costCapOf } from '../run-limits';
import { assertCostGates, capCurrencies } from '../../../common/cost-caps';
import { Organization } from '../../../entities/organization.entity';
import { Agent } from '../../../entities/agent.entity';

/**
 * Ask on connect: connecting a provider priced in EUR saves a default
 * per-run limit in EUR on the organization (agentDefaults
 * .maxCostPerRunByCurrency, whole units). From then on every agent may use
 * EUR-priced models with no limit of its own: the run's cap has an EUR
 * entry, so the dispatch gate lets the model through.
 */
const org = (agentDefaults: any): Organization => ({ settings: { currency: 'USD' }, agentDefaults }) as unknown as Organization;
const agent = { agentConfig: {} } as unknown as Agent;
const gateFor = (organization: Organization) => [{ currencies: capCurrencies(costCapOf(resolveRunLimits({ organization, agent, env: {} }))), owner: 'agent' as const }];

describe('an organization default per-run limit in another currency', () => {
  it('lets every agent use a model priced in that currency, capped at the default', () => {
    const limits = resolveRunLimits({ organization: org({ maxCostPerRunByCurrency: { EUR: 1 } }), agent, env: {} });
    expect(costCapOf(limits)).toEqual({ USD: 100, EUR: 100 });
    expect(() => assertCostGates('mistral-small', 'EUR', gateFor(org({ maxCostPerRunByCurrency: { EUR: 1 } })))).not.toThrow();
  });

  it('keeps an edited amount, in cents of that currency', () => {
    const limits = resolveRunLimits({ organization: org({ maxCostPerRunByCurrency: { EUR: 2.5 } }), agent, env: {} });
    expect(costCapOf(limits).EUR).toBe(250);
  });

  it('refuses the model before the call while the organization has no limit in its currency', () => {
    expect(() => assertCostGates('mistral-small', 'EUR', gateFor(org({})))).toThrow(/priced in EUR/);
  });
});
