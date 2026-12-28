import { AxiosRequestConfig, AxiosResponse } from 'axios';
import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { Conversation } from '../../../entities/conversation.entity';
import { MessageRole, ToolCall } from '../../../entities/message.entity';
import { Tool } from '../../../entities/tool.entity';
import { ChatRequest, ChatResponse, StreamChunk } from '../llm-providers.service';
import { stepKindSignal } from '../dto/llm-providers.dto';
import { callLlmProviderHttp, callLlmProviderHttpStream, llmCallOptionsFor } from './safe-request';
import { requireModel } from '../model-errors';
import { toOpenAIContent } from '../content-parts';
import { providerProfile } from '../provider-profile';
import { customChatUrl } from './google.provider';
import { openAiResponseFormat } from '../structured-output';
import { orderForMistral } from './mistral-request';
import { replyText } from '../reply-text';
import { providerCallTimeout } from '../call-timeout';
import { callOpenAIResponses, rememberResponsesForTools, shouldRetryOnResponses, usesResponsesForTools } from './openai-responses';


/**
 * Headers a caller supplies in place of `provider.getAuthHeaders()`.
 *
 * `getAuthHeaders()` is synchronous, which is fine for every vendor whose
 * credential is a static token. Vertex AI is not one: it authenticates with
 * a one-hour OAuth access token minted from a service-account key, so its
 * adapter mints the token and hands the resulting headers in here rather
 * than duplicating the whole OpenAI body builder.
 */
export interface OpenAiAuthOverride {
  headers?: Record<string, string>;
}

/**
 * Handles OpenAI-compatible provider calls (OpenAI, Azure OpenAI, Mistral, xAI,
 * DeepSeek, Groq, Together, OpenRouter, and every OpenAI-compatible host in
 * docs/design/call-only-vendors.md).
 */

/**
 * The chat path under a provider's base.
 *
 * Almost every OpenAI-compatible vendor serves `/chat/completions`.
 * Writer does not: its documented endpoint is `POST <base>/chat`, with an
 * otherwise verbatim OpenAI body and response. That one difference is the
 * whole of its incompatibility, so it rides this path rather than a
 * duplicate provider module. Verified 2026-09-10, see
 * docs/design/call-only-vendors.md.
 */
/**
 * The request field that carries the output limit. OpenAI takes
 * `max_completion_tokens` and refuses `max_tokens` on its GPT-5 and o-series
 * models; the compatible vendors keep `max_tokens` (provider-profile.ts).
 */
export function outputLimitParam(provider: Pick<LlmProvider, 'type'>): string {
  return providerProfile(provider.type)?.outputLimitParam ?? 'max_tokens';
}

export function chatCompletionsUrl(provider: LlmProvider): string {
  const base = provider.getApiUrl();
  if (provider.type === LlmProviderType.WRITER) return `${base}/chat`;
  // Your own server's address may be its base or already the chat endpoint.
  if (provider.type === LlmProviderType.CUSTOM) return customChatUrl(base, 'openai');
  return `${base}/chat/completions`;
}

