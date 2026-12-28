import { AxiosRequestConfig, AxiosResponse } from 'axios';
import { LlmProvider, LlmProviderType } from '../../../entities/llm-provider.entity';
import { Conversation } from '../../../entities/conversation.entity';
import { MessageRole, ToolCall } from '../../../entities/message.entity';
import { Tool } from '../../../entities/tool.entity';
import type { ChatRequest, ChatResponse } from '../llm-providers.service';
import { callLlmProviderHttp, llmCallOptionsFor } from './safe-request';
import { requireModel } from '../model-errors';
import { toOpenAIContent } from '../content-parts';
import { openAiResponseFormat } from '../structured-output';
import { providerCallTimeout } from '../call-timeout';

/**
 * OpenAI's Responses API (`POST /v1/responses`), for the models that take
 * function tools there and not in Chat Completions.
 *
 * OpenAI's GPT 6.x models refuse any request to /v1/chat/completions that
 * carries function tools: "On this model, function tools conflict with the
 * default 'reasoning_effort' in Chat Completions. For reasoning across tool
 * turns, check whether /v1/responses supports your model and settings."
 * Checked against the live API on 2026-12-28 with gpt-6.3-astra and
 * gpt-6.1-sol: no reasoning_effort value avoids it in Chat Completions
 * ('none' and 'minimal' are refused as unsupported values, 'low' to
 * 'xhigh' conflict like the default), while the same request with tools
 * on /v1/responses answers with a function call, and a follow-up turn
 * carrying the function's output answers in text. Those models also
 * refuse `temperature` there ("not supported with this model"), so the
 * sampling knobs are left out of this path.
 *
 * So a tool call to OpenAI goes to Chat Completions as before; when OpenAI
 * answers with this refusal, the same call is made on the Responses API,
 * and the model is remembered so its next tool calls go there directly.
 * A workflow step without tools never sees any of this.
 */

/** Models (per API base) that took tools only on the Responses API. */
const RESPONSES_FOR_TOOLS = new Set<string>();

function modelKey(provider: LlmProvider, model: string): string {
  return `${provider.getApiUrl()}|${model}`;
}

/** Whether this call is one OpenAI takes with tools only on the Responses API. */
export function usesResponsesForTools(provider: LlmProvider, model: string, tools: Tool[]): boolean {
  if (provider.type !== LlmProviderType.OPENAI || tools.length === 0 || !model) return false;
  return RESPONSES_FOR_TOOLS.has(modelKey(provider, model));
}

/** Whether a failed Chat Completions call should be made again on the Responses API. */
export function shouldRetryOnResponses(provider: LlmProvider, tools: Tool[], err: any): boolean {
  return provider.type === LlmProviderType.OPENAI && tools.length > 0 && isToolsNeedResponsesError(err);
}

/**
 * OpenAI's refusal of function tools in Chat Completions for this model
 * (see above). Read off the vendor's message, the only place it is said.
 */
export function isToolsNeedResponsesError(err: any): boolean {
  if (err?.response?.status !== 400) return false;
  const message = String(err?.response?.data?.error?.message ?? err?.message ?? '');
  return /function tools conflict with/i.test(message) && /\/v1\/responses/i.test(message);
}

/** Remember that this model takes tools only on the Responses API. */
export function rememberResponsesForTools(provider: LlmProvider, model: string): void {
  RESPONSES_FOR_TOOLS.add(modelKey(provider, model));
}

/** For tests: forget what was learned. */
export function forgetResponsesForTools(): void {
  RESPONSES_FOR_TOOLS.clear();
}

/** A Chat Completions content value as Responses input content. */
function inputContent(content: string | Array<Record<string, any>>, role: string): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  const textType = role === MessageRole.ASSISTANT ? 'output_text' : 'input_text';
  return content.map((part) => {
    if (part.type === 'image_url') return { type: 'input_image', image_url: part.image_url?.url };
    if (part.type === 'file') return { type: 'input_file', filename: part.file?.filename, file_data: part.file?.file_data };
    return { type: textType, text: String(part.text ?? '') };
  });
}

/** The Responses request body for a chat request. */
export function buildResponsesBody(provider: LlmProvider, request: ChatRequest, conversation: Conversation, tools: Tool[]): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];
  for (const msg of request.messages) {
    const content = toOpenAIContent(msg.content, {});
    if (msg.role === MessageRole.TOOL || msg.toolCallId) {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output: typeof content === 'string' ? content : JSON.stringify(content),
      });
      continue;
    }
    const hasText = typeof content === 'string' ? content.length > 0 : content.length > 0;
    if (hasText || !(msg.toolCalls?.length > 0)) {
      input.push({ role: msg.role, content: inputContent(content as any, msg.role) });
    }
    for (const call of msg.toolCalls ?? []) {
      input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.parameters ?? {}) });
    }
  }

  const body: Record<string, unknown> = {
    model: requireModel(request, provider),
    input,
    // Nothing is kept on OpenAI's side: every turn is sent whole, as in Chat Completions.
    store: false,
  };
  const limit = request.maxTokens || conversation.context?.maxTokens;
  if (limit) body.max_output_tokens = limit;
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }));
  }
  const format = openAiResponseFormat(request, provider.type) as any;
  if (format?.json_schema) {
    body.text = { format: { type: 'json_schema', name: format.json_schema.name, schema: format.json_schema.schema, strict: format.json_schema.strict } };
  }
  return body;
}

/** A Responses API answer as a ChatResponse. */
export function parseResponsesAnswer(
  data: any,
  provider: LlmProvider,
  request: ChatRequest,
  conversation: Conversation,
  startTime: number,
  calculateProviderCost: (provider: LlmProvider, inputTokens: number, outputTokens: number) => number,
): ChatResponse {
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (item?.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text;
      }
    } else if (item?.type === 'function_call') {
      let parameters: Record<string, any> = {};
      try {
        parameters = item.arguments ? JSON.parse(item.arguments) : {};
      } catch {
        parameters = { __rawArguments: item.arguments, __parseError: true };
      }
      toolCalls.push({ id: item.call_id ?? item.id, name: item.name, parameters });
    }
  }
  const usage = data?.usage ?? {};
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  const finishReason = toolCalls.length > 0 ? 'tool_calls' : data?.status === 'incomplete' ? 'length' : 'stop';
  return {
    message: {
      role: MessageRole.ASSISTANT,
      content: text || (toolCalls.length > 0 ? null : ''),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      finishReason,
    } as any,
    usage: { inputTokens, outputTokens, totalTokens: usage.total_tokens ?? inputTokens + outputTokens },
    cost: calculateProviderCost(provider, inputTokens, outputTokens),
    model: data?.model ?? requireModel(request, provider),
    conversationId: conversation.id,
    messageId: '',
    responseTime: Date.now() - startTime,
  };
}

/** One call on the Responses API. */
export async function callOpenAIResponses(
  provider: LlmProvider,
  request: ChatRequest,
  conversation: Conversation,
  tools: Tool[],
  startTime: number,
  calculateProviderCost: (provider: LlmProvider, inputTokens: number, outputTokens: number) => number,
  headers: Record<string, string>,
): Promise<ChatResponse> {
  const config: AxiosRequestConfig = {
    method: 'POST',
    url: `${provider.getApiUrl()}/responses`,
    headers,
    data: buildResponsesBody(provider, request, conversation, tools),
    timeout: providerCallTimeout(provider, request),
    signal: request.signal,
  };
  const response: AxiosResponse = await callLlmProviderHttp(config, llmCallOptionsFor(provider));
  return parseResponsesAnswer(response.data, provider, request, conversation, startTime, calculateProviderCost);
}
