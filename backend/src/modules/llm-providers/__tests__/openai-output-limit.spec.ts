import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { Conversation } from '../../../entities/conversation.entity';
import { MessageRole } from '../../../entities/message.entity';
import { callOpenAI } from '../providers/openai.provider';
import { callLlmProviderHttp } from '../providers/safe-request';

jest.mock('../providers/safe-request', () => ({
  ...jest.requireActual('../providers/safe-request'),
  callLlmProviderHttp: jest.fn(),
}));
const mockedCall = callLlmProviderHttp as jest.Mock;

/**
 * OpenAI refuses `max_tokens` on its GPT-5 and o-series models ("Use
 * 'max_completion_tokens' instead"), so an answer check with a limit on
 * gpt-5.1 failed every time. The OpenAI row names its own field; the
 * compatible vendors that share the dispatch path keep `max_tokens`.
 */
function provider(type: LlmProviderType): LlmProvider {
  return Object.assign(new LlmProvider(), { id: 'p-1', organizationId: 'org-1', type, configuration: { apiKey: 'k' } });
}

async function bodyFor(type: LlmProviderType): Promise<Record<string, unknown>> {
  mockedCall.mockReset().mockResolvedValue({
    data: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, model: 'm' },
  });
  await callOpenAI(
    provider(type),
    { model: 'gpt-5.1', maxTokens: 800, messages: [{ role: MessageRole.USER, content: 'hi' }] } as any,
    { context: {} } as unknown as Conversation,
    [],
    Date.now(),
    () => 0,
  );
  return mockedCall.mock.calls[0][0].data;
}

describe('the output limit field', () => {
  it('sends max_completion_tokens to OpenAI', async () => {
    const body = await bodyFor(LlmProviderType.OPENAI);
    expect(body.max_completion_tokens).toBe(800);
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('keeps max_tokens for an OpenAI-compatible vendor', async () => {
    const body = await bodyFor(LlmProviderType.GROQ);
    expect(body.max_tokens).toBe(800);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});
