import type { GatewayExposure } from '../code-mode/code-exposure';

/**
 * The Redis keys a gateway's tool listings are cached under, in one place
 * so the writers (McpToolHandler.listTools, UtcpService.generateManual) and
 * the invalidation (McpChangeBus) cannot drift apart. They did: the listing
 * keys gained the gateway's exposure and the invalidation kept matching the
 * old shape, so an edited tool was listed under its old definition until the
 * entry expired.
 */

/** Every exposure a gateway can have; each has its own cached listing. */
export const GATEWAY_EXPOSURES: readonly GatewayExposure[] = ['tools', 'code', 'both'];

/** One page of a gateway's MCP tools/list. */
export function mcpToolsListKey(organizationId: string, gatewayId: string, exposure: GatewayExposure, cursor: number | string): string {
  return `mcp:tools:${organizationId}:${gatewayId}:${exposure}:cursor:${cursor}`;
}

/** SCAN MATCH for every cached tools/list page of one gateway, any org, exposure or cursor. */
export function mcpToolsListPattern(gatewayId: string): string {
  return `mcp:tools:*:${gatewayId}:*:cursor:*`;
}

/** A gateway's UTCP manual. */
export function utcpManualKey(gatewayId: string, exposure: GatewayExposure): string {
  return `utcp:manual:gw:${gatewayId}:${exposure}`;
}

/** The gateway's UTCP manual under every exposure: what to delete when its tools change. */
export function utcpManualKeys(gatewayId: string): string[] {
  return GATEWAY_EXPOSURES.map((exposure) => utcpManualKey(gatewayId, exposure));
}
