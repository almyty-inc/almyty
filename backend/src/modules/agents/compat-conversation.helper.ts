import { Agent } from '../../entities/agent.entity';

/**
 * What a `/v1` chat request actually has to become before an agent can read it.
 *
 * Both compat routes are stateless in the same way the upstream APIs are: the
 * `messages` array IS the conversation, resent in full on every turn. The agent
 * engine, by contrast, takes a flat `input` object and an `llm_call` node renders
 * exactly one system and one user message out of prompt templates. Every stock
 * template binds `{{input.message}}`.
 *
 * So `input.message` is the only channel that reliably reaches a model, and
 * putting just the last user line in it drops the rest of the conversation --
 * silently, with the right shape and a plausible-looking answer. That is why the
 * transcript is rendered into `message` rather than parked in a sibling field
 * that nothing reads: a fix that depended on every agent re-binding its prompt
 * would leave every agent that exists today amnesiac.
 *
 * A single-turn request renders byte-for-byte as it did before, so nothing that
 * worked changes.
 */

/** A message as either compat protocol hands it over. */
export interface CompatMessage {
  role: string;
  content: unknown;
  name?: string;
}

/**
 * Content down to text. Both protocols allow an array of typed parts where a
 * string is also legal; a raw array reaching a prompt template renders as
 * `[object Object]`, so flatten it here instead.
 */
export function flattenContent(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        // A non-text part (an image, an input_audio) has no text form. Name it
        // rather than dropping it, so a model that cannot see it is at least
        // told something was there.
        if (part && typeof part.type === 'string') return `[${part.type}]`;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object') return JSON.stringify(content);
  return String(content);
}

export interface RenderedConversation {
  /** What `{{input.message}}` binds to: the whole conversation when there is one. */
  message: string;
  /** The final user turn alone, for a prompt template that deliberately wants only it. */
  latestMessage: string;
  /** The client's system instruction, kept separately as well as folded into `message`. */
  systemPrompt: string;
  /** True when `message` is a rendered transcript rather than a single turn verbatim. */
  isTranscript: boolean;
  /** Length of the client's system instruction, kept or not (0 when it sent none). */
  clientSystemChars: number;
}

const TRANSCRIPT_ROLE_LABEL: Record<string, string> = {
  system: 'system',
  user: 'user',
  assistant: 'assistant',
  tool: 'tool result',
  function: 'tool result',
};

/**
 * Render a stateless `messages` array into the one string an agent prompt reads.
 *
 * `system` is the Anthropic top-level system field; OpenAI system-role messages
 * are collected into the same place, so one mechanism covers both.
 */
export function renderConversation(
  messages: CompatMessage[] | undefined,
  system?: string,
  options: { dropSystem?: boolean } = {},
): RenderedConversation {
  const all = Array.isArray(messages) ? messages : [];

  const systemParts = [
    ...(system ? [system] : []),
    ...all.filter((m) => m?.role === 'system' || m?.role === 'developer').map((m) => flattenContent(m.content)),
  ].filter((s) => s.trim().length > 0);
  const clientSystemChars = systemParts.reduce((n, s) => n + s.length, 0);
  // See KEEP_CLIENT_SYSTEM_HEADER: a harness's system prompt describes the
  // harness, not the agent, and is set aside unless the caller asks.
  const systemPrompt = options.dropSystem ? '' : systemParts.join('\n\n');

  const turns = all.filter((m) => m?.role !== 'system' && m?.role !== 'developer');
  const lastUser = [...turns].reverse().find((m) => m?.role === 'user');
  const latestMessage = flattenContent(lastUser?.content);

  // One turn and no system instruction is the single-shot case every existing
  // caller and every existing test exercises. Hand it over unchanged.
  if (!systemPrompt && turns.length <= 1) {
    return {
      message: flattenContent(turns[0]?.content),
      latestMessage,
      systemPrompt: '',
      isTranscript: false,
      clientSystemChars,
    };
  }

  const blocks: string[] = [];
  if (systemPrompt) blocks.push(`[system]\n${systemPrompt}`);
  for (const turn of turns) {
    const label = TRANSCRIPT_ROLE_LABEL[turn.role] ?? turn.role;
    blocks.push(`[${label}]\n${flattenContent(turn.content)}`);
  }

  return {
    message: blocks.join('\n\n'),
    latestMessage,
    systemPrompt,
    isTranscript: true,
    clientSystemChars,
  };
}

