import { LlmChatHelper } from '../llm-chat.helper';
import { LlmProvider, LlmProviderStatus, LlmProviderType } from '../../../entities/llm-provider.entity';
import { AbortedModelCallError, roughTokens } from '../aborted-call';

jest.mock('../providers', () => ({
  ...jest.requireActual('../providers'),
  callOpenAIStream: jest.fn(),
}));
const { callOpenAIStream } = require('../providers');

/**
 * A stream its run's cancel aborts costs what it got to: nothing before the
 * vendor started answering, else the prompt and what streamed. Wakes
 * cancelled 3-4 s in were billed $0.17-$0.31 for calls that ran on to the
 * end; this is what such a call records now. An abort is not the provider
 * failing, so nothing is marked on the provider.
 */
describe('LlmChatHelper.chatStream aborted by its run', () => {
  const provider = Object.assign(new LlmProvider(), {
    id: 'p-1', organizationId: 'org', name: 'Anthropic', type: LlmProviderType.OPENAI, status: LlmProviderStatus.ACTIVE, isHealthy: true, configuration: { model: 'm-1' },
  });

  function build() {
    const providerRows = { update: jest.fn() };
    const stats = { bumpSessionStats: jest.fn().mockResolvedValue(undefined), bumpProviderStats: jest.fn().mockResolvedValue(undefined) };
    const pricing = { calculateProviderCost: jest.fn((_p: unknown, input: number, output: number) => input * 0.000002 + output * 0.00001) };
    const helper = new LlmChatHelper(
      providerRows as any,
      { save: jest.fn().mockResolvedValue({ id: 'conv-1', context: {} }), findOne: jest.fn() } as any,
      { create: jest.fn((m: any) => m), save: jest.fn().mockResolvedValue({ id: 'msg-1' }) } as any,
      { find: jest.fn().mockResolvedValue([]) } as any,
      {} as any,
      { log: jest.fn() } as any,
      pricing as any,
      { getProvider: jest.fn().mockResolvedValue(provider) } as any,
      stats as any,
      {
        resolveProviderSecrets: jest.fn().mockResolvedValue(undefined),
        resolveAttachments: jest.fn(async (_o: unknown, _p: unknown, r: unknown) => r),
        resolveOutputLimit: jest.fn(async (_o: unknown, _p: unknown, r: unknown) => r),
        prepareTools: jest.fn().mockResolvedValue([]),
      } as any,
      { resolve: jest.fn() } as any,
      { warmOrg: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { helper, providerRows, stats };
  }

  const messages = [{ role: 'user', content: 'Review pull request #28 on northwind-shop-demo.'.repeat(20) }];

  function streamThenAbort(text: string | null) {
    callOpenAIStream.mockImplementation((_p: unknown, request: any, _s: unknown, _t: unknown, _st: unknown, _c: unknown, onChunk: (c: any) => void) =>
      new Promise((_resolve, reject) => {
        if (text) onChunk({ content: text });
        request.signal.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { name: 'CanceledError' })));
      }),
    );
  }

  it('records the prompt and what streamed once the vendor started answering', async () => {
    const { helper, providerRows, stats } = build();
    streamThenAbort('The two most serious problems are F1 and F2');
    const controller = new AbortController();
    const call = helper.chatStream('p-1', { messages, model: 'm-1', signal: controller.signal } as any, 'org', 'u', () => undefined);
    await new Promise((r) => setImmediate(r));
    controller.abort();

    const err = await call.catch((e) => e);
    expect(err).toBeInstanceOf(AbortedModelCallError);
    const input = roughTokens(messages);
    const output = Math.ceil('The two most serious problems are F1 and F2'.length / 4);
    expect(err.spent).toMatchObject({ inputTokens: input, outputTokens: output, tokens: input + output });
    expect(err.spent.cost).toBeCloseTo(input * 0.000002 + output * 0.00001, 10);
    expect(err.spent.costs).toEqual({ USD: err.spent.cost });
    // Not a provider failure.
    expect(stats.bumpProviderStats).not.toHaveBeenCalled();
    expect(providerRows.update).not.toHaveBeenCalled();
  });

  it('records nothing for a call stopped before the vendor answered', async () => {
    const { helper } = build();
    streamThenAbort(null);
    const controller = new AbortController();
    const call = helper.chatStream('p-1', { messages, model: 'm-1', signal: controller.signal } as any, 'org', 'u', () => undefined);
    await new Promise((r) => setImmediate(r));
    controller.abort();
    const err = await call.catch((e) => e);
    expect(err).toBeInstanceOf(AbortedModelCallError);
    expect(err.spent).toEqual({ cost: 0, costs: {}, tokens: 0, inputTokens: 0, outputTokens: 0 });
  });
});
