import { BadRequestException } from '@nestjs/common';
import type { ResourceVisibility } from '../../common/authorization/access-policy.service';
export const ACCESS_SCOPES = ['private', 'team', 'org', 'external_open', 'external_protected'] as const;
export type AccessScope = typeof ACCESS_SCOPES[number];
export interface EndpointScopeLike {
  type?: string | null;
  metadata?: Record<string, any> | null;
  accessScope?: AccessScope | null;
  accessTeamId?: string | null;
  visibility?: ResourceVisibility | null;
  teamId?: string | null;
}
export function normalizeGatewayAccess(scope: AccessScope | undefined | null, teamId: string | undefined | null) {
  const accessScope = scope ?? 'org';
  if (!ACCESS_SCOPES.includes(accessScope)) throw new BadRequestException('Choose who can use this endpoint');
  if (accessScope === 'team' && !teamId) throw new BadRequestException('Choose the team that can use this endpoint');
  return { accessScope, accessTeamId: accessScope === 'team' ? teamId! : null };
}
export function hasEndpointAccessScope(gateway: EndpointScopeLike): boolean {
  return !gateway.type || ['mcp', 'utcp', 'skills'].includes(gateway.type) || (gateway.type === 'a2a' && gateway.metadata?.agentApiTarget === true);
}

/**
 * Whether a gateway key can sign in to this gateway at all. An MCP, UTCP or
 * Skills endpoint (or an agent's API access target) whose access is
 * members-only -- private, team, org -- admits signed-in members only
 * (GatewayAuthService.authenticateMember) and ignores keys; so does an open
 * one, which admits everyone. Only an `external_protected` endpoint, a system
 * gateway, or a gateway without endpoint access scoping checks its keys.
 */
export function gatewayAcceptsKeys(gateway: EndpointScopeLike & { isSystem?: boolean | null }): boolean {
  if (!hasEndpointAccessScope(gateway) || gateway.isSystem || !gateway.accessScope) return true;
  return gateway.accessScope === 'external_protected';
}
/** An external endpoint may serve only org-published content, regardless of dashboard visibility. */
export function endpointVisibility(gateway: EndpointScopeLike): ResourceVisibility {
  const scope = hasEndpointAccessScope(gateway) ? gateway.accessScope : undefined;
  if (scope === 'private' || scope === 'team' || scope === 'org') return scope;
  if (scope) return 'org';
  return gateway.visibility ?? 'org';
}
export function endpointTeamId(gateway: EndpointScopeLike): string | null {
  return endpointVisibility(gateway) === 'team' ? (gateway.accessScope && hasEndpointAccessScope(gateway) ? gateway.accessTeamId : gateway.teamId) ?? null : null;
}
