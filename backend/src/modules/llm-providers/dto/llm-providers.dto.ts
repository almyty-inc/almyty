import type { Charge, Costs } from '../../../common/money';
import type { RoutingPolicy } from '../../model-catalog/routing/model-router';
import type { RouteAttribution } from '../../model-catalog/routing/model-router.service';
import { LlmProvider, LlmProviderType, LlmProviderStatus, LlmProviderConfig } from '../../../entities/llm-provider.entity';
import { MessageRole, MessageContent, ToolCall } from '../../../entities/message.entity';
import { type ResourceVisibility } from '../../../common/authorization/access-policy.service';
import type { ModelAccessInput } from '../allowed-models';

/**
 * One piece of a streamed model reply.
 *
 * `content` is a text delta. `stepKind` says, once and only when the
 * provider's stream makes it certain, whether this reply is a plain
 * answer (`text`) or one that calls tools (`tool`). A stream that never
 * reaches certainty never sends it, and consumers must treat the reply
 * as undecided until its final response lands. The hosted chat page
 * relies on this to stream the final answer without ever showing the
 * narration of a step that goes on to call tools.
 */
export type StreamChunk = { content?: string; toolCalls?: any[]; stepKind?: StreamStepKind };
export type StreamStepKind = 'text' | 'tool';

/**
 * The once-only `stepKind` signal for one streamed reply. The first
 * decision wins and later calls are ignored, so a provider can report
 * the earliest certain point and still call a fallback at stream end.
 */
export function stepKindSignal(onChunk: (chunk: StreamChunk) => void): {
  decide: (kind: StreamStepKind) => void;
  readonly decided: StreamStepKind | null;
} {
  let decided: StreamStepKind | null = null;
  return {
    decide(kind: StreamStepKind) {
      if (decided) return;
      decided = kind;
      onChunk({ stepKind: kind });
    },
    get decided() {
      return decided;
    },
  };
}

export interface CreateLlmProviderDto extends ModelAccessInput {
  name: string;
  description?: string;
  type: LlmProviderType;
  /** `apiKey` / `usageApiKey` here are pasted keys; they become Credential rows, never provider columns. */
  configuration: LlmProviderConfig;
  /** Point the provider at an existing connection instead of pasting a key. */
  credentialId?: string | null;
  usageCredentialId?: string | null;
  capabilities?: LlmProvider['capabilities'];
  metadata?: LlmProvider['metadata'];
  // Team-scoping fields from the dashboard VisibilityField.
  visibility?: ResourceVisibility;
  teamId?: string | null;
}

/** Connect a provider in one step (POST /llm-providers/connect); the name defaults to the provider's own. */
export interface ConnectProviderInput extends ModelAccessInput {
  type: LlmProviderType;
  name?: string;
  configuration?: LlmProviderConfig;
  credentialId?: string | null;
  visibility?: ResourceVisibility;
  teamId?: string | null;
}

export interface UpdateLlmProviderDto extends ModelAccessInput {
  name?: string;
  description?: string;
  configuration?: Partial<LlmProviderConfig>;
  /** A new connection to point at; null clears the reference (and deletes a key the provider created). */
  credentialId?: string | null;
  usageCredentialId?: string | null;
  /** The owner's grant of a private provider to their hosted workspaces (model pass-through). */
  hostedPodAccess?: boolean;
  capabilities?: Partial<LlmProvider['capabilities']>;
  metadata?: Partial<LlmProvider['metadata']>;
  visibility?: ResourceVisibility;
  teamId?: string | null;
  /** Turned off (inactive) or back on (active) by a person. */
  status?: LlmProviderStatus;
}

/**
 * An assistant turn as the vendor's API returned it, to be sent back as it
 * came: on Anthropic, the turn's thinking, text and tool_use blocks, which
 * a model that thinks needs back with its calls (anthropic-messages.ts).
 * Opaque to everything but the adapter that wrote it.
 */
