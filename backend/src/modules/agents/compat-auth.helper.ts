import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';

import { ApiKey } from '../../entities/api-key.entity';
import { Agent } from '../../entities/agent.entity';
import { hasEffectiveMembership } from '../../common/authorization/membership';
import type { AgentsService } from './agents.service';
import {
  ExecutionAccessService,
  ExecutionPrincipal,
  userPrincipal,
} from '../../common/authorization/execution-access.service';

/**
 * Authentication and agent resolution for the OpenAI- and
 * Anthropic-compatible endpoints, in one place so the two cannot differ.
 *
 * Both controllers looked a key up by hash and checked only that it was
 * active and unexpired, so every key ApiKeyStrategy refuses on the
 * platform API worked here: a gateway key handed to a third-party MCP
 * client ran any org-visible agent, a removed member's key kept running
 * the organization's agents, and an access key minted for one agent ran
 * all of them.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An agent name as a slug, the rule agent-api-access.service agentSlug uses. */
function agentSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export async function authenticateCompatKey(apiKeys: Repository<ApiKey>, token: string): Promise<ApiKey> {
  if (!token) throw new UnauthorizedException('Missing API key');

  const keyHash = crypto.createHash('sha256').update(token).digest('hex');
  const apiKey = await apiKeys.findOne({
    where: { keyHash, isActive: true },
    relations: { organization: true, user: { organizationMemberships: true } },
  });

  if (!apiKey) throw new UnauthorizedException('Invalid API key');
  if (apiKey.isExpired()) throw new UnauthorizedException('API key has expired');

  // A gateway key is a credential for one gateway's protocol surface,
  // not for running the organization's agents (see ApiKeyStrategy).
  if (apiKey.gatewayId) {
    throw new UnauthorizedException('This is a gateway API key. Use it against the gateway endpoint.');
  }

  // A platform key with scopes is refused by ApiKeyStrategy, because no
  // route enforces them and a ['read'] key would otherwise act with its
  // user's full role. Running an agent is not a read either, so the same
  // row is refused here rather than being the one surface it still works on.
  if (apiKey.scopes?.length) {
    throw new UnauthorizedException(
      'Per-key scopes are not enforced on platform API keys. Mint a key without scopes, or use a gateway key.',
    );
  }

  // Every agent lookup below is scoped to the key's organization; a key
  // with none has nothing it may run.
  if (!apiKey.organizationId) {
    throw new UnauthorizedException('API key is not scoped to an organization');
  }

  // The key acts as its user, so the user has to be active and still a
  // member of the key's organization. Removing a member does not
  // deactivate their keys; this is what stops them working.
  if (!keyUserIsMember(apiKey)) {
    throw new UnauthorizedException('API key is not valid for that organization');
  }

  return apiKey;
}

/**
 * A key acts as its user: valid only while that user is active and an
 * effective member of the key's organization. Needs `user` loaded with
 * its `organizationMemberships`. Shared by every surface that accepts a
 * platform key outside ApiKeyStrategy (the /v1 compat endpoints, the
 * unified /:org/:agent route).
 */
export function keyUserIsMember(apiKey: Pick<ApiKey, 'user' | 'organizationId'>): boolean {
  const user = apiKey.user;
  return !!user && !!user.isActive && hasEffectiveMembership(user.organizationMemberships, apiKey.organizationId);
}

/**
 * The agent a compat request names, as the key may see it.
 *
 * `model` is "agent:<id>", "agent:<name>" or a bare id or name. Only a
 * uuid is looked up by id: the id column is a uuid, and Postgres answers
 * a non-uuid there with a query error rather than no rows, which made
 * every by-name request a 500. A key minted for one agent (`agentId`)
 * resolves that agent and nothing else, with the same 404 as an agent
 * that does not exist. Private agents answer only to their owner's key,
 * and team agents only to a key whose user may run them (a member of the
 * team, or an org owner/admin) -- the same 404 again, decided by the
 * shared execution check so the compat surface cannot drift from the rest.
 */