export async function callOpenAI(
  provider: LlmProvider,
  request: ChatRequest,
  conversation: Conversation,
  tools: Tool[],
  startTime: number,
  calculateProviderCost: (provider: LlmProvider, inputTokens: number, outputTokens: number) => number,
  auth?: OpenAiAuthOverride,
): Promise<ChatResponse> {
  const headers = auth?.headers ?? provider.getAuthHeaders();

  // Prepare OpenAI request
  const openaiRequest: Record<string, unknown> = {
    model: requireModel(request, provider),
    messages: request.messages.map(msg => {
      const openaiMsg: Record<string, unknown> = {
        role: msg.role,
        content: toOpenAIContent(msg.content, { inlineImagesOnly: providerProfile(provider.type)?.inlineImagesOnly }),
      };

      if (msg.toolCalls?.length > 0) {
        openaiMsg.tool_calls = msg.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.parameters),
          },
        }));
      }

      if (msg.toolCallId) {
        openaiMsg.tool_call_id = msg.toolCallId;
      }

      return openaiMsg;
    }),
    [outputLimitParam(provider)]: request.maxTokens || conversation.context?.maxTokens,
    temperature: request.temperature ?? conversation.context?.temperature,
    top_p: request.topP ?? conversation.context?.topP,
    frequency_penalty: request.frequencyPenalty ?? conversation.context?.frequencyPenalty,
    presence_penalty: request.presencePenalty ?? conversation.context?.presencePenalty,
    stop: request.stopSequences || conversation.context?.stopSequences,
    stream: request.stream || false,
  };

  // Mistral refuses an order the other compatible servers take (mistral-request.ts).
  if (provider.type === LlmProviderType.MISTRAL) openaiRequest.messages = orderForMistral(openaiRequest.messages as Array<Record<string, any>>);
  // Add tools if available
  if (tools.length > 0) {
    openaiRequest.tools = tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }

  // A reply in a JSON schema, where the API takes one (structured-output.ts).
  const responseFormat = openAiResponseFormat(request, provider.type);
  if (responseFormat) openaiRequest.response_format = responseFormat;

  // A model that takes tools only on the Responses API (openai-responses.ts).
  const model = openaiRequest.model as string;
  if (usesResponsesForTools(provider, model, tools)) {
    return callOpenAIResponses(provider, request, conversation, tools, startTime, calculateProviderCost, headers);
  }

  const config: AxiosRequestConfig = {
    method: 'POST',
    url: chatCompletionsUrl(provider),
    headers,
    data: openaiRequest,
    timeout: providerCallTimeout(provider, request),
    // Propagate the caller's cancellation context down to the
    // socket so a disconnected client doesn't leave the provider
    // call hanging for the full 30s timeout.
    signal: request.signal,
  };

  // llmCallOptionsFor: Ollama providers may target private URLs when
  // OLLAMA_ALLOW_PRIVATE_URLS=true (self-hosted); every other type
  // always gets the full SSRF gate.
  let response: AxiosResponse;
  try {
    response = await callLlmProviderHttp(config, llmCallOptionsFor(provider));
  } catch (err) {
    if (!shouldRetryOnResponses(provider, tools, err)) throw err;
    rememberResponsesForTools(provider, model);
    return callOpenAIResponses(provider, request, conversation, tools, startTime, calculateProviderCost, headers);
  }
  const responseTime = Date.now() - startTime;

  const choice = response.data.choices[0];
  // A server that reports no usage (some self-hosted ones) counts as zero, not a crash.
  const usage = response.data.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  const cost = calculateProviderCost(provider, usage.prompt_tokens, usage.completion_tokens);

  // Process tool calls. OpenAI occasionally emits malformed JSON for
  // arguments (truncated outputs, unescaped quotes from the model); a
  // raw JSON.parse would crash the entire request and leak a stack
  // trace. Fall back to an empty object and surface the raw text so
  // the caller can decide how to handle it.
  let toolCalls: ToolCall[] = [];
  if (choice.message.tool_calls) {
    toolCalls = choice.message.tool_calls.map(
      (tc: { id: string; function: { name: string; arguments: string } }) => {
        let parameters: Record<string, any> = {};
        try {
          parameters = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parameters = { __rawArguments: tc.function.arguments, __parseError: true };
        }
        return {
          id: tc.id,
          name: tc.function.name,
          parameters,
        };
      },
    );
  }

  return {
    message: {
      role: MessageRole.ASSISTANT,
      // A list of chunks (Mistral) is read as its text (reply-text.ts);
      // a tool-call turn with no text keeps its null.
      content: choice.message.content == null ? choice.message.content : replyText(choice.message.content),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      finishReason: choice.finish_reason,
    },
    usage: {
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens,
    },
    cost,
    model: response.data.model,
    conversationId: conversation.id,
    messageId: '',
    responseTime,
  };
}