/**
 * The output-token ceiling an OpenAI request asked for.
 *
 * OpenAI deprecated `max_tokens` for `max_completion_tokens`, and current
 * SDK examples and the reasoning models only send the new name, so reading
 * `max_tokens` alone silently dropped the cap for exactly the callers
 * following the current docs. The new name wins when both are sent, as it
 * does upstream.
 */
export function requestedMaxTokens(body: any): number | undefined {
  if (typeof body?.max_completion_tokens === 'number') return body.max_completion_tokens;
  if (typeof body?.max_tokens === 'number') return body.max_tokens;
  return undefined;
}
/** Per-request sampling a compat caller asked for. */
export interface SamplingOverrides {
  temperature?: number;
  maxTokens?: number;
}

/**
 * The caller's sampling, applied to a throwaway copy of the agent.
 *
 * `temperature` and `max_tokens` are read off an `llm_call` node's own config
 * and off `modelConfig`; there is no per-request override channel on the engine.
 * Rather than accept the fields and drop them -- the failure a caller cannot
 * see, because the answer still looks fine -- this hands the engine an agent
 * object that carries the requested values. Nothing here is persisted: the copy
 * lives for the length of one request and the stored agent is untouched.
 *
 * Only `llm_call` nodes are rewritten. A caller asking for temperature 0 means
 * the answer, not an internal context-extraction step.
 */
export function withSamplingOverrides<T extends Agent>(agent: T, overrides: SamplingOverrides): T {
  const { temperature, maxTokens } = overrides;
  if (temperature === undefined && maxTokens === undefined) return agent;

  const patch: Record<string, any> = {};
  if (temperature !== undefined) patch.temperature = temperature;
  if (maxTokens !== undefined) patch.maxTokens = maxTokens;

  const nodes = agent.pipeline?.nodes;
  // Keep the prototype: the copy stands in for an Agent entity for the length
  // of the run, and a plain-object spread would quietly drop its methods.
  const clone: any = Object.assign(Object.create(Object.getPrototypeOf(agent)), agent, {
    modelConfig: { ...(agent.modelConfig ?? {}), ...patch },
  });

  if (Array.isArray(nodes)) {
    clone.pipeline = {
      ...agent.pipeline,
      nodes: nodes.map((node) => {
        if (node?.type !== 'llm_call') return node;
        // The node executor reads `data || config`, so patch whichever one is
        // actually in effect or the override lands on the ignored half.
        return node.data
          ? { ...node, data: { ...node.data, ...patch } }
          : { ...node, config: { ...(node.config ?? {}), ...patch } };
      }),
    };
  }

  return clone as T;
}

/** A request field this endpoint will not silently ignore. */
export interface UnsupportedField {
  param: string;
  message: string;
}

/**
 * The response header that says how many client-declared tools a request
 * carried and this endpoint ignored. A coding harness (Claude Code, OpenCode,
 * Pi) sends its own tools with every request; pointed at an almyty agent,
 * the agent runs its own tools instead, so the harness's are set aside and
 * this header says so. Never a tool call back for one of them.
 */
export const CLIENT_TOOLS_IGNORED_HEADER = 'x-almyty-client-tools-ignored';

/**
 * How many client-declared tools (and legacy functions) the request carried.
 * They are ignored: an almyty agent runs its own tools and returns the
 * finished answer, so there is no turn at which one could be handed back.
 */
export function clientToolsIgnored(body: any): number {
  if (!body || typeof body !== 'object') return 0;
  const tools = Array.isArray(body.tools) ? body.tools.length : 0;
  const functions = Array.isArray(body.functions) ? body.functions.length : 0;
  return tools + functions;
}