export interface ProviderContent {
  format: 'anthropic';
  blocks: Array<Record<string, unknown>>;
}

export interface ChatRequest {
  messages: Array<{
    role: MessageRole;
    content: string | MessageContent[];
    toolCalls?: ToolCall[];
    toolCallId?: string;
    providerContent?: ProviderContent;
  }>;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  stopSequences?: string[];
  tools?: Array<{
    name: string;
    description: string;
    parameters: Record<string, any>;
  }>;
  toolIds?: string[];
  stream?: boolean;
  sessionId?: string;
  gatewayId?: string;
  skipToolExecution?: boolean; // When true, return tool_calls without executing them (used by agent runtime)
  /**
   * Cooperative cancellation signal. When this fires (e.g. the
   * originating HTTP client disconnected, or a parent agent run
   * was cancelled), the in-flight provider HTTP call aborts at
   * the socket level via axios's native signal config, and any
   * tool calls the provider triggered via the tool-call loop also
   * abort because the same signal is threaded through into
   * ToolExecutorService.executeTool.
   */
  signal?: AbortSignal;
  /**
   * When set, the catalog picks the model: the runner walks the policy's
   * candidates in order and records which card answered (see
   * ChatResponse.routing). `model` is then ignored.
   */
  routing?: RoutingPolicy;
  /**
   * Tell the model today's date and the organization's time zone: a
   * [CURRENT TIME] block in the system prompt (common/utils/current-time.ts).
   * `true` tells it the time of the call; a Date tells it that moment, so
   * two calls that stand for one step (an autonomous step's draft and its
   * no-tools answer call) send the same system prompt. Every model call a
   * run makes sets it; a guard test holds the agents module to that
   * (run-calls-know-the-date.spec.ts).
   */
  currentTime?: boolean | Date;
  /**
   * Ask for a reply that is a JSON object of this JSON schema (structured
   * output). Sent only to a provider whose API takes one
   * (`supportsStructuredOutput`); every other provider gets the request
   * without it, so a caller still says the format in its prompt and reads
   * the reply tolerantly.
   */
  responseFormat?: { name: string; schema: Record<string, any> };
  /**
   * How long this call may wait for its whole reply, when that is longer
   * than the provider's own timeout (call-timeout.ts). For a call that is
   * not streamed and reads a large context; capped at the runner's ceiling.
   */
  timeoutMs?: number;
}


export interface ChatResponse {
  message: {
    role: MessageRole;
    content?: string;
    toolCalls?: ToolCall[];
    finishReason?: string;
    /** The turn as the vendor returned it, when it made tool calls; sent back with them. */
    providerContent?: ProviderContent;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  /**
   * The call's cost in US dollars: its price when that is in USD, and 0
   * when it was priced in another currency (common/money.ts). Every cost
   * column this is added to is dollars.
   */
  cost: number;
  /** The call's full price in the currency it was priced in, when known. */
  charge?: Charge;
  /**
   * The same price as a per-currency map ({ EUR: 0.02 }), the shape every
   * total adds up (common/money.ts). `cost` is its USD entry.
   */
  costs?: Costs;
  model: string;
  conversationId: string;
  messageId: string;
  cached?: boolean;
  responseTime: number;
  /** Present when the catalog router chose the model for this call. */
  routing?: RouteAttribution;
}


export interface LlmProviderSearchFilters {
  search?: string;
  type?: LlmProviderType;
  status?: LlmProviderStatus;
  organizationId: string;
  // Required so getProviders can apply the team-scope visibility
  // filter via AccessPolicyService.applyListFilter. System contexts
  // (almyty-mcp list_providers, internal callers) set
  // bypassTeamFilter=true to opt out explicitly.
  caller?: { id: string };
  bypassTeamFilter?: boolean;
  page?: number;
  limit?: number;
  sortBy?: 'name' | 'createdAt' | 'lastUsedAt' | 'totalRequests';
  sortOrder?: 'ASC' | 'DESC';
}