/**
 * Build the common OpenAI request body shared by both the
 * non-streaming and streaming paths.
 */
function buildOpenAIRequestBody(
  provider: LlmProvider,
  request: ChatRequest,
  conversation: Conversation,
  tools: Tool[],
  stream: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: requireModel(request, provider),
    messages: request.messages.map(msg => {
      const openaiMsg: Record<string, unknown> = {
        role: msg.role,
        content: toOpenAIContent(msg.content, { inlineImagesOnly: providerProfile(provider.type)?.inlineImagesOnly }),
      };

      if (msg.toolCalls?.length > 0) {
        openaiMsg.tool_calls = msg.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.parameters),
          },
        }));
      }

      if (msg.toolCallId) {
        openaiMsg.tool_call_id = msg.toolCallId;
      }

      return openaiMsg;
    }),
    [outputLimitParam(provider)]: request.maxTokens || conversation.context?.maxTokens,
    temperature: request.temperature ?? conversation.context?.temperature,
    top_p: request.topP ?? conversation.context?.topP,
    frequency_penalty: request.frequencyPenalty ?? conversation.context?.frequencyPenalty,
    presence_penalty: request.presencePenalty ?? conversation.context?.presencePenalty,
    stop: request.stopSequences || conversation.context?.stopSequences,
    stream,
  };

  // Mistral refuses an order the other compatible servers take (mistral-request.ts).
  if (provider.type === LlmProviderType.MISTRAL) body.messages = orderForMistral(body.messages as Array<Record<string, any>>);
  if (stream) {
    // Request usage stats in the final stream chunk so we can
    // calculate cost without a second API call.
    body.stream_options = { include_usage: true };
  }

  if (tools.length > 0) {
    body.tools = tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }

  return body;
}

/**
 * Streaming OpenAI-compatible provider call. Parses the SSE
 * response line-by-line, emitting `onChunk` for each content
 * delta, and returns the full accumulated ChatResponse.
 */
