import { Logger } from '@nestjs/common';
import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { makeEnvelopeCryptoMock } from '../../../test/envelope-crypto.mock';
import { LlmModelsHelper, getDefaultModelPricing } from '../llm-models.helper';
import { LlmChatRunnerHelper } from '../llm-chat-runner.helper';
import {
  PRICE_LIST_STALE_DAYS,
  PROVIDER_PROFILES,
  connectFieldErrors,
  connectFields,
  profileBaseUrl,
  providerProfile,
  resetStalePriceListWarnings,
  staleVendorPriceListChecked,
  vendorListPrice,
} from '../provider-profile';
import { BUILTIN_CONNECTORS } from '../../connections/connector-catalog';

/**
 * Review findings on the European inference provider rows (PR #1369):
 * the price fallback for vendors that were already rows, connect fields
 * as the one mechanism, stale vendor price lists, and values that go into
 * a base address.
 */

function runner(): LlmChatRunnerHelper {
  return new LlmChatRunnerHelper({} as any, {} as any, new LlmModelsHelper(makeEnvelopeCryptoMock()), { warmOrg: jest.fn() } as any, { resolve: jest.fn(), invalidate: jest.fn() } as any);
}

function provider(type: LlmProviderType, configuration: Record<string, any> = {}): LlmProvider {
  return Object.assign(new LlmProvider(), { id: 'p-1', organizationId: 'org-1', type, configuration: { apiKey: 'k-1234567890', ...configuration } });
}

describe('pricing for vendors that were rows before the European ones', () => {
  it('prices Straitly openai/gpt-4o as before (the global fallback), not at zero', () => {
    // What origin/development answers: GLOBAL_PRICING_FALLBACK's gpt-4o rule.
    expect(getDefaultModelPricing('openai/gpt-4o', LlmProviderType.STRAITLY)).toEqual({ input: 0.0025, output: 0.01, currency: 'USD' });
    const helper = new LlmModelsHelper(makeEnvelopeCryptoMock());
    expect(helper.calculateProviderCost(provider(LlmProviderType.STRAITLY), 1000, 1000, 'openai/gpt-4o')).toBeCloseTo(0.0125, 10);
  });

  it.each([LlmProviderType.UPSTAGE, LlmProviderType.WRITER, LlmProviderType.QIANFAN, LlmProviderType.VOLCENGINE, LlmProviderType.SPARK])(
    '%s keeps the global fallback',
    (type) => {
      expect(getDefaultModelPricing('gpt-4o', type)).toEqual({ input: 0.0025, output: 0.01, currency: 'USD' });
    },
  );

  it('does not price Exoscale from another vendor\'s table, and prices list vendors from their own list only', () => {
    expect(getDefaultModelPricing('openai/gpt-4o', LlmProviderType.EXOSCALE)).toBeNull();
    expect(getDefaultModelPricing('zai-org/GLM-5.3', LlmProviderType.HETZNER)).toMatchObject({ currency: 'EUR' });
    expect(getDefaultModelPricing('gpt-4o', LlmProviderType.HETZNER)).toBeNull();
  });

  it('keeps Straitly listing and capabilities as they were', async () => {
    const helper = new LlmModelsHelper(makeEnvelopeCryptoMock());
    const base = helper.getDefaultCapabilities(LlmProviderType.STRAITLY);
    expect(base.supportedToolFormats).toEqual(helper.getDefaultCapabilities(LlmProviderType.MINIMAX).supportedToolFormats);
    expect(await helper.fetchModelsFromProvider(provider(LlmProviderType.STRAITLY))).toEqual(base.supportedModels.map((m) => ({ id: m, name: m })));
  });
});

