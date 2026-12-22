/**
 * Mistral's chat completions are OpenAI-shaped but stricter about the order
 * of a conversation, and refuse with a 400 what OpenAI-style servers take:
 *
 * - a `tool` message anywhere but right after the assistant message that
 *   made the call (or after another `tool` message): "Unexpected role
 *   'tool' after role 'user'". A note saved while a batch of calls was
 *   running (a user or system message) lands between the calls and their
 *   results, and once it is in a conversation every later step refused.
 * - a `tool` message whose call is not in the conversation: the history
 *   tail (agent-runtime-builders.ts) can cut a turn between its call and
 *   its results.
 * - an assistant tool call with no result before the next turn: "Not the
 *   same number of function calls and responses".
 * - an assistant message with neither content nor tool calls.
 * - a last message from the assistant: "Expected last role User or Tool".
 *
 * Verified against api.mistral.ai on 2026-12-22 (mistral-large-4). This
 * repairs the order on the wire only; what is stored stays as it was.
 */

type WireMessage = Record<string, any>;

/** What a call with no recorded result is told, so every call has an answer. */
export const MISSING_TOOL_RESULT = 'No result was recorded for this call.';

/** The turn added after a closing assistant message, so the model answers rather than continues it. */
export const CONTINUE_TURN = 'Continue.';

function callIds(message: WireMessage): string[] {
  return Array.isArray(message?.tool_calls) ? message.tool_calls.map((c: any) => String(c?.id ?? '')).filter(Boolean) : [];
}

function isEmptyContent(content: unknown): boolean {
  if (content == null) return true;
  if (typeof content === 'string') return content.trim().length === 0;
  return Array.isArray(content) && content.length === 0;
}

/** The conversation in an order Mistral accepts; see above. */
export function orderForMistral(messages: WireMessage[]): WireMessage[] {
  const list = Array.isArray(messages) ? messages : [];
  // Every tool result, by the call it answers. The first one wins.
  const results = new Map<string, WireMessage>();
  for (const m of list) {
    if (m?.role === 'tool' && m.tool_call_id && !results.has(String(m.tool_call_id))) results.set(String(m.tool_call_id), m);
  }
  const out: WireMessage[] = [];
  for (const m of list) {
    if (!m) continue;
    // Results are placed with their call below; one with no call is dropped.
    if (m.role === 'tool') continue;
    const ids = m.role === 'assistant' ? callIds(m) : [];
    if (m.role === 'assistant' && ids.length === 0 && isEmptyContent(m.content)) continue;
    out.push(m);
    for (const id of ids) {
      const result = results.get(id);
      results.delete(id);
      out.push(result ?? { role: 'tool', tool_call_id: id, content: MISSING_TOOL_RESULT });
    }
  }
  const last = out[out.length - 1];
  if (last?.role === 'assistant' && callIds(last).length === 0) out.push({ role: 'user', content: CONTINUE_TURN });
  return out;
}