export async function callOpenAIStream(
  provider: LlmProvider,
  request: ChatRequest,
  conversation: Conversation,
  tools: Tool[],
  startTime: number,
  calculateProviderCost: (provider: LlmProvider, inputTokens: number, outputTokens: number) => number,
  onChunk: (chunk: StreamChunk) => void,
  auth?: OpenAiAuthOverride,
): Promise<ChatResponse> {
  const headers = auth?.headers ?? provider.getAuthHeaders();

  const openaiRequest = buildOpenAIRequestBody(provider, request, conversation, tools, true);

  // A model that takes tools only on the Responses API (openai-responses.ts):
  // answered there in one piece, then handed on as if streamed.
  const model = openaiRequest.model as string;
  const viaResponses = async (): Promise<ChatResponse> => {
    const answer = await callOpenAIResponses(provider, request, conversation, tools, startTime, calculateProviderCost, headers);
    stepKindSignal(onChunk).decide(answer.message.toolCalls?.length ? 'tool' : 'text');
    if (answer.message.content) onChunk({ content: answer.message.content as string });
    return answer;
  };
  if (usesResponsesForTools(provider, model, tools)) return viaResponses();

  const config: AxiosRequestConfig = {
    method: 'POST',
    url: chatCompletionsUrl(provider),
    headers,
    data: openaiRequest,
    timeout: provider.configuration.timeout || 30000,
    signal: request.signal,
  };

  let response: AxiosResponse;
  try {
    response = await callLlmProviderHttpStream(config, llmCallOptionsFor(provider));
  } catch (err) {
    if (!shouldRetryOnResponses(provider, tools, err)) throw err;
    rememberResponsesForTools(provider, model);
    return viaResponses();
  }

  // Parse SSE stream
  let contentAccumulator = '';
  let finishReason = '';
  let modelName = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  const toolCallAccumulator: Map<number, { id: string; name: string; arguments: string }> = new Map();

  // Whether this reply is an answer or a tool step, reported once that
  // is certain. Chat completions can stream content and THEN tool_calls
  // in one message, and some compatible servers (Ollama among them)
  // report finish_reason "stop" on a reply that did call tools, so the
  // text verdict waits for the end of the stream and is read off what
  // was actually accumulated. The one earlier certainty: a request that
  // offered no tools cannot get a tool call back.
  const stepKind = stepKindSignal(onChunk);
  if (tools.length === 0) stepKind.decide('text');

  return new Promise<ChatResponse>((resolve, reject) => {
    let buffer = '';

    const stream = response.data as NodeJS.ReadableStream;

    stream.on('data', (rawChunk: Buffer) => {
      buffer += rawChunk.toString();

      // Process complete SSE lines
      const lines = buffer.split('\n');
      // Keep the last (possibly incomplete) line in the buffer
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        const jsonStr = trimmed.slice(6); // remove 'data: '
        if (jsonStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(jsonStr);

          if (parsed.model) {
            modelName = parsed.model;
          }

          // Usage stats arrive in the final chunk (stream_options.include_usage)
          if (parsed.usage) {
            promptTokens = parsed.usage.prompt_tokens || 0;
            completionTokens = parsed.usage.completion_tokens || 0;
            totalTokens = parsed.usage.total_tokens || (promptTokens + completionTokens);
          }

          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          // A delta's content can be a list of chunks (Mistral's
          // reasoning models): only its text is the reply (reply-text.ts).
          const piece = delta.content ? replyText(delta.content) : '';
          if (piece) {
            contentAccumulator += piece;
            onChunk({ content: piece });
          }

          // Tool call deltas
          if (Array.isArray(delta.tool_calls)) {
            if (delta.tool_calls.length > 0) stepKind.decide('tool');
            for (const tc of delta.tool_calls) {
              const index = tc.index ?? 0;
              if (!toolCallAccumulator.has(index)) {
                toolCallAccumulator.set(index, { id: tc.id || '', name: tc.function?.name || '', arguments: '' });
              }
              const entry = toolCallAccumulator.get(index)!;
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name = tc.function.name;
              if (tc.function?.arguments) entry.arguments += tc.function.arguments;
            }
          }

          // Finish reason
          if (parsed.choices?.[0]?.finish_reason) {
            finishReason = parsed.choices[0].finish_reason;
          }
        } catch {
          // Malformed JSON line — skip
        }
      }
    });

    stream.on('end', () => {
      // The stream is over, so what it accumulated is what the runtime
      // will act on: tool calls make it a tool step, none a plain answer.
      stepKind.decide(toolCallAccumulator.size > 0 ? 'tool' : 'text');
      const responseTime = Date.now() - startTime;

      // Build tool calls from accumulated data
      let toolCalls: ToolCall[] = [];
      if (toolCallAccumulator.size > 0) {
        toolCalls = Array.from(toolCallAccumulator.values()).map(tc => {
          let parameters: Record<string, any> = {};
          try {
            parameters = tc.arguments ? JSON.parse(tc.arguments) : {};
          } catch {
            parameters = { __rawArguments: tc.arguments, __parseError: true };
          }
          return { id: tc.id, name: tc.name, parameters };
        });
      }

      const cost = calculateProviderCost(provider, promptTokens, completionTokens);

      resolve({
        message: {
          role: MessageRole.ASSISTANT,
          content: contentAccumulator || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          finishReason,
        },
        usage: {
          inputTokens: promptTokens,
          outputTokens: completionTokens,
          totalTokens,
        },
        cost,
        model: modelName || requireModel(request, provider),
        conversationId: conversation.id,
        messageId: '',
        responseTime,
      });
    });

    stream.on('error', (err: Error) => {
      reject(err);
    });
  });
}
