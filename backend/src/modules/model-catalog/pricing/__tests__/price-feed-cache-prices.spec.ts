import { PriceFeedService } from '../price-feed.service';
import { LlmProviderType } from '../../../../entities/llm-provider.entity';

/**
 * The price feeds publish prompt-cache prices beside the input price
 * (LiteLLM `cache_read_input_token_cost` / `cache_creation_input_token_cost`,
 * OpenRouter `input_cache_read` / `input_cache_write`). A card carries them
 * so a pod's cached input is not billed at the full input price
 * (agents/model-pass-through.service.ts).
 */
describe('price feed: prompt-cache prices', () => {
  const service = new PriceFeedService({} as any);

  it('reads LiteLLM\'s cache prices', () => {
    const feed = service.normaliseLiteLlm({
      'claude-sonnet-4-5': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
        cache_read_input_token_cost: 0.0000003,
        cache_creation_input_token_cost: 0.00000375,
      },
      'claude-haiku-x': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 0.000001, output_cost_per_token: 0.000005 },
    });
    expect(feed.map.get(`${LlmProviderType.ANTHROPIC}:claude-sonnet-4-5`) ?? [...feed.map.values()][0]).toMatchObject({
      inPerMTok: 3,
      outPerMTok: 15,
      cacheReadPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    });
    const plain = [...feed.map.values()].find((p) => p.inPerMTok === 1)!;
    expect(plain.cacheReadPerMTok).toBeUndefined();
    expect(plain.cacheWritePerMTok).toBeUndefined();
  });

  it('reads OpenRouter\'s cache prices', () => {
    const feed = service.normaliseOpenRouter([
      { id: 'anthropic/claude-sonnet-4.5', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003', input_cache_write: '0.00000375' } },
    ]);
    const price = [...feed.map.values()][0];
    expect(price).toMatchObject({ cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 });
  });

  it('writes them onto a card, and a change of cache price alone saves it', async () => {
    const saved: any[] = [];
    const row: any = {
      organizationId: 'org-1', providerType: LlmProviderType.ANTHROPIC, vendorModelId: 'claude-sonnet-4-5', pricingOverride: null,
      pricing: { inPerMTok: 3, outPerMTok: 15, currency: 'USD' }, pricingSource: 'feed:litellm', pricingFetchedAt: null, capabilities: {}, metadata: null,
    };
    const repo = { find: jest.fn(async () => [row]), save: jest.fn(async (r: any) => saved.push({ ...r })) };
    const feedService = new PriceFeedService(repo as any);
    (feedService as any).litellm = feedService.normaliseLiteLlm({
      'claude-sonnet-4-5': {
        litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 0.000003, output_cost_per_token: 0.000015,
        cache_read_input_token_cost: 0.0000003, cache_creation_input_token_cost: 0.00000375,
      },
    }).map;
    (feedService as any).fetchedAt = new Date(0);
    row.pricingFetchedAt = new Date(0);
    await feedService.applyToCatalog();
    expect(saved).toHaveLength(1);
    expect(saved[0].pricing).toEqual({ inPerMTok: 3, outPerMTok: 15, currency: 'USD', cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 });
  });
});