describe('connect fields are the one mechanism', () => {
  // The fields the frontend's STRUCTURAL_FIELDS asked for before they moved
  // here: same paths, labels and required flags.
  const BEFORE: Record<string, Array<[string, string, boolean]>> = {
    aws_bedrock: [['bedrock.region', 'AWS region', true]],
    azure_openai: [['azure.resourceName', 'Resource name', true], ['azure.deploymentName', 'Model name in Azure', true]],
    azure_ai_foundry: [['azure.resourceName', 'Resource name', true], ['azure.deploymentName', 'Model name in Azure', true]],
    vertex_ai: [['vertex.projectId', 'Google Cloud project ID', true], ['vertex.location', 'Location', false]],
    runpod: [['runpod.endpointId', 'Endpoint', true]],
  };

  it.each(Object.entries(BEFORE))('%s asks for what it asked for before', (type, expected) => {
    expect(connectFields(type).map((f) => [f.path, f.label, f.required])).toEqual(expected);
  });

  const ok: Record<string, Record<string, any>> = {
    aws_bedrock: { apiKey: 'k', bedrock: { region: 'eu-central-1' } },
    azure_openai: { apiKey: 'k', azure: { resourceName: 'r', deploymentName: 'gpt-4o' } },
    azure_ai_foundry: { apiKey: 'k', azure: { resourceName: 'r', deploymentName: 'deepseek-v3' } },
    vertex_ai: { apiKey: '{"type":"service_account"}', vertex: { projectId: 'p' }, model: 'google/gemini-3.5-flash' },
    runpod: { apiKey: 'k', runpod: { endpointId: 'gpt-oss-120b' } },
  };

  it.each(Object.keys(ok))('%s saves with everything it needs', (type) => {
    expect(() => runner().validateProviderConfiguration(type as LlmProviderType, ok[type])).not.toThrow();
  });

  // Each required value taken away refuses the save, as before.
  it.each([
    ['aws_bedrock', (c: any) => delete c.bedrock, /AWS region/],
    ['aws_bedrock', (c: any) => delete c.apiKey, /Bedrock API key/],
    ['azure_openai', (c: any) => delete c.apiKey, /API key/],
    ['azure_openai', (c: any) => delete c.azure.resourceName, /name of your Azure resource/],
    ['azure_openai', (c: any) => delete c.azure.deploymentName, /name you gave the model/],
    ['azure_ai_foundry', (c: any) => delete c.azure, /name of your Azure resource/],
    ['azure_ai_foundry', (c: any) => delete c.azure.deploymentName, /name you gave the model/],
    ['vertex_ai', (c: any) => delete c.apiKey, /service-account JSON key/],
    ['vertex_ai', (c: any) => delete c.vertex, /Google Cloud project ID/],
    ['vertex_ai', (c: any) => delete c.model, /requires a model/],
    ['runpod', (c: any) => delete c.apiKey, /requires an API key/],
    ['runpod', (c: any) => delete c.runpod, /RunPod endpoint/],
  ] as const)('%s refuses a save without what it needs', (type, drop, message) => {
    const config = JSON.parse(JSON.stringify(ok[type]));
    drop(config);
    expect(() => runner().validateProviderConfiguration(type as LlmProviderType, config)).toThrow(message);
  });

  it('serves every type its fields on GET provider-types, read from connectFields', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'llm-providers.controller.ts'), 'utf8');
    expect(src).toMatch(/fields: connectFields\(type\)/);
    expect(src).not.toMatch(/providerProfile\(type\)\?\.fields/);
  });

  it('requires a key for Straitly, like every other keyed vendor', () => {
    expect(() => runner().validateProviderConfiguration(LlmProviderType.STRAITLY, {})).toThrow(/Straitly provider requires an API key/);
    expect(() => runner().validateProviderConfiguration(LlmProviderType.STRAITLY, { apiKey: 'k' })).not.toThrow();
  });
});

