import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { makeEnvelopeCryptoMock } from '../../../test/envelope-crypto.mock';
import { toOpenAIContent } from '../content-parts';
import { LlmModelsHelper } from '../llm-models.helper';
import { isOutOfCredits, isOutOfCreditsResponse, retryAfterMs } from '../model-errors';
import { bindingFor, missingBaseFields, providerProfile, vendorListPrice } from '../provider-profile';
import { callLlmProviderHttp } from '../providers/safe-request';
import { LlmChatRunnerHelper } from '../llm-chat-runner.helper';

jest.mock('../providers/safe-request', () => ({
  ...jest.requireActual('../providers/safe-request'),
  callLlmProviderHttp: jest.fn(),
}));
const mockedCall = callLlmProviderHttp as jest.Mock;

/**
 * Hetzner, Infomaniak, Exoscale and Privatemode are rows in the provider
 * registry, not code: each is one LlmProviderType and one profile. These
 * tests pin what each row resolves to and the few generic mechanisms the
 * rows needed (a template base's fields, a vendor price list, a 401 that
 * means "unknown model", a monthly token cap, inline-only images).
 */
function provider(type: LlmProviderType, configuration: Record<string, any> = {}): LlmProvider {
  return Object.assign(new LlmProvider(), {
    id: 'p-1',
    organizationId: 'org-1',
    type,
    configuration: { apiKey: 'hit_test', ...configuration },
  });
}

