import { cardOutputCap, forgetOutputCaps, learnedOutputCap, OutputLimitResolver, outputCapFromError } from '../output-limit';
import { LlmChatRunnerHelper } from '../llm-chat-runner.helper';
import { LlmProviderType } from '../../../entities/llm-provider.entity';
import { PriceFeedService } from '../../model-catalog/pricing/price-feed.service';
import { checkerOutputLimit } from '../../agents/agent-verifier.helper';

/**
 * Staging 2026-12-22: every Mistral checker call failed with HTTP 400
 * "max_tokens is too large: 1048576. This model supports at most 262144
 * completion tokens" (code 3058). The price feed lists mistral-large-4 with
 * max_output_tokens equal to its context window (1,048,576), the card took
 * it, and every call on the model asked for that much.
 */
const mistral400 = () =>
  Object.assign(new Error('Request failed with status code 400'), {
    response: {
      status: 400,
      data: {
        object: 'error',
        message: 'max_tokens is too large: 1048576. This model supports at most 262144 completion tokens',
        type: 'invalid_request_message_error',
        param: null,
        code: '3058',
      },
    },
  });

afterEach(() => forgetOutputCaps());

describe("a card's max output is never its context window", () => {
  it('drops a max output as large as the context window or larger', () => {
    expect(cardOutputCap(1_048_576, 1_048_576)).toBeUndefined();
    expect(cardOutputCap(1_048_576, 262_144)).toBeUndefined();
    expect(cardOutputCap(64_000, 200_000)).toBe(64_000);
    expect(cardOutputCap(64_000, null)).toBe(64_000);
    expect(cardOutputCap(null, 200_000)).toBeUndefined();
  });

  it('the checker budget leaves out the copied window', () => {
    expect(checkerOutputLimit(1_048_576, 1_048_576)).toBeUndefined();
    expect(checkerOutputLimit(64_000, 200_000)).toBe(64_000);
  });

  it('the price feed does not read the context window as the max output', () => {
    const feed = new PriceFeedService({} as any);
    const litellm = feed.normaliseLiteLlm({
      'mistral/mistral-large-4': { litellm_provider: 'mistral', mode: 'chat', input_cost_per_token: 0.000002, output_cost_per_token: 0.000006, max_input_tokens: 1_048_576, max_output_tokens: 1_048_576 },
      'mistral/mistral-small-x': { litellm_provider: 'mistral', mode: 'chat', input_cost_per_token: 0.000001, output_cost_per_token: 0.000003, max_input_tokens: 262_144, max_output_tokens: 32_768 },
    });
    const prices = [...litellm.map.values()];
    expect(prices.find((p) => p.inPerMTok === 2)?.maxOutputTokens).toBeUndefined();
    expect(prices.find((p) => p.inPerMTok === 1)?.maxOutputTokens).toBe(32_768);
    const openrouter = feed.normaliseOpenRouter([
      { id: 'mistralai/mistral-large-4', context_length: 1_048_576, top_provider: { max_completion_tokens: 1_048_576 }, pricing: { prompt: '0.000002', completion: '0.000006' } },
    ]);
    expect([...openrouter.map.values()][0].maxOutputTokens).toBeUndefined();
  });

  it('the catalog refresh clears a stored max output that is the context window', async () => {
    const row: any = {
      organizationId: 'org',
      providerType: LlmProviderType.MISTRAL,
      vendorModelId: 'mistral-large-4',
      contextLength: 1_048_576,
      maxOutputTokens: 1_048_576,
      pricing: null,
      pricingSource: 'feed:litellm',
      capabilities: {},
      metadata: null,
    };
    const repo = { find: jest.fn(async () => [row]), save: jest.fn(async (r: any) => r) };
    const feed = new PriceFeedService(repo as any);
    jest.spyOn(feed, 'lookup').mockReturnValue({ inPerMTok: 2, outPerMTok: 6, currency: 'USD', source: 'feed:litellm', fetchedAt: new Date(), contextLength: 1_048_576, maxOutputTokens: 1_048_576 } as any);
    await feed.applyToCatalog('org');
    expect(row.maxOutputTokens).toBeNull();
    expect(repo.save).toHaveBeenCalled();
  });
});

