import { snapshotEnv } from '../../../test/env';
import { LlmProvider, LlmProviderStatus, LlmProviderType } from '../../../entities/llm-provider.entity';
import { Model } from '../../../entities/model.entity';
import { LlmChatRunnerHelper } from '../llm-chat-runner.helper';
import { LlmProvidersService } from '../llm-providers.service';
import { providerAllowsModel } from '../allowed-models';
import { StarterModelService } from '../starter-model.service';
import {
  STARTER_ALLOWANCE_USED,
  STARTER_DEFAULT_MODEL,
  STARTER_NOT_ALLOWED,
  STARTER_PROVIDER_NAME,
  STARTER_RATE_LIMITED,
  StarterModelError,
  starterModelConfig,
} from '../starter-model.config';

/**
 * The starter model (docs/models.md, "Starter model"): production had 23
 * organizations, no provider and no run between them, because nothing runs
 * until someone fetches a key from a model vendor. A new organization now
 * gets a connection almyty pays for, with a lifetime allowance, and its
 * first agent runs on it.
 */

const KEY = 'sk-ant-starter-TESTKEY-0123456789abcdef';
const ENV_KEYS = [
  'STARTER_MODEL_API_KEY',
  'STARTER_MODEL_PROVIDER',
  'STARTER_MODEL',
  'STARTER_MODEL_CONFIG',
  'STARTER_ALLOWANCE_USD',
  'STARTER_RATE_LIMIT_PER_MINUTE',
  'FRONTEND_URL',
];

/** A small database: providers, organizations' starter spend, and who owns each org (verified or not). */
function makeDb() {
  const providers: LlmProvider[] = [];
  const spent = new Map<string, number>();
  const owners = new Map<string, { id: string; verified: boolean }>();
  const matches = (row: any, where: Record<string, any>) => Object.entries(where).every(([k, v]) => row[k] === v);
  const providerRepo = {
    count: jest.fn(async ({ where }: any) => providers.filter((p) => matches(p, where)).length),
    find: jest.fn(async ({ where }: any) => providers.filter((p) => matches(p, where))),
    update: jest.fn(async (where: any, patch: any) => {
      let affected = 0;
      for (const p of providers) if (matches(p, where)) {
        Object.assign(p, patch);
        affected++;
      }
      return { affected };
    }),
    // The verified-owner query: the owner's id when their email is verified.
    query: jest.fn(async (_sql: string, [orgId]: [string]) => {
      const owner = owners.get(orgId);
      return owner?.verified ? [{ id: owner.id }] : [];
    }),
    createQueryBuilder: jest.fn(() => {
      let values: any;
      const qb: any = {
        insert: () => qb,
        into: () => qb,
        values: (v: any) => ((values = v), qb),
        orIgnore: () => qb,
        // The partial unique index: one starter row per organization.
        execute: async () => {
          if (!providers.some((p) => p.starter && p.organizationId === values.organizationId)) {
            providers.push(Object.assign(new LlmProvider(), { id: `00000000-0000-4000-8000-00000000000${providers.length + 1}`, isHealthy: true, ...values }));
          }
          return {};
        },
      };
      return qb;
    }),
  };
  const orgRepo = {
    query: jest.fn(async (sql: string, params: any[]) => {
      if (/^\s*SELECT/i.test(sql)) return [{ starterSpentUsd: spent.get(params[0]) ?? 0 }];
      const [usd, id] = params as [number, string];
      const after = (spent.get(id) ?? 0) + usd;
      spent.set(id, after);
      // TypeORM's postgres driver answers an UPDATE ... RETURNING as [rows, count].
      return [[{ starterSpentUsd: after }], 1];
    }),
  };
  const modelsHelper = { getDefaultCapabilities: jest.fn(() => ({ supportsFunctionCalling: true })) };
  const service = new StarterModelService(providerRepo as any, orgRepo as any, modelsHelper as any, undefined);
  return { providers, spent, owners, providerRepo, orgRepo, service };
}

