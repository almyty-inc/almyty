/**
 * A model's reply as text, whatever shape the vendor gave it.
 *
 * Most chat-completions servers return `message.content` (and each stream
 * delta's `content`) as a string. Some return a list of chunks instead:
 * Mistral's reasoning models answer `[{ type: 'thinking', thinking: [...] },
 * { type: 'text', text: '...' }]`, and others send `{ type: 'output_text' }`
 * parts. Everything downstream (the step, the checker, the judge, the
 * summary) reads the reply as a string, and a list there failed with
 * "raw.trim is not a function". The reply is its text parts joined; the
 * model's thinking is not part of what it answered.
 */
const TEXT_TYPES = new Set(['text', 'output_text']);
const THINKING_TYPES = new Set(['thinking', 'reasoning', 'redacted_thinking']);

export function replyText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) return content.map(partText).join('');
  if (typeof content === 'object') return partText(content);
  return String(content);
}

function partText(part: unknown): string {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') return '';
  const p = part as { type?: unknown; text?: unknown; content?: unknown };
  const type = typeof p.type === 'string' ? p.type : undefined;
  if (type && THINKING_TYPES.has(type)) return '';
  if (type && !TEXT_TYPES.has(type)) return '';
  if (typeof p.text === 'string') return p.text;
  if (typeof p.content === 'string') return p.content;
  return '';
}