export async function resolveCompatAgent(
  agentsService: Pick<AgentsService, 'getAgent' | 'findByName'> & Partial<Pick<AgentsService, 'findAllActive'>>,
  model: string,
  apiKey: ApiKey,
  executionAccess: Pick<ExecutionAccessService, 'canExecute'>,
): Promise<Agent> {
  const ref = compatAgentRef(model, apiKey);
  const callerId = apiKey.userId || null;

  let agent: Agent | null = (apiKey as any).endpointAgent ?? null;
  if (!agent && UUID_RE.test(ref)) {
    try {
      agent = await agentsService.getAgent(ref, apiKey.organizationId, callerId ? { id: callerId } : null);
    } catch (err) {
      // Only a not-found falls through to the name lookup: a real
      // database error must surface, not read as "agent not found".
      if (!(err instanceof NotFoundException)) throw err;
    }
  }
  if (!agent) agent = await agentsService.findByName(ref, apiKey.organizationId, callerId);
  // The readable id /v1/models lists (`agent:<org>/<agent-slug>`): the slug
  // of the name, matched among the agents the key may list, and only when it
  // names exactly one of them.
  if (!agent && agentsService.findAllActive) {
    const wanted = ref.trim().toLowerCase();
    const listed = await agentsService.findAllActive(apiKey.organizationId, callerId);
    const matches = (Array.isArray(listed) ? listed : []).filter((a) => agentSlug(a.name ?? '') === wanted);
    if (matches.length === 1) agent = matches[0];
  }

  if (agent?.apiGatewayId && !(apiKey as any).endpointPrincipal) throw new NotFoundException(`Agent API access requires its configured endpoint: ${model}`);
  if (!agent || (apiKey.agentId && agent.id !== apiKey.agentId)) {
    throw new NotFoundException(`Agent not found: ${model}`);
  }
  if (!(await executionAccess.canExecute(compatPrincipal(apiKey), agent)).allowed) {
    throw new NotFoundException(`Agent not found: ${model}`);
  }
  if (agent.status !== 'active') {
    throw new BadRequestException(`Agent is not active: ${agent.name} (status: ${agent.status})`);
  }
  return agent;
}

/**
 * The agent part of a compat `model`: "agent:" dropped, and an
 * "<org-slug>/" prefix (the readable id /v1/models lists) checked against
 * the key's organization and dropped. Another organization's prefix names
 * no agent this key may run: not found, as an unknown agent is.
 */
export function compatAgentRef(model: string, apiKey: ApiKey): string {
  const ref = model.replace(/^agent:/, '');
  const slash = ref.indexOf('/');
  if (slash < 0) return ref;
  const orgPart = ref.slice(0, slash).trim().toLowerCase();
  const orgSlug = (apiKey as any).organization?.slug as string | undefined;
  if (orgSlug && orgPart !== orgSlug.toLowerCase() && orgPart !== String(apiKey.organizationId).toLowerCase()) {
    throw new NotFoundException(`Agent not found: ${model}`);
  }
  return ref.slice(slash + 1);
}

/** The readable model id of an agent: `agent:<org-slug>/<agent-slug>`, or `agent:<agent-slug>` without an org slug. */
export function readableModelId(agent: { name: string }, orgSlug?: string | null): string | null {
  const slug = agentSlug(agent.name ?? '');
  if (!slug) return null;
  return orgSlug ? `agent:${orgSlug}/${slug}` : `agent:${slug}`;
}

/** Whose scope a compat request runs in: the key's user. */
export function compatPrincipal(apiKey: ApiKey): ExecutionPrincipal {
  return (apiKey as any).endpointPrincipal ?? userPrincipal(apiKey.userId || null, 'api_key');
}

/** The agents a key may list: all visible ones, or the one it was minted for. */
export function agentsForKey<T extends { id: string }>(agents: T[], apiKey: ApiKey): T[] {
  return apiKey.agentId ? agents.filter((agent) => agent.id === apiKey.agentId) : agents;
}

/**
 * Throttle window for `lastUsedAt` writes. Without it every compat request
 * issued one UPDATE, which is wasteful and races with any concurrent change
 * to the key row (revocation, scope change).
 */
const LAST_USED_THROTTLE_MS = 60_000;

/**
 * Touch the key's `lastUsedAt`, at most once a minute, as a partial UPDATE
 * rather than `save(entity)`: saving the in-memory copy would write stale
 * fields back over a concurrent revocation. Both compat routes call this, so
 * a key used only through /v1/messages no longer looks unused.
 */
export async function touchCompatKeyLastUsed(apiKeys: Pick<Repository<ApiKey>, 'update'>, apiKey: ApiKey): Promise<void> {
  // Not an api_keys row: an endpoint principal, or a hosted pod's model
  // token (which records its own last use).
  if ((apiKey as any).endpointPrincipal || (apiKey as any).hostedModelToken) return;
  const now = Date.now();
  const last = apiKey.lastUsedAt ? new Date(apiKey.lastUsedAt).getTime() : 0;
  if (now - last < LAST_USED_THROTTLE_MS) return;

  const nowDate = new Date(now);
  await apiKeys.update({ id: apiKey.id }, { lastUsedAt: nowDate });
  apiKey.lastUsedAt = nowDate;
}