describe('the starter model', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshotEnv(...ENV_KEYS);
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.FRONTEND_URL = 'https://app.example.test';
  });
  afterEach(() => restore());

  describe('configuration', () => {
    it('is off when no key is configured (self-host)', () => {
      expect(starterModelConfig()).toBeNull();
    });

    it('defaults to Claude Haiku 5.5 on Anthropic, $1.00 per organization, 20 calls a minute', () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      expect(starterModelConfig()).toEqual({
        provider: LlmProviderType.ANTHROPIC,
        model: STARTER_DEFAULT_MODEL,
        allowanceUsd: 1,
        ratePerMinute: 20,
        configuration: {},
      });
      expect(STARTER_DEFAULT_MODEL).toBe('claude-haiku-5-5');
    });

    it('takes any provider type, model, allowance and rate from the environment', () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      process.env.STARTER_MODEL_PROVIDER = 'mistral';
      process.env.STARTER_MODEL = 'mistral-small-latest';
      process.env.STARTER_ALLOWANCE_USD = '2.5';
      process.env.STARTER_RATE_LIMIT_PER_MINUTE = '5';
      process.env.STARTER_MODEL_CONFIG = '{"apiUrl":"https://api.mistral.ai/v1","apiKey":"never-stored"}';
      expect(starterModelConfig()).toEqual({
        provider: LlmProviderType.MISTRAL,
        model: 'mistral-small-latest',
        allowanceUsd: 2.5,
        ratePerMinute: 5,
        configuration: { apiUrl: 'https://api.mistral.ai/v1' },
      });
    });

    it('is off for a provider type almyty does not know', () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      process.env.STARTER_MODEL_PROVIDER = 'not-a-vendor';
      expect(starterModelConfig()).toBeNull();
    });
  });

  describe('a new organization', () => {
    it('whose owner is verified gets the starter connection, and its model is usable', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      const { service, providers, owners } = makeDb();
      owners.set('org-1', { id: 'user-1', verified: true });

      await service.ensureFor('org-1');
      await service.ensureFor('org-1');

      expect(providers).toHaveLength(1);
      const row = providers[0];
      expect(row).toMatchObject({
        name: STARTER_PROVIDER_NAME,
        type: LlmProviderType.ANTHROPIC,
        organizationId: 'org-1',
        visibility: 'org',
        ownerUserId: 'user-1',
        status: LlmProviderStatus.ACTIVE,
        starter: true,
        credentialId: null,
        allowNewModels: false,
        allowedModels: ['claude-haiku-5-5'],
      });
      expect(row.configuration).toEqual({ model: 'claude-haiku-5-5' });

      // Its one model, once the key check passes, is selectable; any other is not offered.
      const card = Object.assign(new Model(), { providerId: row.id, vendorModelId: 'claude-haiku-5-5', status: 'active', validationStatus: 'passed' });
      card.allowed = providerAllowsModel(row, card.vendorModelId);
      expect(card.isSelectable()).toBe(true);
      expect(providerAllowsModel(row, 'claude-opus-5-5')).toBe(false);
    });

    it('uses the provider and model the configuration names', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      process.env.STARTER_MODEL_PROVIDER = 'mistral';
      process.env.STARTER_MODEL = 'mistral-small-latest';
      const { service, providers, owners } = makeDb();
      owners.set('org-1', { id: 'user-1', verified: true });
      await service.ensureFor('org-1');
      expect(providers[0]).toMatchObject({ type: LlmProviderType.MISTRAL, allowedModels: ['mistral-small-latest'], configuration: { model: 'mistral-small-latest' } });
    });

    it('gets nothing while the owner has not verified their email', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      const { service, providers, owners } = makeDb();
      owners.set('org-1', { id: 'user-1', verified: false });
      await service.ensureFor('org-1');
      expect(providers).toHaveLength(0);
    });

    it('gets nothing when the server has no starter key', async () => {
      const { service, providers, owners } = makeDb();
      owners.set('org-1', { id: 'user-1', verified: true });
      await service.ensureFor('org-1');
      expect(providers).toHaveLength(0);
    });

    it('gets nothing when it already has a provider of its own', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      const { service, providers, owners } = makeDb();
      owners.set('org-1', { id: 'user-1', verified: true });
      providers.push(Object.assign(new LlmProvider(), { id: 'own', organizationId: 'org-1', starter: false }));
      await service.ensureFor('org-1');
      expect(providers.filter((p) => p.starter)).toHaveLength(0);
    });
  });

  describe('a call', () => {
    async function starterFor(verified = true) {
      const db = makeDb();
      db.owners.set('org-1', { id: 'user-1', verified });
      db.providers.push(Object.assign(new LlmProvider(), {
        id: '00000000-0000-4000-8000-0000000000aa',
        organizationId: 'org-1',
        type: LlmProviderType.ANTHROPIC,
        status: LlmProviderStatus.ACTIVE,
        isHealthy: true,
        starter: true,
        credentialId: null,
        configuration: { model: 'claude-haiku-5-5' },
        allowNewModels: false,
        allowedModels: ['claude-haiku-5-5'],
      }));
      return { ...db, provider: db.providers[0] };
    }

    it('from an organization whose owner is not verified is refused, in plain words', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      const { service, provider } = await starterFor(false);
      const err = await service.assertUsable(provider).catch((e) => e);
      expect(err).toBeInstanceOf(StarterModelError);
      expect(err.getStatus()).toBe(403);
      expect(err.getResponse()).toMatchObject({ code: STARTER_NOT_ALLOWED });
      expect(err.message).toMatch(/verified email/);
    });

    it('is refused when the server has no starter key any more', async () => {
      const { service, provider } = await starterFor();
      await expect(service.assertUsable(provider)).rejects.toMatchObject({ code: STARTER_NOT_ALLOWED });
    });

    it('is limited per organization per minute', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      process.env.STARTER_RATE_LIMIT_PER_MINUTE = '2';
      const { service, provider } = await starterFor();
      await service.assertUsable(provider);
      await service.assertUsable(provider);
      // A check ahead of the call does not count.
      await service.assertUsable(provider, { countRate: false });
      await expect(service.assertUsable(provider)).rejects.toMatchObject({ code: STARTER_RATE_LIMITED });
    });

    it('spends the allowance by its price, and once it is used up every call says so and where to go', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      process.env.STARTER_ALLOWANCE_USD = '1.00';
      const { service, provider, spent } = await starterFor();
      const router = { markProviderOutOfCredits: jest.fn().mockResolvedValue(undefined), markModelNotFound: jest.fn() };
      const dispatch = jest.fn().mockResolvedValue({ message: { role: 'assistant', content: 'hi' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, cost: 0.4, model: 'claude-haiku-5-5' });
      const runner = new LlmChatRunnerHelper(
        {} as any, {} as any, {} as any,
        { warmOrg: jest.fn().mockResolvedValue(undefined) } as any,
        { resolve: jest.fn(), invalidate: jest.fn() } as any,
        router as any,
        undefined, undefined, undefined,
        service,
      );
      runner.dispatchProviderCall = dispatch as any;
      const session = { id: 'conv', organizationId: 'org-1' } as any;
      const call = () => runner.callWithRetries(provider, { messages: [], model: 'claude-haiku-5-5' }, session, []);

      await call();
      await call();
      expect(spent.get('org-1')).toBeCloseTo(0.8);
      expect((await service.allowanceFor('org-1'))).toMatchObject({ allowanceUsd: 1, exhausted: false });
      expect((await service.allowanceFor('org-1'))!.remainingUsd).toBeCloseTo(0.2);
      expect(router.markProviderOutOfCredits).not.toHaveBeenCalled();

      // The call that spends the last of it takes the starter's model out of the lists.
      await call();
      expect(spent.get('org-1')).toBeCloseTo(1.2);
      expect(router.markProviderOutOfCredits).toHaveBeenCalledWith('org-1', provider.id, expect.stringContaining('free starter allowance of $1.00 is used up'));

      // The next one never reaches the vendor.
      const err = await call().catch((e) => e);
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(err).toBeInstanceOf(StarterModelError);
      expect(err.getStatus()).toBe(402);
      expect(err.code).toBe(STARTER_ALLOWANCE_USED);
      expect(err.message).toBe(
        'Your free starter allowance of $1.00 is used up. Connect your own model provider on the Models page to keep going: https://app.example.test/models',
      );
      expect((await service.allowanceFor('org-1'))).toMatchObject({ remainingUsd: 0, exhausted: true });
    });

    it('on a provider of the organization\'s own is not counted', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      const { service, spent } = makeDb();
      const own = Object.assign(new LlmProvider(), { organizationId: 'org-1', starter: false });
      await service.assertUsable(own);
      expect(await service.recordSpend(own, 0.5)).toBe(false);
      expect(spent.get('org-1')).toBeUndefined();
    });
  });

  describe('the key', () => {
    it('is read from the configuration at call time and never appears in an API view or an export', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      const { service, providers, owners } = makeDb();
      owners.set('org-1', { id: 'user-1', verified: true });
      await service.ensureFor('org-1');
      const row = providers[0];

      // The call uses it...
      expect(row.getDecryptedApiKey()).toBe(KEY);
      expect(JSON.stringify(row.getAuthHeaders())).toContain(KEY);
      // ...and nothing a person or an export reads carries it.
      const masked = row.maskSensitiveData();
      await service.attachAllowance([masked]);
      for (const out of [row, masked, row.toPublicView()]) {
        expect(JSON.stringify(out)).not.toContain(KEY);
      }
      expect(masked.configuration?.apiKey).toBeUndefined();
      expect(masked.credentialRef).toBeNull();
      expect(masked.starterAllowance).toEqual({ allowanceUsd: 1, spentUsd: 0, remainingUsd: 1, exhausted: false });
    });

    it('a starter row with no configured key has none', () => {
      const row = Object.assign(new LlmProvider(), { starter: true, organizationId: 'org-1', configuration: {} });
      expect(row.getDecryptedApiKey()).toBeUndefined();
    });
  });

  describe('when the server stops offering it', () => {
    it('existing starter connections go off and are left out of the provider list', async () => {
      const { service, providers } = makeDb();
      providers.push(Object.assign(new LlmProvider(), { id: 's', organizationId: 'org-1', starter: true, status: LlmProviderStatus.ACTIVE, isHealthy: true }));
      await service.reconcile();
      expect(providers[0]).toMatchObject({ status: LlmProviderStatus.INACTIVE, inactiveReason: 'switched_off', isHealthy: false });

      const andWhere = jest.fn().mockReturnThis();
      const qb: any = { leftJoinAndSelect: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), andWhere, orderBy: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(), getCount: jest.fn().mockResolvedValue(0), getMany: jest.fn().mockResolvedValue([]) };
      const providersService = Object.assign(Object.create(LlmProvidersService.prototype), {
        llmProviderRepository: { createQueryBuilder: () => qb },
        accessPolicy: { applyListFilter: jest.fn() },
        starter: service,
        attachModelCounts: jest.fn(),
      }) as LlmProvidersService;
      await providersService.getProviders({ organizationId: 'org-1', caller: { id: 'user-1' } } as any);
      expect(andWhere).toHaveBeenCalledWith('provider.starter = false');
    });

    it('a change of model in the configuration moves the starter connections to it', async () => {
      process.env.STARTER_MODEL_API_KEY = KEY;
      process.env.STARTER_MODEL_PROVIDER = 'mistral';
      process.env.STARTER_MODEL = 'mistral-small-latest';
      const { service, providers } = makeDb();
      providers.push(Object.assign(new LlmProvider(), {
        id: 's', organizationId: 'org-1', starter: true, type: LlmProviderType.ANTHROPIC, status: LlmProviderStatus.ACTIVE,
        configuration: { model: 'claude-haiku-5-5' }, allowedModels: ['claude-haiku-5-5'], modelsSyncedAt: new Date(),
      }));
      await service.reconcile();
      expect(providers[0]).toMatchObject({
        type: LlmProviderType.MISTRAL,
        configuration: { model: 'mistral-small-latest' },
        allowedModels: ['mistral-small-latest'],
        allowNewModels: false,
        modelsSyncedAt: null,
      });
    });
  });
});
