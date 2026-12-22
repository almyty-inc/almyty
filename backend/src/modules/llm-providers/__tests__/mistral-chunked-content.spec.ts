import { Readable } from 'stream';
import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { Conversation } from '../../../entities/conversation.entity';
import { MessageRole } from '../../../entities/message.entity';
import { callOpenAI, callOpenAIStream } from '../providers/openai.provider';
import { callLlmProviderHttp, callLlmProviderHttpStream } from '../providers/safe-request';
import { replyText } from '../reply-text';
import { LLM_CALL_CEILING_MS, PROVIDER_DEFAULT_TIMEOUT_MS, providerCallTimeout } from '../call-timeout';

jest.mock('../providers/safe-request', () => ({
  ...jest.requireActual('../providers/safe-request'),
  callLlmProviderHttp: jest.fn(),
  callLlmProviderHttpStream: jest.fn(),
}));
const mockedCall = callLlmProviderHttp as jest.Mock;
const mockedStream = callLlmProviderHttpStream as jest.Mock;

/**
 * Mistral's reasoning models ("Mistral AI" provider, mistral-large-4 on the
 * chat-completions path) answer with `content` as a list of chunks, a
 * thinking chunk first. Every caller read it as a string: the answer
 * check failed every time with "raw.trim is not a function".
 */
const MISTRAL_CONTENT = [
  { type: 'thinking', thinking: [{ type: 'text', text: 'The user wants a verdict. Let me check each claim.' }] },
  { type: 'text', text: '{"verdict":"pass",' },
  { type: 'text', text: '"failures":[]}' },
];

function mistral(configuration: Record<string, unknown> = {}): LlmProvider {
  return Object.assign(new LlmProvider(), {
    id: 'p-mistral',
    organizationId: 'org-1',
    type: LlmProviderType.MISTRAL,
    configuration: { apiKey: 'k', ...configuration },
  });
}

const conversation = { id: 'c-1', context: {} } as unknown as Conversation;

describe('a reply whose content is a list of chunks', () => {
  it('reads the text chunks and leaves the thinking out', () => {
    expect(replyText(MISTRAL_CONTENT)).toBe('{"verdict":"pass","failures":[]}');
    expect(replyText('plain')).toBe('plain');
    expect(replyText(null)).toBe('');
    expect(replyText(undefined)).toBe('');
    expect(replyText([{ type: 'output_text', text: 'a' }, 'b', { text: 'c' }, { type: 'image_url', image_url: 'x' }])).toBe('abc');
    expect(replyText({ type: 'text', text: 'one part' })).toBe('one part');
  });

  it('is a string on the response of a Mistral call', async () => {
    mockedCall.mockReset().mockResolvedValue({
      data: {
        choices: [{ message: { role: 'assistant', content: MISTRAL_CONTENT }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        model: 'mistral-large-4',
      },
    });
    const response = await callOpenAI(
      mistral(),
      { model: 'mistral-large-4', messages: [{ role: MessageRole.USER, content: 'hi' }] } as any,
      conversation,
      [],
      Date.now(),
      () => 0,
    );
    expect(response.message.content).toBe('{"verdict":"pass","failures":[]}');
  });

  it('keeps a tool-call turn with no text as it was', async () => {
    mockedCall.mockReset().mockResolvedValue({
      data: {
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    });
    const response = await callOpenAI(mistral(), { model: 'm', messages: [] } as any, conversation, [], Date.now(), () => 0);
    expect(response.message.content).toBeNull();
    expect(response.message.toolCalls).toHaveLength(1);
  });

  it('is text in a streamed reply too, chunk by chunk', async () => {
    const events = [
      { model: 'mistral-large-4', choices: [{ delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'hmm' }] }] } }] },
      { choices: [{ delta: { content: [{ type: 'text', text: 'Hello ' }] } }] },
      { choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
    ];
    mockedStream.mockReset().mockResolvedValue({
      data: Readable.from([...events.map((e) => `data: ${JSON.stringify(e)}\n\n`), 'data: [DONE]\n\n']),
    });
    const chunks: string[] = [];
    const response = await callOpenAIStream(
      mistral(),
      { model: 'mistral-large-4', messages: [{ role: MessageRole.USER, content: 'hi' }] } as any,
      conversation,
      [],
      Date.now(),
      () => 0,
      (chunk) => {
        if (chunk.content !== undefined) chunks.push(chunk.content);
      },
    );
    expect(response.message.content).toBe('Hello world');
    expect(chunks).toEqual(['Hello ', 'world']);
  });
});

/**
 * A call that is not streamed hears nothing from the provider until the
 * whole reply is written, so the connection's 30s timeout cut checkers off
 * on a week of hourly forecasts while the run's own streamed steps went
 * through. Such a call may ask for longer, up to the runner's ceiling.
 */
describe('the timeout of a call that is not streamed', () => {
  it("is the provider's own unless the call asks for longer, never past the ceiling", () => {
    expect(providerCallTimeout(mistral())).toBe(PROVIDER_DEFAULT_TIMEOUT_MS);
    expect(providerCallTimeout(mistral({ timeout: 45_000 }))).toBe(45_000);
    expect(providerCallTimeout(mistral(), { timeoutMs: LLM_CALL_CEILING_MS })).toBe(LLM_CALL_CEILING_MS);
    expect(providerCallTimeout(mistral(), { timeoutMs: 10 * LLM_CALL_CEILING_MS })).toBe(LLM_CALL_CEILING_MS);
    // Never shorter than the connection's own.
    expect(providerCallTimeout(mistral({ timeout: 90_000 }), { timeoutMs: 10_000 })).toBe(90_000);
  });

  it('is what the HTTP call is given', async () => {
    mockedCall.mockReset().mockResolvedValue({
      data: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    });
    await callOpenAI(mistral(), { model: 'm', messages: [], timeoutMs: LLM_CALL_CEILING_MS } as any, conversation, [], Date.now(), () => 0);
    expect(mockedCall.mock.calls[0][0].timeout).toBe(LLM_CALL_CEILING_MS);
    expect(mockedCall.mock.calls[0][0].data).not.toHaveProperty('timeoutMs');

    mockedCall.mockClear();
    await callOpenAI(mistral(), { model: 'm', messages: [] } as any, conversation, [], Date.now(), () => 0);
    expect(mockedCall.mock.calls[0][0].timeout).toBe(PROVIDER_DEFAULT_TIMEOUT_MS);
  });
});