describe('the output limit a vendor states when it refuses ours', () => {
  it('reads it from the Mistral, OpenAI and Anthropic refusals', () => {
    expect(outputCapFromError(mistral400())).toBe(262_144);
    expect(outputCapFromError({ response: { status: 400, data: { error: { message: 'max_tokens is too large: 200000. This model supports at most 16384 completion tokens, whereas you provided 200000.' } } } })).toBe(16_384);
    expect(outputCapFromError({ response: { status: 400, data: { error: { type: 'invalid_request_error', message: 'max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens for claude-x' } } } })).toBe(64_000);
    expect(outputCapFromError({ response: { status: 400, data: { message: 'messages must not be empty' } } })).toBeNull();
  });

  const provider: any = { id: 'mistral-1', organizationId: 'org1', type: LlmProviderType.MISTRAL, configuration: { model: 'mistral-large-4' } };
  const make = (card: any) => {
    const models = { findOne: jest.fn(async () => card), update: jest.fn(async () => ({ affected: 1 })) };
    const runner = new LlmChatRunnerHelper(
      {} as any,
      {} as any,
      {} as any,
      { warmOrg: jest.fn(async () => undefined) } as any,
      { resolve: jest.fn(async () => 'mistral-large-4') } as any,
      undefined,
      undefined,
      undefined,
      new OutputLimitResolver(models as any),
    );
    return { runner, models };
  };

  it('a call with a limit above it is asked once more with the stated limit, which is remembered on the card', async () => {
    const { runner, models } = make({ maxOutputTokens: null, contextLength: 1_048_576 });
    const dispatch = jest
      .spyOn(runner, 'dispatchProviderCall')
      .mockRejectedValueOnce(mistral400())
      .mockResolvedValueOnce({ message: { content: 'ok' } } as any);
    const res = await runner.callWithRetries(provider, { messages: [], model: 'mistral-large-4', maxTokens: 1_048_576 } as any, { organizationId: 'org1' } as any, []);
    expect(res.message.content).toBe('ok');
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0][1].maxTokens).toBe(1_048_576);
    expect(dispatch.mock.calls[1][1].maxTokens).toBe(262_144);
    expect(models.update).toHaveBeenCalledWith({ providerId: 'mistral-1', vendorModelId: 'mistral-large-4' }, { maxOutputTokens: 262_144 });
    expect(learnedOutputCap('mistral-1', 'mistral-large-4')).toBe(262_144);

    // The next call on the model asks for no more than that from the start.
    dispatch.mockReset().mockResolvedValue({ message: { content: 'ok' } } as any);
    await runner.callWithRetries(provider, { messages: [], model: 'mistral-large-4', maxTokens: 1_048_576 } as any, { organizationId: 'org1' } as any, []);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][1].maxTokens).toBe(262_144);
  });

  it('a card that holds the context window as its max output sends no limit at all', async () => {
    const { runner } = make({ maxOutputTokens: 1_048_576, contextLength: 1_048_576 });
    const dispatch = jest.spyOn(runner, 'dispatchProviderCall').mockResolvedValue({ message: {} } as any);
    await runner.callWithRetries(provider, { messages: [], model: 'mistral-large-4' } as any, { organizationId: 'org1' } as any, []);
    expect(dispatch.mock.calls[0][1].maxTokens).toBeUndefined();
  });

  it('is asked once more only once: a second refusal is the error', async () => {
    const { runner } = make({ maxOutputTokens: null, contextLength: null });
    const again = () =>
      Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: { message: 'max_tokens is too large: 262144. This model supports at most 131072 completion tokens' } },
      });
    const dispatch = jest.spyOn(runner, 'dispatchProviderCall').mockRejectedValueOnce(mistral400()).mockRejectedValueOnce(again());
    await expect(runner.callWithRetries(provider, { messages: [], model: 'mistral-large-4', maxTokens: 1_048_576 } as any, { organizationId: 'org1' } as any, [])).rejects.toThrow('400');
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('an unrelated 400 is not retried', async () => {
    const { runner } = make({ maxOutputTokens: null, contextLength: null });
    const dispatch = jest
      .spyOn(runner, 'dispatchProviderCall')
      .mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { message: 'messages must not be empty' } } }));
    await expect(runner.callWithRetries(provider, { messages: [], model: 'mistral-large-4', maxTokens: 1_000 } as any, { organizationId: 'org1' } as any, [])).rejects.toThrow('400');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
