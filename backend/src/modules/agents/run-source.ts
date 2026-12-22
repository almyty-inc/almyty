import { compatClientOf } from './compat-conversation.helper';

/**
 * Where a run came from, for the run page's "Started from" line.
 *
 * Most surfaces stamp `metadata.source` themselves (`openai_compat`,
 * `anthropic_messages`, `mcp`, a channel's adapter, the scheduler). A
 * client of the unified agent endpoint (`/:org/:agent/...`) can say which
 * client it is with this header; only the values below are taken, so the
 * run page never shows a label a caller made up.
 */
export const RUN_SOURCE_HEADER = 'x-almyty-source';

/** Sources a client may claim with RUN_SOURCE_HEADER. */
export const CLIENT_RUN_SOURCES = ['chat_cli'] as const;

/** The source a request claims, when it is one a client may claim. */
export function claimedRunSource(headers: Record<string, unknown> | undefined): string | null {
  const raw = headers?.[RUN_SOURCE_HEADER];
  const value = (Array.isArray(raw) ? raw[0] : raw);
  if (typeof value !== 'string') return null;
  const wanted = value.trim().toLowerCase();
  return (CLIENT_RUN_SOURCES as readonly string[]).includes(wanted) ? wanted : null;
}

/**
 * The run metadata a unified-endpoint request starts with: its source (the
 * claimed one, else `fallback`) and its client, from the User-Agent.
 */
export function requestRunMetadata(
  headers: Record<string, unknown> | undefined,
  fallback: string,
): { source: string; client?: { name: string; userAgent: string } } {
  const client = compatClientOf(headers?.['user-agent']);
  return { source: claimedRunSource(headers) ?? fallback, ...(client ? { client } : {}) };
}
