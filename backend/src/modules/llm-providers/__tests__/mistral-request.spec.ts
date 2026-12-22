import { Readable } from 'stream';
import { callOpenAI, callOpenAIStream } from '../providers/openai.provider';
import * as safeRequest from '../providers/safe-request';
import { CONTINUE_TURN, MISSING_TOOL_RESULT, orderForMistral } from '../providers/mistral-request';
import { extractUpstreamErrorMessage, safeErrorBody } from '../llm-providers.service';
import { LlmProviderType } from '../../../entities/llm-provider.entity';

/**
 * Mistral Large refused every step of an autonomous run with a bare
 * "Request failed with status code 400" (trial, 2026-12-22). Two faults:
 * the streamed error body was a stream object, so nobody could read
 * Mistral's reason; and the reason was the conversation's order, which
 * Mistral checks and the other compatible servers do not. The messages
 * below are the shapes api.mistral.ai answered 400 for, verified live.
 */
const call = (id: string, name = 'env_box_shell_exec') => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name, arguments: '{"command":"ls"}' } }],
});
const result = (id: string, content = 'a.txt') => ({ role: 'tool', tool_call_id: id, content });

describe('orderForMistral', () => {
  it('moves a note saved between a call and its result after the result', () => {
    const out = orderForMistral([
      { role: 'system', content: 's' },
      { role: 'user', content: 'fix issue 12' },
      call('abc'),
      { role: 'user', content: 'While you were working: a new comment' },
      result('abc'),
    ]);
    expect(out.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(out[3].tool_call_id).toBe('abc');
  });

  it('keeps several results of one turn together, in call order', () => {
    const turn = { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: { name: 'a', arguments: '{}' } }, { id: 'two', type: 'function', function: { name: 'b', arguments: '{}' } }] };
    const out = orderForMistral([{ role: 'user', content: 'go' }, turn, { role: 'system', content: 'note' }, result('two', '2'), result('one', '1')]);
    expect(out.map((m) => m.tool_call_id ?? m.role)).toEqual(['user', 'assistant', 'one', 'two', 'system']);
  });

  it('drops a result whose call the history tail cut off', () => {
    const out = orderForMistral([{ role: 'system', content: 's' }, result('gone'), { role: 'user', content: 'next' }]);
    expect(out.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('answers a call that has no recorded result', () => {
    const out = orderForMistral([{ role: 'user', content: 'go' }, call('lost'), { role: 'user', content: 'again' }]);
    expect(out[2]).toEqual({ role: 'tool', tool_call_id: 'lost', content: MISSING_TOOL_RESULT });
    expect(out[3]).toEqual({ role: 'user', content: 'again' });
  });

  it('drops an assistant message with neither content nor tool calls', () => {
    const out = orderForMistral([{ role: 'user', content: 'go' }, { role: 'assistant', content: '' }, { role: 'user', content: 'x' }]);
    expect(out.map((m) => m.role)).toEqual(['user', 'user']);
  });

  it('ends on a user turn when the conversation ends with an answer', () => {
    const out = orderForMistral([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'done' }]);
    expect(out[out.length - 1]).toEqual({ role: 'user', content: CONTINUE_TURN });
  });

  it('leaves an order Mistral accepts as it is', () => {
    const ok = [{ role: 'system', content: 's' }, { role: 'user', content: 'go' }, call('abc'), result('abc'), { role: 'system', content: 'note' }];
    expect(orderForMistral(ok)).toEqual(ok);
  });
});

describe('the Mistral request on the wire', () => {
  const conversation: any = { id: 'c1', context: {} };
  const provider = (type: LlmProviderType): any => ({
    type,
    getApiUrl: () => 'https://api.mistral.ai/v1',
    getAuthHeaders: () => ({ Authorization: 'Bearer k' }),
    configuration: { model: 'mistral-large-4' },
  });
  // What an autonomous step sends after a note landed mid-batch (agent-runtime-builders.ts shapes).
  const messages: any[] = [
    { role: 'system', content: 'You are an agent.' },
    { role: 'user', content: 'Fix issue 12' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'call1', name: 'env_box_shell_exec', parameters: { command: 'ls' } }] },
    { role: 'user', content: 'While you were working: new comment' },
    { role: 'tool', content: 'a.txt', toolCallId: 'call1' },
  ];
  afterEach(() => jest.restoreAllMocks());

  it('a streamed step sends the results right after their call', async () => {
    let sent: any;
    jest.spyOn(safeRequest, 'callLlmProviderHttpStream').mockImplementation(async (cfg: any) => {
      sent = cfg.data;
      return { data: Readable.from(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n']) } as any;
    });
    await callOpenAIStream(provider(LlmProviderType.MISTRAL), { messages } as any, conversation, [], Date.now(), () => 0, () => undefined);
    expect(sent.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
  });

  it('a plain call is repaired the same way', async () => {
    let sent: any;
    jest.spyOn(safeRequest, 'callLlmProviderHttp').mockImplementation(async (cfg: any) => {
      sent = cfg.data;
      return { data: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} } } as any;
    });
    await callOpenAI(provider(LlmProviderType.MISTRAL), { messages } as any, conversation, [], Date.now(), () => 0);
    expect(sent.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
  });

  it('other compatible vendors get the conversation as stored', async () => {
    let sent: any;
    jest.spyOn(safeRequest, 'callLlmProviderHttp').mockImplementation(async (cfg: any) => {
      sent = cfg.data;
      return { data: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} } } as any;
    });
    await callOpenAI(provider(LlmProviderType.GROQ), { messages } as any, conversation, [], Date.now(), () => 0);
    expect(sent.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'tool']);
  });
});

describe('a refused stream says why', () => {
  const mistral400 = {
    object: 'error',
    message: "Unexpected role 'tool' after role 'user': tool messages must come right after the assistant message that made the tool calls",
    type: 'invalid_request_message_order',
    code: '3230',
  };
  const refused = (body: string) => {
    const error: any = new Error('Request failed with status code 400');
    error.response = { status: 400, data: Readable.from([Buffer.from(body)]) };
    return error;
  };

  it('reads the body, parses it and adds the vendor message to the error', async () => {
    const error = refused(JSON.stringify(mistral400));
    await safeRequest.readStreamedErrorBody(error);
    expect(error.response.data).toEqual(mistral400);
    expect(error.message).toBe(`Request failed with status code 400: ${mistral400.message}`);
    expect(extractUpstreamErrorMessage(error)).toBe(mistral400.message);
    expect(safeErrorBody(error.response.data)).toContain('invalid_request_message_order');
  });

  it('keeps a body that is not JSON as text', async () => {
    const error = refused('upstream overloaded');
    await safeRequest.readStreamedErrorBody(error);
    expect(error.response.data).toBe('upstream overloaded');
    expect(error.message).toContain('upstream overloaded');
  });

  it('never puts an echoed key into the message', async () => {
    const error = refused(JSON.stringify({ error: { message: 'bad key sk-abcdefghijklmnopqrstuvwxyz123456' } }));
    await safeRequest.readStreamedErrorBody(error);
    expect(error.message).not.toContain('sk-abcdefghijklmnop');
    expect(error.message).toContain('[REDACTED]');
  });

  it('leaves an error whose body is already read alone', async () => {
    const error: any = new Error('Request failed with status code 401');
    error.response = { status: 401, data: { error: { message: 'no' } } };
    await safeRequest.readStreamedErrorBody(error);
    expect(error.message).toBe('Request failed with status code 401');
  });
});