describe('the European inference providers are profile rows', () => {
  it('resolves each base URL from the row', () => {
    expect(provider(LlmProviderType.HETZNER).getApiUrl()).toBe('https://inference.hetzner.com/v1');
    expect(provider(LlmProviderType.INFOMANIAK, { infomaniak: { productId: '104857' } }).getApiUrl()).toBe(
      'https://api.infomaniak.com/2/ai/104857/openai/v1',
    );
    expect(provider(LlmProviderType.EXOSCALE).getApiUrl()).toBe('https://inference.at-vie-2.exoscale-cloud.com/v1');
    expect(
      provider(LlmProviderType.EXOSCALE, { exoscale: { kind: 'dedicated', deploymentId: 'd-123', zone: 'de-fra-1' } }).getApiUrl(),
    ).toBe('https://d-123.inference.de-fra-1.exoscale-cloud.com/v1');
    expect(provider(LlmProviderType.PRIVATEMODE).getApiUrl()).toBe('https://proxyless-api.privatemode.ai/v1');
    // The privatemode-proxy the customer runs is just the base they set.
    expect(provider(LlmProviderType.PRIVATEMODE, { apiUrl: 'http://privatemode-proxy:8080/v1' }).getApiUrl()).toBe(
      'http://privatemode-proxy:8080/v1',
    );
  });

  it('sends the key as a bearer token on every one', () => {
    for (const type of [LlmProviderType.HETZNER, LlmProviderType.INFOMANIAK, LlmProviderType.EXOSCALE, LlmProviderType.PRIVATEMODE]) {
      expect(provider(type, { infomaniak: { productId: '1' } }).getAuthHeaders()).toMatchObject({ Authorization: 'Bearer hit_test' });
    }
  });

  it('gives Hetzner its Anthropic Messages and embeddings bindings, all bearer', () => {
    const hetzner = providerProfile(LlmProviderType.HETZNER)!;
    expect(bindingFor(hetzner, 'anthropic_messages')).toMatchObject({
      baseUrl: 'https://inference.hetzner.com',
      path: '/v1/messages',
      auth: { scheme: 'bearer' },
    });
    expect(bindingFor(hetzner, 'embeddings')).toMatchObject({ defaultModel: 'BAAI/bge-m3', path: '/embeddings', auth: { scheme: 'bearer' } });
  });

  it('asks for the fields a template base needs, and refuses to save without them, in plain words', () => {
    const runner = new LlmChatRunnerHelper(
      {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    expect(() => runner.validateProviderConfiguration(LlmProviderType.INFOMANIAK, { apiKey: 'k' })).toThrow(
      'Add your Infomaniak AI product ID. You find it in the Infomaniak Manager under AI Tools.',
    );
    expect(() => runner.validateProviderConfiguration(LlmProviderType.INFOMANIAK, { apiKey: 'k', infomaniak: { productId: '7' } } as any)).not.toThrow();
    expect(() => runner.validateProviderConfiguration(LlmProviderType.EXOSCALE, { apiKey: 'k' })).not.toThrow();
    expect(() =>
      runner.validateProviderConfiguration(LlmProviderType.EXOSCALE, { apiKey: 'k', exoscale: { kind: 'dedicated', deploymentId: 'd' } } as any),
    ).toThrow('Add the zone your Exoscale deployment runs in, such as de-fra-1.');
    expect(() => runner.validateProviderConfiguration(LlmProviderType.HETZNER, {})).toThrow(/requires an API key/);
    // A pasted address replaces the whole template.
    expect(missingBaseFields(providerProfile(LlmProviderType.INFOMANIAK)!, { apiUrl: 'https://x.example/v1' })).toEqual([]);
  });
});

describe('model listing', () => {
  const helper = new LlmModelsHelper(makeEnvelopeCryptoMock());
  beforeEach(() => mockedCall.mockReset());

  it("reads Hetzner's /v1/models with max_model_len as the context window, and leaves the embedding model out", async () => {
    mockedCall.mockResolvedValue({
      data: {
        object: 'list',
        data: [
          { id: 'zai-org/GLM-5.3', object: 'model', max_model_len: 1048576 },
          { id: 'zai-org/GLM-5.3-Flash', object: 'model', max_model_len: 1048576 },
          { id: 'Aleph-Alpha/Kolibri-1', object: 'model', max_model_len: 262144 },
          { id: 'BAAI/bge-m3', object: 'model', max_model_len: 8192 },
        ],
      },
    });
    const models = await helper.fetchModelsFromProvider(provider(LlmProviderType.HETZNER));
    expect(mockedCall).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://inference.hetzner.com/v1/models' }), expect.anything());
    expect(models.map((m) => [m.id, m.contextLength])).toEqual([
      ['zai-org/GLM-5.3', 1048576],
      ['zai-org/GLM-5.3-Flash', 1048576],
      ['Aleph-Alpha/Kolibri-1', 262144],
    ]);
  });

  it("drops what Privatemode's tasks say is not a text model", async () => {
    mockedCall.mockResolvedValue({
      data: {
        data: [
          { id: 'glm-5.3', tasks: ['generate', 'tool_calling'] },
          { id: 'qwen3-embedding-4b', tasks: ['embed'] },
          { id: 'whisper-large-v3', tasks: ['transcribe'] },
        ],
      },
    });
    const models = await helper.fetchModelsFromProvider(provider(LlmProviderType.PRIVATEMODE));
    expect(models.map((m) => m.id)).toEqual(['glm-5.3']);
  });

  it('lists Infomaniak under the account product id', async () => {
    mockedCall.mockResolvedValue({ data: { data: [{ id: 'qwen3' }] } });
    await helper.fetchModelsFromProvider(provider(LlmProviderType.INFOMANIAK, { infomaniak: { productId: '42' } }));
    expect(mockedCall).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://api.infomaniak.com/2/ai/42/openai/v1/models' }),
      expect.anything(),
    );
  });
});

describe('errors', () => {
  it("treats Hetzner's monthly token limit as quota used up, and its rate limit as a rate limit", () => {
    const hetzner = LlmProviderType.HETZNER;
    expect(isOutOfCreditsResponse(429, { error: { message: 'ResourceExhausted - token limit exceeded' } }, hetzner)).toBe(true);
    expect(isOutOfCreditsResponse(429, { error: { message: 'ResourceExhausted - rate limit exceeded' } }, hetzner)).toBe(false);
    // Only a 429 says it: the same words on a 400 are a request that was too long.
    expect(isOutOfCreditsResponse(400, { error: { message: 'token limit exceeded' } }, hetzner)).toBe(false);
  });

  it("reads Hetzner's words for Hetzner only: another vendor's 429 'token limit exceeded' is a rate limit", () => {
    // These words are the Hetzner row's (quotaExhausted), not a shared rule.
    // On any other vendor a 429 saying them must not mark every model out of credits.
    for (const type of [LlmProviderType.OPENAI, LlmProviderType.GROQ, LlmProviderType.INFOMANIAK, undefined]) {
      expect(isOutOfCreditsResponse(429, { error: { message: 'ResourceExhausted - token limit exceeded' } }, type)).toBe(false);
    }
    expect(providerProfile(LlmProviderType.HETZNER)!.quotaExhausted).toMatchObject({ status: 429 });
    expect(isOutOfCredits({ response: { status: 429, data: { error: { message: 'token limit exceeded' } } } }, LlmProviderType.HETZNER)).toBe(true);
    expect(isOutOfCredits({ response: { status: 429, data: { error: { message: 'token limit exceeded' } } } })).toBe(false);
  });

  it('reads Retry-After as seconds or as a date', () => {
    expect(retryAfterMs({ 'retry-after': '3' })).toBe(3000);
    expect(retryAfterMs({ 'retry-after': new Date(10_000).toUTCString() }, 4_000)).toBe(6000);
    expect(retryAfterMs({})).toBeUndefined();
  });

  it('tells an unknown model from a refused key on a 401, for a vendor whose profile says it answers 401', async () => {
    const listed = jest.fn();
    const runner = new LlmChatRunnerHelper({} as any, {} as any, { fetchModelsFromProvider: listed } as any, {} as any, {} as any);
    const hetzner = provider(LlmProviderType.HETZNER);

    listed.mockResolvedValue([{ id: 'zai-org/GLM-5.3', name: 'zai-org/GLM-5.3' }]);
    await expect(runner.refusedTheModelNotTheKey(hetzner, 'zai-org/GLM-9', 401)).resolves.toBe(true);
    await expect(runner.refusedTheModelNotTheKey(hetzner, 'zai-org/glm-5.3', 401)).resolves.toBe(false);
    // A refused key lists nothing: that 401 is the key's.
    listed.mockResolvedValue([]);
    await expect(runner.refusedTheModelNotTheKey(hetzner, 'zai-org/GLM-9', 401)).resolves.toBe(false);
    // Vendors that answer 404 for an unknown model are never asked.
    listed.mockClear();
    await expect(runner.refusedTheModelNotTheKey(provider(LlmProviderType.INFOMANIAK, { infomaniak: { productId: '1' } }), 'x', 401)).resolves.toBe(false);
    expect(listed).not.toHaveBeenCalled();
  });
});

describe('images for a vendor that takes inline images only', () => {
  const content = [
    { type: 'text', text: 'What is this?' },
    { type: 'image', imageUrl: 'https://example.com/cat.png', name: 'cat.png' },
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  ] as any;

  it('sends a linked image as words, and an attached one as a data URL', () => {
    const parts = toOpenAIContent(content, { inlineImagesOnly: providerProfile(LlmProviderType.HETZNER)!.inlineImagesOnly }) as any[];
    expect(parts.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('https://'))).toBe(false);
    expect(parts).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });
    expect(parts.find((p) => p.type === 'text' && p.text.includes('cat.png'))?.text).toMatch(/linked rather than attached/);
  });

  it('leaves links alone for every other vendor', () => {
    const parts = toOpenAIContent(content) as any[];
    expect(parts).toContainEqual({ type: 'image_url', image_url: { url: 'https://example.com/cat.png' } });
  });
});

