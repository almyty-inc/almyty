import type { McpCallContext } from './core/mcp-protocol-core';

/** The longest client name a run records; a registration may carry 200. */
export const MAX_RUN_CLIENT_NAME = 60;

/**
 * A client-supplied name made fit to show on the run page: control and
 * formatting characters dropped, whitespace collapsed, bounded. Null when
 * nothing printable is left. Both sources (an OAuth registration's
 * `client_name`, an MCP `clientInfo.name`) are the client's own words.
 */
export function sanitizeMcpClientName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const bounded = Array.from(cleaned).slice(0, MAX_RUN_CLIENT_NAME).join('').trim();
  // An MCP SDK's placeholder says nothing about who called.
  if (/^unknown$/i.test(bounded)) return null;
  return bounded;
}

/**
 * The MCP client a run was started by, for the run page's
 * "Started from: Claude Code (MCP)": the name the client registered under
 * with the OAuth server (`client_name` of the token's client), else the
 * name it gave in `clientInfo` on this request. Null when neither is known,
 * and the run page says "MCP".
 */
export function mcpRunClient(
  oauthClientName: unknown,
  ctx?: Pick<McpCallContext, 'clientInfo'> | null,
): { name: string } | null {
  const name = sanitizeMcpClientName(oauthClientName) ?? sanitizeMcpClientName(ctx?.clientInfo?.name);
  return name ? { name } : null;
}