/**
 * The OpenAI request fields this endpoint cannot honour, refused by name.
 *
 * Client-declared tools are not among them: a coding harness sends its own
 * tools on every request, and refusing them made an almyty agent unusable
 * from one. They are ignored instead (with `tools`, `functions`,
 * `tool_choice`, `function_call` and `parallel_tool_calls`), and the
 * response says how many through CLIENT_TOOLS_IGNORED_HEADER. Reasoning
 * knobs (`reasoning_effort`, `reasoning`) are ignored too: which model runs
 * each step, and how, is decided by the agent.
 *
 * What stays refused changes the answer or the response shape in a way the
 * caller could not detect, so it is refused rather than dropped.
 *
 * `temperature` and `max_tokens` are deliberately absent: those are honoured,
 * via `withSamplingOverrides`. So are the OpenAI defaults a client library sends
 * on every request without being asked to (`n: 1`, `top_p: 1`, zero penalties) --
 * refusing those would reject requests whose behaviour is in fact exactly right.
 */
export function unsupportedOpenAIField(body: any): UnsupportedField | null {
  if (!body || typeof body !== 'object') return null;

  if (body.response_format !== undefined) {
    const type = body.response_format?.type;
    if (type !== undefined && type !== 'text') {
      return {
        param: 'response_format',
        message:
          `response_format "${type}" is not supported. An agent's output shape is decided by the agent, not per request, ` +
          'so accepting this would return prose to a caller expecting parseable structure. Build the shape into the agent.',
      };
    }
  }

  if (body.n !== undefined && body.n !== 1) {
    return {
      param: 'n',
      message: 'n must be 1. An agent run produces one answer, so a larger n would return fewer choices than you asked for.',
    };
  }

  if (body.top_p !== undefined && body.top_p !== 1) {
    return {
      param: 'top_p',
      message: 'top_p is not supported. The agent execution path takes temperature and max_tokens per request, but not top_p.',
    };
  }

  if (body.frequency_penalty) {
    return { param: 'frequency_penalty', message: 'frequency_penalty is not supported by this endpoint.' };
  }
  if (body.presence_penalty) {
    return { param: 'presence_penalty', message: 'presence_penalty is not supported by this endpoint.' };
  }

  if (body.stop !== undefined && (Array.isArray(body.stop) ? body.stop.length > 0 : body.stop !== null)) {
    return {
      param: 'stop',
      message: 'stop sequences are not supported by this endpoint. The agent returns its run output whole.',
    };
  }

  if (body.seed !== undefined && body.seed !== null) {
    return { param: 'seed', message: 'seed is not supported by this endpoint; runs are not reproducible from a seed.' };
  }

  if (body.logprobs) {
    return { param: 'logprobs', message: 'logprobs are not supported by this endpoint.' };
  }
  if (body.top_logprobs !== undefined && body.top_logprobs !== null) {
    return { param: 'top_logprobs', message: 'top_logprobs are not supported by this endpoint.' };
  }

  return null;
}

/**
 * The Anthropic Messages request fields this endpoint cannot honour, refused
 * by name for the same reason as unsupportedOpenAIField: accepted and
 * dropped, each would hand the caller a different answer than it asked for
 * with nothing to debug.
 *
 * `max_tokens`, `temperature` and `system` are honoured. `metadata` changes
 * nothing and is accepted. Client-declared `tools` and `tool_choice` are
 * ignored (the agent runs its own tools; CLIENT_TOOLS_IGNORED_HEADER says how
 * many were set aside), and so is `thinking`: Claude Code sends it on every
 * request, and which model runs each step, and how, is the agent's to decide.
 * The Anthropic SDK sends no sampling defaults of its own, so any `top_p` or
 * `top_k` present was asked for.
 */
export function unsupportedAnthropicField(body: any): UnsupportedField | null {
  if (!body || typeof body !== 'object') return null;

  if (body.top_p !== undefined && body.top_p !== null) {
    return {
      param: 'top_p',
      message: 'top_p is not supported. The agent execution path takes temperature and max_tokens per request, but not top_p.',
    };
  }
  if (body.top_k !== undefined && body.top_k !== null) {
    return { param: 'top_k', message: 'top_k is not supported by this endpoint.' };
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    return { param: 'stop_sequences', message: 'stop_sequences are not supported by this endpoint. The agent returns its run output whole.' };
  }
  return null;
}