describe('prices in the currency the vendor bills in', () => {
  it('reads each vendor price list in its own currency, never converted', () => {
    expect(vendorListPrice(LlmProviderType.HETZNER, 'zai-org/glm-5.3-flash')).toMatchObject({ inPerMTok: 0.1, outPerMTok: 0.4, currency: 'EUR' });
    expect(vendorListPrice(LlmProviderType.INFOMANIAK, 'google/gemma-4-31B-it')).toMatchObject({ inPerMTok: 0.2, outPerMTok: 0.4, currency: 'CHF' });
    expect(vendorListPrice(LlmProviderType.PRIVATEMODE, 'gpt-oss-120b')).toMatchObject({ currency: 'EUR' });
    expect(vendorListPrice(LlmProviderType.EXOSCALE, 'anything')).toBeNull();
    expect(vendorListPrice(LlmProviderType.HETZNER, 'not-listed')).toBeNull();
  });

  it('costs a Hetzner call in EUR, and puts none of it into the dollar figure', () => {
    const helper = new LlmModelsHelper(makeEnvelopeCryptoMock());
    const hetzner = provider(LlmProviderType.HETZNER);
    // 1M in at EUR 0.63 + 1M out at EUR 2.52
    const charge = helper.priceCall(hetzner, 1_000_000, 1_000_000, 'zai-org/GLM-5.3');
    expect(charge.currency).toBe('EUR');
    expect(charge.amount).toBeCloseTo(3.15, 6);
    expect(helper.calculateProviderCost(hetzner, 1_000_000, 1_000_000, 'zai-org/GLM-5.3')).toBe(0);
    // A model the list does not name is unpriced, not borrowed from another vendor's table.
    expect(helper.priceCall(hetzner, 1000, 1000, 'gpt-4o').amount).toBe(0);
  });
});