describe('values that go into a base address cannot move the key to another host', () => {
  const bad = ['evil.example.com/x', 'a@evil.example', 'x?y', 'x#y', 'x:443', '../x', 'a b', 'x%2F'];

  it.each(bad)('refuses Exoscale deployment id %p on save', (value) => {
    expect(connectFieldErrors(LlmProviderType.EXOSCALE, { exoscale: { kind: 'dedicated', deploymentId: value, zone: 'de-fra-1' } })).toEqual([
      expect.objectContaining({ path: 'exoscale.deploymentId' }),
    ]);
    expect(() =>
      runner().validateProviderConfiguration(LlmProviderType.EXOSCALE, { apiKey: 'k', exoscale: { kind: 'dedicated', deploymentId: value, zone: 'de-fra-1' } } as any),
    ).toThrow(/deployment ID has only lowercase letters/);
  });

  it.each(bad)('refuses Exoscale zone %p on save', (value) => {
    expect(() => runner().validateProviderConfiguration(LlmProviderType.EXOSCALE, { apiKey: 'k', exoscale: { zone: value } } as any)).toThrow(/A zone has only/);
  });

  it.each([...bad, '12a', '-1', '1.5'])('refuses Infomaniak product id %p on save', (value) => {
    expect(() => runner().validateProviderConfiguration(LlmProviderType.INFOMANIAK, { apiKey: 'k', infomaniak: { productId: value } } as any)).toThrow(
      /Infomaniak AI product ID is a number/,
    );
  });

  it('refuses a value that is not one of a field\'s options', () => {
    expect(connectFieldErrors(LlmProviderType.EXOSCALE, { exoscale: { kind: 'elsewhere' } })[0]).toMatchObject({ path: 'exoscale.kind' });
  });

  it('refuses at fill time too, for a row saved before the check', () => {
    expect(() => provider(LlmProviderType.EXOSCALE, { exoscale: { kind: 'dedicated', deploymentId: 'evil.example.com/x', zone: 'de-fra-1' } }).getApiUrl()).toThrow(/deployment ID/);
    expect(() => provider(LlmProviderType.EXOSCALE, { exoscale: { zone: 'evil.example.com#' } }).getApiUrl()).toThrow(/zone/);
    expect(() => provider(LlmProviderType.INFOMANIAK, { infomaniak: { productId: '1/../../evil' } }).getApiUrl()).toThrow(/product ID/);
    // A value with no pattern of its own still cannot carry a host.
    expect(() => profileBaseUrl(providerProfile(LlmProviderType.RUNPOD)!, { runpod: { endpointId: 'x@evil.example' } })).toThrow();
    expect(() => profileBaseUrl(providerProfile(LlmProviderType.AZURE_AI_FOUNDRY)!, { azure: { resourceName: 'evil.example/x?' } })).toThrow();
  });

  it('fills good values as before', () => {
    expect(provider(LlmProviderType.EXOSCALE, { exoscale: { kind: 'dedicated', deploymentId: '3f2a9c1e-77', zone: 'de-fra-1' } }).getApiUrl()).toBe(
      'https://3f2a9c1e-77.inference.de-fra-1.exoscale-cloud.com/v1',
    );
    expect(provider(LlmProviderType.INFOMANIAK, { infomaniak: { productId: '104857' } }).getApiUrl()).toBe('https://api.infomaniak.com/2/ai/104857/openai/v1');
    expect(profileBaseUrl(providerProfile(LlmProviderType.AWS_BEDROCK)!, { bedrock: { region: 'eu-central-1' } })).toBe(
      'https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1',
    );
  });

  it('sends every pattern a field has to the form, so it checks the same', () => {
    const fields = connectFields(LlmProviderType.EXOSCALE).concat(connectFields(LlmProviderType.INFOMANIAK));
    expect(Object.fromEntries(fields.filter((f) => f.pattern).map((f) => [f.path, f.pattern]))).toEqual({
      'exoscale.deploymentId': '^[a-z0-9-]+$',
      'exoscale.zone': '^[a-z0-9-]+$',
      'infomaniak.productId': '^\\d+$',
    });
  });

  it('words every field error as a sentence, never a configuration path', () => {
    for (const profile of PROVIDER_PROFILES) {
      for (const error of connectFieldErrors(profile.key, {})) {
        expect(error.message).not.toMatch(/[a-z]+\.[a-z]+[A-Z]/);
        expect(error.message).toMatch(/\.$/);
      }
    }
  });
});

describe('a vendor price list says when it is old', () => {
  const lists = PROVIDER_PROFILES.filter((p) => p.prices);

  it('every price list carries the date it was checked', () => {
    expect(lists.length).toBeGreaterThan(0);
    for (const p of lists) expect(Number.isFinite(Date.parse(p.prices!.checked))).toBe(true);
  });

  it(`is fresh until ${PRICE_LIST_STALE_DAYS} days, then stale with its date`, () => {
    const checked = providerProfile(LlmProviderType.HETZNER)!.prices!.checked;
    const day = 86_400_000;
    expect(staleVendorPriceListChecked(LlmProviderType.HETZNER, new Date(Date.parse(checked) + 59 * day))).toBeNull();
    expect(staleVendorPriceListChecked(LlmProviderType.HETZNER, new Date(Date.parse(checked) + 61 * day))).toBe(checked);
    expect(staleVendorPriceListChecked(LlmProviderType.OPENAI, new Date('2100-01-01'))).toBeNull();
  });

  it('logs a stale list once per vendor, and still prices from it', () => {
    resetStalePriceListWarnings();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.useFakeTimers().setSystemTime(new Date('2100-01-01'));
    try {
      expect(vendorListPrice(LlmProviderType.HETZNER, 'zai-org/GLM-5.3')).toMatchObject({ currency: 'EUR' });
      vendorListPrice(LlmProviderType.HETZNER, 'zai-org/GLM-5.3-Flash');
      const hetzner = warn.mock.calls.filter(([m]) => String(m).includes('hetzner'));
      expect(hetzner).toHaveLength(1);
      expect(String(hetzner[0][0])).toMatch(/last checked 2026-12-01/);
    } finally {
      jest.useRealTimers();
      warn.mockRestore();
      resetStalePriceListWarnings();
    }
  });
});

describe('saved keys for the European providers', () => {
  it.each([LlmProviderType.HETZNER, LlmProviderType.INFOMANIAK, LlmProviderType.EXOSCALE, LlmProviderType.PRIVATEMODE])(
    '%s has an inference connector, so "use a saved key" finds its keys',
    (type) => {
      const connector = BUILTIN_CONNECTORS.find((c) => c.key === type);
      expect(connector).toMatchObject({ kind: 'inference', providerType: type });
      expect(connector!.connect.some((m) => m.type === 'api_key')).toBe(true);
      // The key check never dials a half-filled template base.
      expect(String((connector!.validation as any).url ?? '')).not.toMatch(/[^:]\/\/|\{/);
    },
  );
});