/**
 * Opt-in request header: fold the client's own system prompt into the
 * agent run after all (`1` or `true`).
 *
 * By default a compat request to an almyty agent sets the client's system
 * prompt aside. A coding harness (Claude Code, OpenCode, Pi) sends a long
 * one describing its own tools and conventions; the agent runs its own
 * tools instead (CLIENT_TOOLS_IGNORED_HEADER), so that prompt only
 * misleads the agent and costs tokens on every call (about 11k tokens a
 * request from OpenCode: 16k against 4.9k for the same question). The
 * agent's own instructions are what it follows. A caller whose system
 * prompt is meant for the agent sends this header.
 */
export const KEEP_CLIENT_SYSTEM_HEADER = 'x-almyty-keep-client-system';

/** Whether the request asked to keep its system prompt (KEEP_CLIENT_SYSTEM_HEADER). */
export function keepsClientSystem(headers: Record<string, unknown> | undefined): boolean {
  const raw = headers?.[KEEP_CLIENT_SYSTEM_HEADER];
  const value = (Array.isArray(raw) ? raw[0] : raw);
  return typeof value === 'string' && /^(1|true|yes)$/i.test(value.trim());
}

/** Known clients by User-Agent, most specific first. */
const KNOWN_CLIENTS: Array<[RegExp, string]> = [
  [/claude-cli|claude-code|claude code/i, 'Claude Code'],
  [/opencode/i, 'OpenCode'],
  [/pi-coding-agent|(^|[\s/(])pi\/\d/i, 'Pi'],
  [/codex/i, 'Codex'],
  [/cursor/i, 'Cursor'],
  [/continue/i, 'Continue'],
  [/cline/i, 'Cline'],
  [/aider/i, 'Aider'],
  [/goose/i, 'Goose'],
  [/zed\//i, 'Zed'],
  [/langchain/i, 'LangChain'],
  [/litellm/i, 'LiteLLM'],
  [/^anthropic\/|anthropic-sdk|anthropic\/(python|js)/i, 'Anthropic SDK'],
  [/^openai\/|openai-python|openai\/(python|js)/i, 'OpenAI SDK'],
  [/^curl\//i, 'curl'],
];

export interface CompatClient {
  /** A readable name: "OpenCode", "Claude Code", or the User-Agent's first product token. */
  name: string;
  /** The User-Agent as sent, cut to 200 characters. */
  userAgent: string;
}

/** Who sent a compat request, from its User-Agent; null when it sent none. */
export function compatClientOf(userAgent: unknown): CompatClient | null {
  const ua = (Array.isArray(userAgent) ? userAgent[0] : userAgent);
  if (typeof ua !== 'string' || !ua.trim()) return null;
  const trimmed = ua.trim().slice(0, 200);
  const known = KNOWN_CLIENTS.find(([pattern]) => pattern.test(trimmed));
  const name = known ? known[1] : trimmed.split(/[\s/]/)[0].slice(0, 40) || 'Unknown client';
  return { name, userAgent: trimmed };
}

/**
 * What a compat run records about its caller, in the run's metadata: the
 * client, and what happened to its system prompt (`dropped` by default,
 * `kept` with KEEP_CLIENT_SYSTEM_HEADER), so a run page can say where it
 * came from and why the harness's prompt is not in its input.
 */
export function compatRunMetadata(
  headers: Record<string, unknown> | undefined,
  conversation: Pick<RenderedConversation, 'clientSystemChars' | 'latestMessage'>,
): Record<string, any> {
  const client = compatClientOf(headers?.['user-agent']);
  return {
    ...(client ? { client } : {}),
    ...(conversation.clientSystemChars > 0
      ? { clientSystem: keepsClientSystem(headers) ? 'kept' : 'dropped', clientSystemChars: conversation.clientSystemChars }
      : {}),
    ...(conversation.latestMessage ? { question: conversation.latestMessage.slice(0, 2000) } : {}),
  };
}
