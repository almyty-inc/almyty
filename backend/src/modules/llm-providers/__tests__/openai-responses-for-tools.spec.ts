import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { Conversation } from '../../../entities/conversation.entity';
import { MessageRole } from '../../../entities/message.entity';
import { callOpenAI, callOpenAIStream } from '../providers/openai.provider';
import { callLlmProviderHttp, callLlmProviderHttpStream } from '../providers/safe-request';
import { buildResponsesBody, forgetResponsesForTools, isToolsNeedResponsesError } from '../providers/openai-responses';

jest.mock('../providers/safe-request', () => ({
  ...jest.requireActual('../providers/safe-request'),
  callLlmProviderHttp: jest.fn(),
  callLlmProviderHttpStream: jest.fn(),
}));
const mockedCall = callLlmProviderHttp as jest.Mock;
const mockedStream = callLlmProviderHttpStream as jest.Mock;

/**
 * OpenAI's GPT 6.x models refuse function tools in Chat Completions (the
 * message below is OpenAI's own, read off the live API on 2026-12-28), so
 * every autonomous agent on gpt-6.3-astra or gpt-6.1-sol failed its first
 * step. The same call is made on the Responses API, which takes them.
 */
const REFUSAL =
  "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings.";

function refused(message = REFUSAL) {
  const err: any = new Error(`Request failed with status code 400: ${message}`);
  err.response = { status: 400, data: { error: { message, type: 'invalid_request_error' } } };
  return err;
}

function provider(type = LlmProviderType.OPENAI): LlmProvider {
  return Object.assign(new LlmProvider(), { id: 'p-1', organizationId: 'org-1', type, configuration: { apiKey: 'k' } });
}

const tool = { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } as any;
const conversation = { id: 'conv-1', context: {} } as unknown as Conversation;
const request = (model = 'gpt-6.3-astra') =>
  ({
    model,
    maxTokens: 300,
    temperature: 0.2,
    messages: [
      { role: MessageRole.SYSTEM, content: 'Be terse.' },
      { role: MessageRole.USER, content: 'Weather in Paris?' },
      { role: MessageRole.ASSISTANT, content: '', toolCalls: [{ id: 'call_1', name: 'get_weather', parameters: { city: 'Paris' } }] },
      { role: MessageRole.TOOL, content: '18C', toolCallId: 'call_1' },
    ],
  }) as any;

const responsesAnswer = (output: any[]) => ({
  data: { model: 'gpt-6.3-astra', status: 'completed', output, usage: { input_tokens: 46, output_tokens: 18, total_tokens: 64 } },
});

describe('OpenAI models that take tools only on the Responses API', () => {
  beforeEach(() => {
    forgetResponsesForTools();
    mockedCall.mockReset();
    mockedStream.mockReset();
  });

  it('recognises the refusal, and nothing else', () => {
    expect(isToolsNeedResponsesError(refused())).toBe(true);
    expect(isToolsNeedResponsesError(refused("Unsupported value: 'temperature' does not support 0.7 with this model."))).toBe(false);
    expect(isToolsNeedResponsesError(new Error('socket hang up'))).toBe(false);
  });

  it('makes the refused call again on /responses, and answers with its tool call', async () => {
    mockedCall
      .mockRejectedValueOnce(refused())
      .mockResolvedValueOnce(responsesAnswer([{ type: 'function_call', call_id: 'call_2', name: 'get_weather', arguments: '{"city":"Lyon"}' }]));
    const out = await callOpenAI(provider(), request(), conversation, [tool], Date.now(), (_p, i, o) => i + o);

    expect(mockedCall.mock.calls[0][0].url).toMatch(/\/chat\/completions$/);
    const second = mockedCall.mock.calls[1][0];
    expect(second.url).toBe('https://api.openai.com/v1/responses');
    expect(out.message.toolCalls).toEqual([{ id: 'call_2', name: 'get_weather', parameters: { city: 'Lyon' } }]);
    expect(out.message.finishReason).toBe('tool_calls');
    expect(out.usage).toEqual({ inputTokens: 46, outputTokens: 18, totalTokens: 64 });
    expect(out.cost).toBe(64);
  });

  it('goes straight to /responses for the next tool call of that model', async () => {
    mockedCall.mockRejectedValueOnce(refused()).mockResolvedValue(responsesAnswer([{ type: 'message', content: [{ type: 'output_text', text: 'Sunny.' }] }]));
    await callOpenAI(provider(), request(), conversation, [tool], Date.now(), () => 0);
    mockedCall.mockClear();
    const out = await callOpenAI(provider(), request(), conversation, [tool], Date.now(), () => 0);
    expect(mockedCall).toHaveBeenCalledTimes(1);
    expect(mockedCall.mock.calls[0][0].url).toMatch(/\/responses$/);
    expect(out.message.content).toBe('Sunny.');
  });

  it('a step without tools stays on Chat Completions', async () => {
    mockedCall.mockRejectedValueOnce(refused()).mockResolvedValue(responsesAnswer([]));
    await callOpenAI(provider(), request(), conversation, [tool], Date.now(), () => 0);
    mockedCall.mockReset().mockResolvedValue({
      data: { choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, model: 'm' },
    });
    await callOpenAI(provider(), request(), conversation, [], Date.now(), () => 0);
    expect(mockedCall.mock.calls[0][0].url).toMatch(/\/chat\/completions$/);
  });

  it('never retries a compatible vendor on /responses', async () => {
    mockedCall.mockRejectedValueOnce(refused());
    await expect(callOpenAI(provider(LlmProviderType.GROQ), request(), conversation, [tool], Date.now(), () => 0)).rejects.toThrow(/function tools conflict/);
    expect(mockedCall).toHaveBeenCalledTimes(1);
  });

  it('streams: the refused stream is answered from /responses and handed on', async () => {
    mockedStream.mockRejectedValueOnce(refused());
    mockedCall.mockResolvedValueOnce(responsesAnswer([{ type: 'message', content: [{ type: 'output_text', text: 'Sunny in Paris.' }] }]));
    const chunks: any[] = [];
    const out = await callOpenAIStream(provider(), request(), conversation, [tool], Date.now(), () => 0, (c) => chunks.push(c));
    expect(mockedCall.mock.calls[0][0].url).toMatch(/\/responses$/);
    expect(out.message.content).toBe('Sunny in Paris.');
    expect(chunks.some((c) => c.content === 'Sunny in Paris.')).toBe(true);
  });

  it('builds the Responses input from the conversation, without the sampling knobs these models refuse', () => {
    const body = buildResponsesBody(provider(), request(), conversation, [tool]);
    expect(body).toMatchObject({ model: 'gpt-6.3-astra', max_output_tokens: 300, store: false });
    expect(body).not.toHaveProperty('temperature');
    expect(body.input).toEqual([
      { role: 'system', content: 'Be terse.' },
      { role: 'user', content: 'Weather in Paris?' },
      { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '18C' },
    ]);
    expect(body.tools).toEqual([{ type: 'function', name: 'get_weather', description: 'Weather', parameters: tool.parameters }]);
  });
});
