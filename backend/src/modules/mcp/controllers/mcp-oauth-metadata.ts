import { MCP_OAUTH_SCOPES } from '../services/mcp-oauth-scopes';
import { cimdSettings } from '../core/mcp-settings';

/**
 * Whether a gateway accepts clients by Client ID Metadata Document.
 *
 * On unless the server turns the feature off (MCP_CIMD_ENABLED=false) or the
 * gateway's owner restricts it to registered clients with
 * `configuration.oauth.clientMetadataDocuments: false` (design doc,
 * decision 8: off by default, i.e. documents accepted).
 */
export function gatewayAcceptsMetadataDocuments(gateway: { configuration?: Record<string, any> | null } | null | undefined): boolean {
  if (!cimdSettings().enabled) return false;
  return gateway?.configuration?.oauth?.clientMetadataDocuments !== false;
}

/**
 * RFC 8414 authorization server metadata for one gateway.
 *
 * Served twice: at the RFC 8414 path-inserted location
 * (`/.well-known/oauth-authorization-server/{org}/{gateway}`,
 * McpOAuthDiscoveryController) and at the path-suffixed one older clients
 * try (`/{org}/{gateway}/.well-known/oauth-authorization-server`,
 * McpOAuthController). One builder, so the two cannot disagree;
 * `as-metadata-documents-agree.spec.ts` holds both controllers to it.
 *
 *  - `client_id_metadata_document_supported`: MCP 2025-11-25 (SEP-991).
 *  - `authorization_response_iss_parameter_supported`: RFC 9207, MCP
 *    2026-07-28 (SEP-2468); every authorization response carries `iss`.
 *  - `registration_endpoint`: Dynamic Client Registration stays, deprecated
 *    in 2026-07-28 and kept for clients without CIMD support.
 */
export function authorizationServerMetadata(
  base: string,
  orgSlug: string,
  gatewaySlug: string,
  gateway: { configuration?: Record<string, any> | null } | null | undefined,
): Record<string, unknown> {
  const prefix = `${base}/${orgSlug}/${gatewaySlug}`;
  return {
    issuer: prefix,
    authorization_endpoint: `${prefix}/authorize`,
    token_endpoint: `${prefix}/token`,
    registration_endpoint: `${prefix}/register`,
    revocation_endpoint: `${prefix}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: MCP_OAUTH_SCOPES,
    client_id_metadata_document_supported: gatewayAcceptsMetadataDocuments(gateway),
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${base}/docs`,
  };
}

/** The issuer identifier a gateway's authorization responses carry as `iss`. */
export function gatewayIssuer(base: string, orgSlug: string, gatewaySlug: string): string {
  return `${base}/${orgSlug}/${gatewaySlug}`;
}

// ---------------------------------------------------------------------------
// The connector: one MCP server URL for every organization, `{base}/mcp`.
//
// Its authorization server is org-agnostic: the issuer is the API origin
// itself, so a client finds its metadata at the RFC 8414 root path
// (`/.well-known/oauth-authorization-server`). The organization is picked on
// the consent page and bound to the code and the tokens.
// ---------------------------------------------------------------------------

/** The resource every connector token is issued for (RFC 8707). */
export function connectorResource(base: string): string {
  return `${base}/mcp`;
}

/** The connector authorization server's issuer: the API origin. */
export function connectorIssuer(base: string): string {
  return base;
}

/** RFC 9728 protected resource metadata for `{base}/mcp`. */
export function connectorProtectedResourceMetadata(base: string): Record<string, unknown> {
  return {
    resource: connectorResource(base),
    authorization_servers: [connectorIssuer(base)],
    scopes_supported: MCP_OAUTH_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'almyty',
    resource_documentation: `${base}/docs`,
  };
}

/**
 * RFC 8414 metadata for the connector authorization server. The same fields
 * a gateway's document carries (authorizationServerMetadata), at `/oauth/*`.
 */
export function connectorAuthorizationServerMetadata(base: string): Record<string, unknown> {
  const oauth = `${base}/oauth`;
  return {
    issuer: connectorIssuer(base),
    authorization_endpoint: `${oauth}/authorize`,
    token_endpoint: `${oauth}/token`,
    registration_endpoint: `${oauth}/register`,
    revocation_endpoint: `${oauth}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: MCP_OAUTH_SCOPES,
    client_id_metadata_document_supported: gatewayAcceptsMetadataDocuments(null),
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${base}/docs`,
  };
}

/** The challenge a 401 on `/mcp` carries (RFC 9728 section 5.1). */
export function connectorWwwAuthenticate(base: string, bearerError?: 'invalid_token'): string {
  const errorParam = bearerError ? `, error="${bearerError}"` : '';
  return `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"${errorParam}`;
}
