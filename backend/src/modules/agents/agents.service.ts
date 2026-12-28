import { AgentValidationHelper } from './agent-validation.helper';
import { AgentReadinessService } from './agent-readiness.service';
import { AGENT_TEMPLATE_METADATA_KEY, AgentTemplate, getAgentTemplates, renderAgentTemplate } from './agent-templates';
import { EstimatedCost, estimateAgentCost } from './agent-cost-estimator';
import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AgentChannelsService } from '../agent-channels/agent-channels.service';
import { PushWakesService } from './always-on/push-wakes/push-wakes.service';
import { AGENT_SCHEDULE_SYNC, AgentScheduleSync } from './agent-schedule-sync';
import { repeatFor, timingOf } from './agent-schedule-spec';
import { validateUrl } from '../../common/security/url-validator';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Raw, Repository } from 'typeorm';
import { Tool } from '../../entities/tool.entity';
import { loadAgentTools } from './agent-tool-scope';
import { explorersWithoutReadTools } from './read-only-run';
import { handoffSettings, toolsForTemplate } from './template-tools';
import { ToolsService } from '../tools/tools.service';

import { Agent, AgentStatus, AgentPipeline } from '../../entities/agent.entity';
import { AgentExecution } from '../../entities/agent-execution.entity';
import { Organization } from '../../entities/organization.entity';
import { User } from '../../entities/user.entity';
import { AgentAuditService } from './agent-audit.service';
import { AgentCollaboration, collaborationProblems } from './collaboration-participants';
import { AgentModels, agentModelsProblems, mainRoleConflicts, syncMainRole } from './autonomous-models';
import { duplicateAgentFields } from './agent-duplicate';
import { parseLabelRequirements } from '../runner/runner-labels';
import { AgentMemoryConfig, memoryConfigProblems, memorySettings, retentionSeconds, NATIVE_MEMORY_ACCOUNT } from './agent-memory-settings';
import { capabilityProblems, normaliseCapabilities } from './agent-capabilities';
import { toolModeProblems } from './agent-tool-mode';
import { AgentIdentityService, runAsProblems } from './agent-identity';
import { MemoryAccountsService } from '../memory/canonical/memory-accounts.service';
import { Api } from '../../entities/api.entity';
import { Runner } from '../../entities/runner.entity';
import { Environment } from '../../entities/environment.entity';
import { CredentialType } from '../../entities/credential.entity';
import { CredentialRefResolver, SystemActor } from '../credentials/credential-ref.resolver';
import { AccessPolicyService, ResourceVisibility } from '../../common/authorization/access-policy.service';
import {
  assertAttachable,
  resolveVisibilityWrite,
} from '../../common/authorization/private-visibility';
import { assertManageable, canManage, canRead } from '../../common/authorization/read-rule';
import { assertNoSharedDependents, narrowsScope } from '../../common/authorization/private-dependents';
import { collectAgentReferences, collectProviderReferences } from './agent-references';
import { LlmProvider } from '../../entities/llm-provider.entity';
import { usableProviders } from '../llm-providers/private-provider';
import { AgentRunStats, FINISHED_RUN_STATUSES, loadAgentRunStats } from './agent-run-stats';
import { withCanvasShape } from './pipeline-canvas-shape';

/**
 * The mode a new agent gets when the request names none: autonomous, the
 * agent works out its own steps toward a goal. A request that brings a
 * pipeline (nodes to run) without naming a mode is a workflow, since an
 * autonomous agent would never run those nodes.
 */
export function defaultAgentMode(input: { mode?: 'workflow' | 'autonomous'; pipeline?: { nodes?: unknown[] } | null }): 'workflow' | 'autonomous' {
  if (input.mode) return input.mode;
  return Array.isArray(input.pipeline?.nodes) && input.pipeline!.nodes!.length > 0 ? 'workflow' : 'autonomous';
}

export interface AgentSearchFilters {
  search?: string;
  status?: AgentStatus;
  organizationId: string;
  // Required so getAgents can apply the team-scope visibility filter
  // via AccessPolicyService.applyListFilter. Without this, a
  // team_member sees every team-scoped agent in the org instead of
  // just the agents on their own teams.
  caller: { id: string };
  page?: number;
  limit?: number;
  sortBy?: 'name' | 'createdAt' | 'updatedAt' | 'totalExecutions';
  sortOrder?: 'ASC' | 'DESC';
  /** Only agents with every tool of this API ("All tools" under Capabilities). */
  allToolsOfApi?: string;
}

export interface CreateAgentInput {
  name: string;
  description?: string;
  status?: AgentStatus;
  version?: string;
  mode?: 'workflow' | 'autonomous';
  pipeline?: AgentPipeline;
  instructions?: string;
  personality?: string;
  toolIds?: string[];
  modelConfig?: { providerId?: string; model?: string; temperature?: number; maxTokens?: number };
  memoryConfig?: AgentMemoryConfig;
  agentConfig?: AgentConfigInput;
  collaboration?: AgentCollaboration | null;
  models?: AgentModels | null;
  variables?: Record<string, any>;
  settings?: Record<string, any>;
  metadata?: Record<string, any>;
  webhookUrl?: string;
  // Team-scoping fields from the dashboard's VisibilityField.
  visibility?: ResourceVisibility;
  teamId?: string | null;
}
export interface UpdateAgentInput {
  name?: string;
  description?: string;
  status?: AgentStatus;
  version?: string;
  mode?: 'workflow' | 'autonomous';
  pipeline?: AgentPipeline;
  instructions?: string;
  personality?: string;
  toolIds?: string[];
  modelConfig?: { providerId?: string; model?: string; temperature?: number; maxTokens?: number };
  memoryConfig?: AgentMemoryConfig;
  agentConfig?: AgentConfigInput;
  collaboration?: AgentCollaboration | null;
  models?: AgentModels | null;
  variables?: Record<string, any>;
  settings?: Record<string, any>;
  metadata?: Record<string, any>;
  webhookUrl?: string;
  // Team-scoping fields from the dashboard's VisibilityField.
  visibility?: ResourceVisibility;
  teamId?: string | null;
}

/** How long a draft made from a template is handed back instead of a second one. */
const TEMPLATE_DRAFT_REUSE_MS = 24 * 60 * 60 * 1000;

/** The agentConfig a save may send: runner labels as typed text or as an object, no runner as null. */
export type AgentConfigInput = Omit<NonNullable<Agent['agentConfig']>, 'runnerLabels' | 'runnerId'> & {
  runnerLabels?: Record<string, string> | string;
  runnerId?: string | null;
};

export { AgentTemplate } from './agent-templates';

export interface AgentVersionSnapshot {
  version: string;
  pipeline: AgentPipeline;
  savedAt: string;
  changelog: string;
}

/**
 * How many inline pipeline snapshots an agent keeps in `metadata.versions`.
 *
 * The array used to grow forever: every pipeline update, every explicit
 * saveVersion and every rollback pushed a full deep copy of the pipeline
 * into the agent row, so a 20-node pipeline (~50-100 KB) edited a couple of
 * hundred times turned into a multi-megabyte `metadata` column that every
 * read of the agent had to load.
 *
 * Nothing is lost by trimming: Agent is a `@VersionedEntity`, so the version
 * subscriber already writes the complete agent JSON — pipeline included — to
 * the `version` table on every save, and that history is served by
 * `GET /versions/Agent/:id`. The inline array only backs the builder's quick
 * "recent versions" rollback list, which shows a short window.
 */
export const MAX_INLINE_AGENT_VERSIONS = 10;

/**
 * Trim an inline version list to the newest MAX_INLINE_AGENT_VERSIONS entries.
 * Returns a new array; the input is not mutated.
 */
export function trimAgentVersions(
  versions: AgentVersionSnapshot[],
): AgentVersionSnapshot[] {
  if (versions.length <= MAX_INLINE_AGENT_VERSIONS) return versions;
  return versions.slice(versions.length - MAX_INLINE_AGENT_VERSIONS);
}

/**
 * The version an edited agent gets: the patch number goes up by one, the
 * same rule tools follow (ToolsService.updateTool). Every save is also
 * recorded in full by the typeorm-versions subscriber (`GET /versions/
 * Agent/:id`); this label is the short name people see for it. A label
 * that is not `major.minor.patch` starts over at 1.0.1.
 */
export function nextAgentVersion(current: string | null | undefined): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(current ?? '').trim());
  if (!m) return '1.0.1';
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** Fields an update can carry that do not change what the agent is or does. */
const NOT_AN_EDIT = new Set(['version', 'status', 'visibility', 'teamId']);

/**
 * The agent's fields named in `keys` as one comparable string: object keys
 * sorted (jsonb hands them back in its own order) and a missing value the
 * same as null. A pipeline is compared in its canvas shape, so the
 * positions and `data` a save fills in (withCanvasShape) are not an edit.
 */
export function agentDefinition(agent: Partial<Agent>, keys: Iterable<string>): string {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (NOT_AN_EDIT.has(key)) continue;
    picked[key] = key === 'pipeline' ? withCanvasShape((agent as any).pipeline) : (agent as any)[key];
  }
  return JSON.stringify(picked, (_key, v) =>
    v === undefined
      ? null
      : v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
        : v,
  );
}

/**
 * Columns the agents list response emits. `metadata` is deliberately absent:
 * it carries the inline version history and no list consumer reads it.
 */
export const AGENT_LIST_COLUMNS = [
  'id',
  'name',
  'description',
  'organizationId',
  'visibility',
  'teamId',
  'status',
  'version',
  'pipeline',
  'variables',
  'settings',
  'mode',
  'instructions',
  'personality',
  'alwaysOn',
  'toolIds',
  'modelConfig',
  'memoryConfig',
  'agentConfig',
  'isTemporary',
  'parentRunId',
  'collaboration',
  'models',
  'webhookUrl',
  'totalExecutions',
  'successfulExecutions',
  'checkedExecutions',
  'passedCheckExecutions',
  'totalCost',
  'averageExecutionTime',
  'lastExecutedAt',
  'createdBy',
  'createdAt',
  'updatedAt',
] as const;

/** Page size for GET /agents/:id/executions when none is asked for. */
export const DEFAULT_EXECUTIONS_PAGE_SIZE = 20;
/** Hard ceiling on one page of executions. */
export const MAX_EXECUTIONS_PAGE_SIZE = 100;

/**
 * Why a create or rename was refused for its name. Neutral on purpose: the
 * agent holding the name may be another person's private agent, and naming
 * it, its owner or even echoing the name back as "an agent called X" would
 * tell the caller it exists.
 */
export const AGENT_NAME_IN_USE = 'That name is already in use in this organization; pick another.';

@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);

  constructor(
    @InjectRepository(Agent)
    private agentRepository: Repository<Agent>,
    @InjectRepository(AgentExecution)
    private agentExecutionRepository: Repository<AgentExecution>,
    @InjectRepository(Organization)
    private organizationRepository: Repository<Organization>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private auditService: AgentAuditService,
    private readonly validation: AgentValidationHelper,
    private readonly accessPolicy: AccessPolicyService,
    private readonly readiness: AgentReadinessService,
    // The organization's memory accounts, to check the one an agent names
    // and to apply its retention to what it already saved.
    @Optional() private readonly memoryAccounts?: MemoryAccountsService,
    @Optional() private readonly credentialRefs?: CredentialRefResolver,
    // To reach AgentChannelsService when an agent is deleted. Resolved
    // lazily: AgentChannels imports Gateways, which imports this module.
    @Optional() private readonly moduleRef?: ModuleRef,
    // Whether the organization may let an agent act as itself (agent_identity).
    @Optional() private readonly identity?: AgentIdentityService,
  ) {}

  /** See the call sites: an agent's own memory account must be one the agent may use. */
  private async assertMemoryConnection(
    memoryConfig: AgentMemoryConfig | null | undefined,
    target: SystemActor,
    actorId: string | null | undefined,
  ): Promise<void> {
    const credentialId = memoryConfig?.credentialId;
    if (!credentialId) return;
    if (!this.credentialRefs) throw new BadRequestException("Invalid settings: the agent's memory account cannot be checked here");
    const row = await this.credentialRefs.load(target.organizationId, credentialId).catch(() => null);
    if (!row) throw new BadRequestException('Invalid settings: The memory account connection was not found');
    if (row.type !== CredentialType.MEMORY_BACKEND) {
      throw new BadRequestException('Invalid settings: That connection is not a memory account');
    }
    await this.credentialRefs.assertAttachable(row, { ...target, noun: 'agent' }, { actorId: actorId ?? null });
  }

  /**
   * Refuse a Memory or Capabilities section the runtime could not honour:
   * a value out of range, a memory account the organization has not set up
   * (or a time limit on one that cannot delete a memory), an agent to call
   * or an API to use that is not in this organization. Tidies the lists
   * and keeps canCallAgents equal to the list on the way.
   */
  private async assertMemoryAndCapabilities(
    memoryConfig: unknown,
    agentConfig: AgentConfigInput | null | undefined,
    organizationId: string,
    selfId?: string,
  ): Promise<void> {
    const problems: string[] = [];
    const mc = memoryConfig as AgentMemoryConfig | null | undefined;
    const outside = !!mc && typeof mc === 'object' && typeof mc.account === 'string' && mc.account !== '' && mc.account !== NATIVE_MEMORY_ACCOUNT;
    let accounts = outside && this.memoryAccounts ? await this.memoryAccounts.accounts(organizationId) : undefined;
    // An account of the agent's own (a connection added from its page) is
    // for any memory service, whether or not the organization has one.
    if (accounts && mc?.credentialId && !accounts.some((a) => a.id === mc.account)) {
      const own = this.memoryAccounts!.describe(mc.account as string);
      if (own) accounts = [...accounts, own];
    }
    problems.push(...memoryConfigProblems(memoryConfig, accounts));

    normaliseCapabilities(agentConfig as any);
    const capability = capabilityProblems(agentConfig);
    problems.push(...capability);
    problems.push(...toolModeProblems(agentConfig as Record<string, any> | null | undefined));
    problems.push(...runAsProblems(agentConfig));
    if (!capability.length && agentConfig) {
      const callable = (agentConfig.callableAgentIds ?? []).filter((id) => id !== selfId);
      if (agentConfig.callableAgentIds?.includes(selfId ?? '')) problems.push('An agent cannot call itself');
      if (callable.length) {
        const found = await this.agentRepository.find({
          where: { id: In(callable), organizationId, isTemporary: false },
          select: { id: true },
        });
        const have = new Set(found.map((a) => a.id));
        const missing = callable.filter((id) => !have.has(id));
        if (missing.length) problems.push(`These agents are not in this organization: ${missing.join(', ')}`);
      }
      const apiIds = agentConfig.apiIds ?? [];
      if (apiIds.length) {
        const found = await this.agentRepository.manager.getRepository(Api).find({
          where: { id: In(apiIds), organizationId },
          select: { id: true },
        });
        const have = new Set(found.map((a) => a.id));
        const missing = apiIds.filter((id) => !have.has(id));
        if (missing.length) problems.push(`These APIs are not in this organization: ${missing.join(', ')}`);
      }
      // A pinned runner must be one of this organization's. Whether the run
      // may use it is asked at each call (RunnerService.resolveForDispatch).
      if (agentConfig.runnerId) {
        const runners = await this.agentRepository.manager.getRepository(Runner).count({
          where: { id: agentConfig.runnerId, organizationId },
        });
        if (!runners) problems.push('The runner it runs on is not in this organization');
      }
      // The same for a hosted environment: it must be this organization's
      // and not deleted. Whether the run may use it is asked at each call.
      if (agentConfig.environmentId) {
        const environments = await this.agentRepository.manager.getRepository(Environment).count({
          where: { id: agentConfig.environmentId, organizationId },
        });
        if (!environments) problems.push('The environment it runs on is not in this organization');
      }
    }
    if (problems.length) throw new BadRequestException(`Invalid settings: ${problems.join('; ')}`);
  }

  /**
   * Refuse a collaboration the engine cannot run: an unknown strategy, a
   * participant of unknown kind, an agent participant with no agentId, or a
   * model participant with nothing to call it through (no providerId and no
   * routing policy). Checked at save time so the run does not fail later.
   */
  private assertCollaboration(collaboration: unknown): void {
    const problems = collaborationProblems(collaboration);
    if (problems.length) {
      throw new BadRequestException(`Invalid collaboration: ${problems.join('; ')}`);
    }
  }

  /**
   * Refuse models the autonomous engine cannot run: a strategy whose slots
   * are not all filled, a role with nothing to call, an agent where a model
   * has to be. Checked at save time, where somebody is looking, so the page
   * and the API get the same sentences (agentModelsProblems).
   */
  private assertModels(models: unknown): void {
    const problems = agentModelsProblems(models);
    if (problems.length) {
      throw new BadRequestException(`Invalid models: ${problems.join('; ')}`);
    }
  }

  /**
   * The models and modelConfig an agent is saved with. On an autonomous
   * agent the main role and modelConfig are kept equal (syncMainRole), so
   * a client that still writes modelConfig alone moves the main role, and
   * the page, which writes models, moves modelConfig. A write that sends
   * both keeps every call setting either one carries; one that sends the
   * same setting twice with different values is refused rather than one
   * of them dropped. Create and update go through here alike. A workflow
   * agent has no models: its multi-model shape is its graph.
   */
  private modelsFor(
    mode: 'workflow' | 'autonomous',
    models: AgentModels | null | undefined,
    modelConfig: Agent['modelConfig'] | null | undefined,
    modelsWritten: boolean,
    modelConfigWritten = false,
  ): { models: AgentModels | null; modelConfig: Agent['modelConfig'] | null } {
    if (mode !== 'autonomous') return { models: null, modelConfig: modelConfig ?? null };
    if (modelsWritten && modelConfigWritten) {
      const conflicts = mainRoleConflicts(models, modelConfig);
      if (conflicts.length) {
        throw new BadRequestException(
          `models and modelConfig disagree on ${conflicts.join(', ')}: send one value, or send it in models only`,
        );
      }
    }
    const synced = syncMainRole({ models, modelConfig, modelsWritten, modelConfigWritten });
    return { models: synced.models, modelConfig: (synced.modelConfig as Agent['modelConfig']) ?? null };
  }

  /**
   * Refuse a webhook URL the delivery path will silently drop.
   *
   * agent-webhook.service runs this same check at delivery time and, on
   * failure, logs a warning and returns. Nothing surfaces that anywhere:
   * the agent saved cleanly, the UI said "Webhook URL updated", and every
   * run afterwards posted nowhere with no toast, no run detail and no
   * delivery record. Say no at save time, where somebody is looking.
   */
  private assertWebhookUrl(webhookUrl?: string | null): void {
    if (!webhookUrl) return;
    const validation = validateUrl(webhookUrl);
    if (!validation.valid) {
      throw new BadRequestException(
        `That webhook URL cannot be used: ${validation.error}`,
      );
    }
  }

  /**
   * Refuse tool ids that are not this organization's.
   *
   * `agent.toolIds` is a plain `string[]` column with no referential
   * integrity, and the DTO only asserts "array of strings" — so an id
   * from another tenant used to survive the write and then get resolved
   * at run time. The resolvers are org-scoped now too, but that only
   * makes the tool quietly vanish; refusing at save time is what tells
   * the caller their agent is not going to have the tool they asked for.
   *
   * A missing id is refused for the same reason: an agent silently
   * missing a tool it was configured with is a support ticket, and the
   * two cases are indistinguishable from the outside anyway.
   */
  private async assertToolsInOrg(toolIds: string[] | undefined, organizationId: string): Promise<void> {
    if (!toolIds?.length) return;
    const wanted = [...new Set(toolIds)];
    const found = await this.agentRepository.manager.getRepository(Tool).find({
      where: { id: In(wanted), organizationId },
      select: { id: true },
    });
    const have = new Set(found.map((t) => t.id));
    const missing = wanted.filter((id) => !have.has(id));
    if (missing.length) {
      throw new BadRequestException(
        `These tools are not available in this organization: ${missing.join(', ')}. ` +
          'Remove them, or create them here first.',
      );
    }
  }

  /**
   * Refuse wiring another user's private tool or agent -- or any private
   * one into an agent that is not private to the same owner.
   *
   * An org-wide agent that calls a private tool hands that tool to every
   * member who can run the agent, so "just me" would stop meaning it.
   * The references live in `toolIds`, `tool_call` / `sub_agent` pipeline
   * nodes and the collaboration roster; all of them are checked. Ids that
   * do not resolve are left to the existing checks.
   */
  private async assertPrivateReferencesAllowed(
    agent: {
      id?: string;
      visibility?: ResourceVisibility | null;
      createdBy?: string | null;
      toolIds?: string[] | null;
      pipeline?: AgentPipeline | null;
      collaboration?: Agent['collaboration'] | null;
      models?: AgentModels | null;
      agentConfig?: Agent['agentConfig'] | null;
    },
    organizationId: string,
  ): Promise<void> {
    const { toolIds, agentIds } = collectAgentReferences(agent);
    if (agent.id) agentIds.delete(agent.id);
    const parent = { visibility: agent.visibility ?? 'org', ownerId: agent.createdBy ?? null, noun: 'agent' };
    if (toolIds.size) {
      const tools = await this.agentRepository.manager.getRepository(Tool).find({
        where: { id: In([...toolIds]), organizationId },
        select: { id: true, name: true, organizationId: true, visibility: true, teamId: true, createdBy: true },
      });
      assertAttachable(parent, tools, 'tool');
    }
    if (agentIds.size) {
      const agents = await this.agentRepository.find({
        where: { id: In([...agentIds]), organizationId },
        select: { id: true, name: true, organizationId: true, visibility: true, teamId: true, createdBy: true },
      });
      assertAttachable(parent, agents, 'agent');
    }
  }

  /**
   * Refuse naming an LLM provider the saving user cannot use: one that is
   * not in this organization, or another member's private provider. The
   * run would refuse it anyway (llm-provider-secrets, the router), so say
   * no where somebody is looking. Both cases get the same message, so the
   * answer does not tell the caller a private provider with that id exists.
   * A save with no known user cannot own a private provider: fail closed.
   *
   * Only references the save adds are checked (`previous` is the stored
   * agent on update), so an agent whose provider was since deleted can
   * still be edited in other ways.
   */
  private async assertProvidersUsable(
    next: Parameters<typeof collectProviderReferences>[0],
    previous: Parameters<typeof collectProviderReferences>[0] | null,
    organizationId: string,
    userId: string | null | undefined,
  ): Promise<void> {
    const before = previous ? collectProviderReferences(previous) : new Set<string>();
    const added = [...collectProviderReferences(next)].filter((id) => !before.has(id));
    if (added.length === 0) return;
    const found = await this.agentRepository.manager.getRepository(LlmProvider).find({
      where: { id: In(added), organizationId },
      select: { id: true, organizationId: true, visibility: true, ownerUserId: true, teamId: true },
    });
    const usable = new Set((await usableProviders(this.accessPolicy, organizationId, userId, found)).map((p) => p.id));
    const refused = added.filter((id) => !usable.has(id));
    if (refused.length) {
      throw new BadRequestException(
        `These providers are not available in this organization: ${refused.join(', ')}. ` +
          'Choose another provider in Models.',
      );
    }
  }

  async createAgent(
    createDto: CreateAgentInput,
    organizationId: string,
    userId: string,
  ): Promise<Agent> {
    try {
      this.logger.log(`[CREATE_AGENT] Creating agent '${createDto.name}' for org=${organizationId}, user=${userId}`);

      this.assertWebhookUrl(createDto.webhookUrl);
      this.assertCollaboration(createDto.collaboration);
      normaliseRunnerLabels(createDto.agentConfig);
      this.assertModels(createDto.models);
      await this.assertToolsInOrg(createDto.toolIds, organizationId);
      await this.assertMemoryAndCapabilities(createDto.memoryConfig, createDto.agentConfig, organizationId);
      await (this.identity ?? new AgentIdentityService()).assertMaySave(organizationId, createDto.agentConfig);
      await this.assertNameFree(organizationId, createDto.name ?? '');

      // Verify organization
      const organization = await this.organizationRepository.findOne({
        where: { id: organizationId },
      });

      if (!organization) {
        throw new NotFoundException('Organization not found');
      }

      // Validate team scoping before persisting — without this a
      // caller can mint an agent bound to a team they don't belong
      // to (or a team in a different org).
      await this.accessPolicy.assertCanScopeToTeam(
        userId,
        organizationId,
        createDto.visibility,
        createDto.teamId,
      );
      // The creator owns the agent; 'private' means private to them.
      // Drop a stray teamId unless the agent is team-scoped.
      const scope = resolveVisibilityWrite({
        requestedVisibility: createDto.visibility,
        requestedTeamId: createDto.teamId,
        current: { ownerId: userId },
        callerId: userId,
        noun: 'agent',
      });
      await this.assertMemoryConnection(
        createDto.memoryConfig,
        { organizationId, visibility: scope.visibility, teamId: scope.teamId, ownerUserId: userId },
        userId,
      );
      // A new agent starts autonomous; a workflow is one click away. A
      // caller that sends a pipeline and no mode means a workflow.
      const mode = defaultAgentMode(createDto);
      // Positions and `data` the canvas needs, for a pipeline written over the API or MCP.
      if (createDto.pipeline) createDto.pipeline = withCanvasShape(createDto.pipeline);
      // Validate pipeline (only for workflow mode)
      if (mode === 'workflow' && createDto.pipeline) {
        this.validation.validatePipeline(createDto.pipeline);
      }

      const next = this.modelsFor(
        mode,
        createDto.models,
        createDto.modelConfig as Agent['modelConfig'],
        createDto.models !== undefined,
        createDto.modelConfig !== undefined && createDto.modelConfig !== null,
      );

      await this.assertPrivateReferencesAllowed(
        {
          visibility: scope.visibility,
          createdBy: userId,
          toolIds: createDto.toolIds,
          pipeline: createDto.pipeline,
          collaboration: createDto.collaboration as Agent['collaboration'],
          models: next.models,
          agentConfig: createDto.agentConfig as Agent['agentConfig'],
        },
        organizationId,
      );
      await this.assertProvidersUsable(
        {
          modelConfig: next.modelConfig,
          pipeline: createDto.pipeline,
          agentConfig: createDto.agentConfig as Agent['agentConfig'],
          collaboration: createDto.collaboration as Agent['collaboration'],
          models: next.models,
        },
        null,
        organizationId,
        userId,
      );

      const agent = this.agentRepository.create({
        name: createDto.name?.trim(),
        description: createDto.description,
        organizationId,
        status: createDto.status || AgentStatus.DRAFT,
        version: createDto.version || '1.0.0',
        mode,
        pipeline: createDto.pipeline || { nodes: [], edges: [] },
        instructions: createDto.instructions || null,
        personality: createDto.personality || null,
        toolIds: createDto.toolIds || [],
        modelConfig: next.modelConfig,
        models: next.models,
        memoryConfig: createDto.memoryConfig || null,
        // runnerLabels is an object by now (normaliseRunnerLabels, above).
        agentConfig: (createDto.agentConfig as Agent['agentConfig']) || null,
        collaboration: createDto.collaboration || null,
        variables: createDto.variables || {},
        settings: createDto.settings || {},
        metadata: createDto.metadata || {},
        webhookUrl: createDto.webhookUrl || null,
        createdBy: userId,
        visibility: scope.visibility,
        teamId: scope.teamId,
      });

      if (agent.status === AgentStatus.ACTIVE) await this.readiness.assertReady(agent, userId);
      const saved = await this.saveNamed(agent);
      this.logger.log(`[CREATE_AGENT] Agent created: id=${saved.id}`);

      await this.auditService.log({
        agentId: saved.id,
        organizationId,
        userId,
        action: 'created',
        details: { name: saved.name, status: saved.status },
      });

      return saved;
    } catch (error) {
      this.logger.error(`[CREATE_AGENT] Failed: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * A new draft agent that behaves like `original` (agent-duplicate.ts
   * says what is copied and what is not). It goes through createAgent, so
   * the copy is checked like any new agent: its tools, memory account,
   * models and private references must be ones the caller may use. The
   * channel policy and always-on settings, which createAgent does not
   * take, are written onto the new row after it.
   */
  async duplicateAgent(original: Agent, organizationId: string, userId: string): Promise<Agent> {
    const name = await this.freeAgentName(organizationId, `Copy of ${original.name}`);
    const { alwaysOn, branding, visitorRules, ...fields } = duplicateAgentFields(original, name);
    const saved = await this.createAgent(fields as unknown as CreateAgentInput, organizationId, userId);
    const rest = { alwaysOn: alwaysOn ?? null, branding: branding ?? null, visitorRules: visitorRules ?? null };
    if (rest.alwaysOn || rest.branding || rest.visitorRules) {
      await this.agentRepository.update(saved.id, rest as any);
    }
    return Object.assign(saved, rest);
  }

  /**
   * Fetch an agent by id within an organization. With a `caller`, an
   * agent they may not read (read-rule.ts: another member's private agent,
   * a team agent outside their teams) is "not found" -- the same 404 a
   * missing id gets, never a 403, so its existence is not confirmed. A
   * `null` caller (nobody) reads organization-wide agents only. System
   * paths that act on an agent as its owner (scheduler, heartbeat,
   * runtime) call without a caller.
   */
  async getAgent(id: string, organizationId: string, caller?: { id: string } | null): Promise<Agent> {
    const agent = await this.agentRepository.findOne({
      where: { id, organizationId },
    });

    if (!agent || (caller !== undefined && !(await canRead(this.accessPolicy, caller, agent)))) {
      throw new NotFoundException(`Agent not found: ${id}`);
    }

    return agent;
  }

  /**
   * Each agent's numbers from the runs it still has (agent-run-stats.ts):
   * what the header, the list, analytics and the tech doc show, rather
   * than the lifetime counters on the agent row.
   */
  async runStats(agentIds: string[]): Promise<Map<string, AgentRunStats>> {
    return loadAgentRunStats(this.agentRepository.manager, agentIds);
  }

  /**
   * Whether `userId` may manage `agent` -- exactly what the agent manage
   * paths' assertManageable(..., { ownerManages: true }) would allow, so an
   * org admin, the agent's owner, or a lead of its team. The detail page
   * reads it to decide which manage controls to offer.
   */
  async viewerCanManage(agent: Agent, userId: string | null | undefined): Promise<boolean> {
    return canManage(this.accessPolicy, userId, agent, { ownerManages: true });
  }

  /**
   * Two agents in one organization may not share a name: a name is how a
   * person picks an agent out of a list, and how the OpenAI-compatible API
   * finds one (`findByName`). Case and surrounding spaces do not make a
   * name different. `exceptId` is the agent being renamed. The unique index
   * on ("organizationId", LOWER(name)) backs this up against a race.
   *
   * The refusal says nothing about the other agent -- not its name back,
   * owner or visibility -- since it may be someone's private agent the
   * caller cannot see (AGENT_NAME_IN_USE).
   */
  async assertNameFree(organizationId: string, name: string, exceptId?: string): Promise<void> {
    const clash = await this.agentRepository.findOne({
      where: { organizationId, name: Raw((alias) => `LOWER(TRIM(${alias})) = LOWER(TRIM(:agentName))`, { agentName: name }) },
      select: { id: true },
    });
    if (clash && clash.id !== exceptId) {
      throw new ConflictException(AGENT_NAME_IN_USE);
    }
  }

  /**
   * Save an agent; a name taken between assertNameFree and the save (two
   * creates at once) hits the unique index and gets the same answer.
   */
  private async saveNamed(agent: Agent): Promise<Agent> {
    try {
      return await this.agentRepository.save(agent);
    } catch (err: any) {
      if (String(err?.code) === '23505' && /agents_org_name/i.test(String(err?.constraint ?? err?.message ?? ''))) {
        throw new ConflictException(AGENT_NAME_IN_USE);
      }
      throw err;
    }
  }

  /**
   * `base` if no agent in the organization has that name yet, otherwise the
   * first free "base (2)", "base (3)", ... For copies and imports, which pick
   * the name themselves and should not fail on it.
   */
  async freeAgentName(organizationId: string, base: string): Promise<string> {
    for (let n = 1; n < 1000; n++) {
      const candidate = n === 1 ? base : `${base} (${n})`;
      const clash = await this.agentRepository.findOne({
        where: { organizationId, name: Raw((alias) => `LOWER(TRIM(${alias})) = LOWER(TRIM(:agentName))`, { agentName: candidate }) },
        select: { id: true },
      });
      if (!clash) return candidate;
    }
    return `${base} (${Date.now()})`;
  }

  /**
   * Resolve an agent by name (exact, case-insensitive, then slug) for
   * the OpenAI/Anthropic-compatible surfaces. Another member's private
   * agent never matches: with no `callerId` no private agent does.
   */
  async findByName(name: string, organizationId: string, callerId?: string | null): Promise<Agent | null> {
    const notOthersPrivate = `(agent.visibility IS DISTINCT FROM 'private' OR agent."createdBy" = :_me)`;
    const me = callerId ?? null;
    // Try exact match first
    let agent = await this.agentRepository
      .createQueryBuilder('agent')
      .where('agent.organizationId = :organizationId', { organizationId })
      .andWhere('agent.name = :name', { name })
      .andWhere(notOthersPrivate, { _me: me })
      .getOne();
    if (agent) return agent;

    // Try case-insensitive match
    agent = await this.agentRepository
      .createQueryBuilder('agent')
      .where('agent.organizationId = :organizationId', { organizationId })
      .andWhere('LOWER(agent.name) = LOWER(:name)', { name })
      .andWhere(notOthersPrivate, { _me: me })
      .getOne();
    if (agent) return agent;

    // Try slug match: "my-agent" matches "My Agent"
    const deslugified = name.replace(/-/g, ' ');
    agent = await this.agentRepository
      .createQueryBuilder('agent')
      .where('agent.organizationId = :organizationId', { organizationId })
      .andWhere('LOWER(agent.name) = LOWER(:name)', { name: deslugified })
      .andWhere(notOthersPrivate, { _me: me })
      .getOne();
    return agent;
  }

  /**
   * Active agents of an organization, as listed by `/v1/models`. Another
   * member's private agents are left out; with no `callerId` every
   * private agent is.
   */
  async findAllActive(organizationId: string, callerId?: string | null): Promise<Agent[]> {
    const agents = await this.agentRepository.find({
      where: { organizationId, status: AgentStatus.ACTIVE },
      order: { createdAt: 'DESC' },
    });
    // The list read rule (filterVisible): org agents, the caller's teams'
    // agents (every team's for an org owner/admin) and the caller's own
    // private ones. With no caller, org agents only. It is the same rule
    // that decides whether an agent may be RUN, so /v1/models never lists
    // a model the completion endpoint would then refuse.
    if (!callerId) return agents.filter((a) => (a.visibility ?? 'org') === 'org');
    return this.accessPolicy.filterVisible({ id: callerId }, organizationId, agents);
  }

  async getAgents(filters: AgentSearchFilters): Promise<{
    data: Agent[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const page = filters.page || 1;
    const limit = filters.limit || 20;
    const skip = (page - 1) * limit;

    const queryBuilder = this.agentRepository.createQueryBuilder('agent')
      .andWhere('agent.isTemporary = false');
    // Apply team-scope visibility BEFORE the additional filters
    // (status, search, sort, paging) so the filter participates in
    // the same WHERE block as the rest of the query.
    await this.accessPolicy.applyListFilter(queryBuilder, filters.caller, filters.organizationId, 'agent', { ownerColumn: 'createdBy' });

    if (filters.search) {
      queryBuilder.andWhere(
        '(agent.name ILIKE :search OR agent.description ILIKE :search)',
        { search: `%${filters.search}%` },
      );
    }

    if (filters.status) {
      queryBuilder.andWhere('agent.status = :status', { status: filters.status });
    }

    // The agents that have every tool of an API, ones made later included
    // (agentConfig.apiIds): the API page names them when it makes new tools.
    if (filters.allToolsOfApi) {
      queryBuilder.andWhere(`(agent."agentConfig"::jsonb -> 'apiIds') @> jsonb_build_array(CAST(:allToolsOfApi AS text))`, { allToolsOfApi: filters.allToolsOfApi });
    }

    const sortBy = filters.sortBy || 'createdAt';
    const sortOrder = filters.sortOrder || 'DESC';
    if (sortBy === 'totalExecutions') {
      // By the runs the list shows: the agent's finished runs that still
      // exist (agent-run-stats.ts), not the lifetime counter column.
      queryBuilder
        .orderBy(
          '((SELECT COUNT(*) FROM agent_runs r WHERE r."agentId" = agent.id AND r.status IN (:...finishedRunStatuses))'
            + ' + (SELECT COUNT(*) FROM agent_executions e WHERE e."agentId" = agent.id AND e.status::text IN (:...finishedRunStatuses)))',
          sortOrder,
        )
        .setParameter('finishedRunStatuses', [...FINISHED_RUN_STATUSES]);
    } else {
      queryBuilder.orderBy(`agent.${sortBy}`, sortOrder);
    }

    queryBuilder.skip(skip).take(limit);

    // The agents list page never reads `metadata`, and `metadata.versions`
    // holds every retained pipeline snapshot for the agent. Projecting the
    // columns the list response actually emits keeps a page of agents from
    // dragging the version history of every row out of Postgres.
    queryBuilder.select(AGENT_LIST_COLUMNS.map((c) => `agent.${c}`));

    const [data, total] = await queryBuilder.getManyAndCount();

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * What the person saving this agent should know, though nothing stops the
   * save: explorers in its work mode with no tool they can read with
   * (read-only-run.ts). The create and update responses carry these.
   */
  async saveWarnings(agent: Agent): Promise<string[]> {
    const warnings: string[] = [];
    if (agent.models?.strategy === 'explore_extract_patch') {
      const tools = await loadAgentTools(this.agentRepository.manager.getRepository(Tool), agent);
      const explorers = explorersWithoutReadTools(agent, tools);
      if (explorers) warnings.push(explorers);
    }
    return warnings;
  }

  async updateAgent(
    id: string,
    updateDto: UpdateAgentInput,
    organizationId: string,
    userId?: string,
  ): Promise<Agent> {
    const agent = await this.getAgent(id, organizationId, userId ? { id: userId } : undefined);

    // Permission check: admin+ can update any agent, members can only update their own
    if (userId) {
      await this.checkAgentPermission(agent, userId);
    }
    // A rename may not take another agent's name.
    if (typeof updateDto.name === 'string' && updateDto.name.trim().toLowerCase() !== (agent.name ?? '').trim().toLowerCase()) {
      await this.assertNameFree(organizationId, updateDto.name, agent.id);
    }

    // Re-validate team scoping if it's being changed on this update.
    if (userId && (updateDto.visibility !== undefined || updateDto.teamId !== undefined)) {
      const nextVis = updateDto.visibility ?? (agent as any).visibility;
      const nextTeamId = updateDto.teamId !== undefined ? updateDto.teamId : (agent as any).teamId;
      await this.accessPolicy.assertCanScopeToTeam(userId, organizationId, nextVis, nextTeamId);
    }

    // If pipeline is being updated, validate it (only for workflow mode) and auto-save a version snapshot
    const effectiveMode = updateDto.mode || agent.mode || 'workflow';
    // Positions and `data` the canvas needs, for a pipeline written over the API or MCP.
    if (updateDto.pipeline) updateDto.pipeline = withCanvasShape(updateDto.pipeline);
    if (updateDto.pipeline && effectiveMode === 'workflow') {
      this.validation.validatePipeline(updateDto.pipeline, id);

      // Auto-save previous pipeline state as a version snapshot
      if (agent.pipeline && agent.pipeline.nodes && agent.pipeline.nodes.length > 0) {
        const versions: AgentVersionSnapshot[] = agent.metadata?.versions || [];
        versions.push({
          version: agent.version,
          pipeline: JSON.parse(JSON.stringify(agent.pipeline)),
          savedAt: new Date().toISOString(),
          changelog: `Auto-saved before pipeline update`,
        });
        agent.metadata = { ...agent.metadata, versions: trimAgentVersions(versions) };
      }
    }

    this.assertWebhookUrl(updateDto.webhookUrl);
    // A schedule written through a plain update is refused here if the
    // scheduler could not run it, rather than saved and never fired.
    const nextSchedule = updateDto.settings?.schedule;
    if (nextSchedule?.enabled) repeatFor(timingOf(nextSchedule));
    this.assertCollaboration(updateDto.collaboration);
    normaliseRunnerLabels(updateDto.agentConfig);
    this.assertModels(updateDto.models);
    await this.assertToolsInOrg(updateDto.toolIds, agent.organizationId);
    await this.assertMemoryAndCapabilities(
      updateDto.memoryConfig !== undefined ? updateDto.memoryConfig : undefined,
      updateDto.agentConfig,
      agent.organizationId,
      agent.id,
    );
    // Acting as itself is Business (agent_identity); refused when newly turned on without it.
    await (this.identity ?? new AgentIdentityService()).assertMaySave(agent.organizationId, updateDto.agentConfig, agent.agentConfig);
    const retentionBefore = retentionSeconds(memorySettings(agent.memoryConfig as AgentMemoryConfig));

    // An autonomous agent's main role and its modelConfig say the same
    // thing, whichever of the two this update writes (syncMainRole).
    const next = this.modelsFor(
      effectiveMode,
      updateDto.models !== undefined ? updateDto.models : agent.models,
      updateDto.modelConfig !== undefined ? (updateDto.modelConfig as Agent['modelConfig']) : agent.modelConfig,
      updateDto.models !== undefined,
      updateDto.modelConfig !== undefined && updateDto.modelConfig !== null,
    );

    // Only the agent's owner may make it (or keep it) private; an agent
    // with no recorded owner becomes the caller's.
    const scopeChanging = updateDto.visibility !== undefined || updateDto.teamId !== undefined;
    const scope = scopeChanging
      ? resolveVisibilityWrite({
          requestedVisibility: updateDto.visibility,
          requestedTeamId: updateDto.visibility === undefined && agent.visibility !== 'team' ? undefined : updateDto.teamId,
          current: { visibility: agent.visibility, teamId: agent.teamId, ownerId: agent.createdBy ?? null },
          callerId: userId,
          noun: 'agent',
        })
      : null;

    // The agent as it will be saved must not reference a private tool or
    // agent it is not entitled to (a newly attached one, or an existing
    // one when the agent itself stops being private). Checked whenever
    // the scope or any reference changes.
    const referencesChanging =
      updateDto.toolIds !== undefined ||
      updateDto.pipeline !== undefined ||
      updateDto.collaboration !== undefined ||
      updateDto.models !== undefined ||
      updateDto.agentConfig !== undefined;
    if (scopeChanging || referencesChanging) {
      await this.assertPrivateReferencesAllowed(
        {
          id: agent.id,
          visibility: scope?.visibility ?? agent.visibility,
          createdBy: scope?.ownerId ?? agent.createdBy,
          toolIds: updateDto.toolIds ?? agent.toolIds,
          pipeline: updateDto.pipeline ?? agent.pipeline,
          collaboration: (updateDto.collaboration as Agent['collaboration']) ?? agent.collaboration,
          models: next.models,
          agentConfig: updateDto.agentConfig !== undefined ? (updateDto.agentConfig as Agent['agentConfig']) : agent.agentConfig,
        },
        organizationId,
      );
    }
    // An account of the agent's own must be one the agent may use: its
    // connection's scope covers the agent's (a private connection only for
    // an agent private to the same owner, a team one for that team's), and
    // whoever attaches it must be able to use it themselves.
    if (scopeChanging || updateDto.memoryConfig !== undefined) {
      const mc = updateDto.memoryConfig !== undefined ? updateDto.memoryConfig : agent.memoryConfig;
      await this.assertMemoryConnection(
        mc,
        {
          organizationId,
          visibility: scope?.visibility ?? agent.visibility,
          teamId: scope ? scope.teamId : agent.teamId,
          ownerUserId: scope?.ownerId ?? agent.createdBy,
        },
        mc?.credentialId && mc.credentialId !== agent.memoryConfig?.credentialId ? userId : null,
      );
    }
    // Narrowing it (to private, to a team, or to another team) would detach
    // this agent from the agents outside the new scope that call it as a
    // sub-agent, collaborator or role. Refuse and say which.
    if (scope && userId && narrowsScope(agent, scope)) {
      await assertNoSharedDependents(
        this.agentRepository.manager,
        this.accessPolicy,
        {
          noun: 'agent',
          organizationId,
          targets: [{ kind: 'agent', id: agent.id }],
          into: { visibility: scope.visibility, teamId: scope.teamId },
        },
        userId,
      );
    }
    await this.assertProvidersUsable(
      {
        modelConfig: next.modelConfig as Agent['modelConfig'],
        pipeline: updateDto.pipeline ?? agent.pipeline,
        agentConfig: updateDto.agentConfig !== undefined ? (updateDto.agentConfig as Agent['agentConfig']) : agent.agentConfig,
        collaboration: updateDto.collaboration !== undefined ? (updateDto.collaboration as Agent['collaboration']) : agent.collaboration,
        models: next.models,
      },
      agent,
      organizationId,
      userId,
    );

    const { visibility: _v, teamId: _t, ...rest } = updateDto;
    // Saving an edit is a new version; a status or sharing change, or a save
    // that changes nothing, keeps the label. A caller naming a version keeps it.
    const editedKeys = [...Object.keys(rest), 'modelConfig', 'models'];
    const definitionBefore = agentDefinition(agent, editedKeys);
    Object.assign(agent, rest);
    if (typeof rest.name === 'string') agent.name = rest.name.trim();
    agent.modelConfig = next.modelConfig as Agent['modelConfig'];
    agent.models = next.models;
    if (rest.version === undefined && agentDefinition(agent, editedKeys) !== definitionBefore) {
      agent.version = nextAgentVersion(agent.version);
    }
    if (scope) {
      agent.visibility = scope.visibility;
      agent.teamId = scope.teamId;
      if (scope.ownerId) agent.createdBy = scope.ownerId;
    }
    if (updateDto.status === AgentStatus.ACTIVE) await this.readiness.assertReady(agent, userId);
    const saved = await this.saveNamed(agent);

    // A save that writes the settings or the status moves the live
    // scheduled job to match. The timing and input live in the job, not
    // read from this row at tick time, so without this a changed time
    // was stored while the old one went on firing.
    if (updateDto.settings !== undefined || updateDto.status !== undefined) {
      await this.scheduleSyncOf()?.syncSchedule(saved);
    }

    // A changed retention applies to what the agent already saved, in
    // almyty's own store and in outside accounts alike.
    const retentionAfter = retentionSeconds(memorySettings(saved.memoryConfig as AgentMemoryConfig));
    if (retentionAfter !== retentionBefore && this.memoryAccounts) {
      await this.memoryAccounts.setAgentRetention(organizationId, saved.id, retentionAfter);
    }

    this.logger.log(`[UPDATE_AGENT] Agent updated: id=${saved.id}`);

    if (userId) {
      await this.auditService.log({
        agentId: saved.id,
        organizationId,
        userId,
        action: 'updated',
        details: { updatedFields: Object.keys(updateDto) },
      });
    }

    return saved;
  }

  async deleteAgent(id: string, organizationId: string, userId?: string): Promise<void> {
    const agent = await this.getAgent(id, organizationId, userId ? { id: userId } : undefined);

    // Permission check: admin+ can delete any agent, members can only delete their own
    if (userId) {
      await this.checkAgentPermission(agent, userId);
    }

    // Log before removal since the agent won't exist after
    if (userId) {
      await this.auditService.log({
        agentId: id,
        organizationId,
        userId,
        action: 'deleted',
        details: { name: agent.name },
      });
    }

    // Its channels go first, while they still point at it: each channel's
    // gateway (platform webhook, address), and any other gateway bound to
    // it. Left behind, a web chat kept its address taken and answered
    // requests for an agent that no longer exists.
    const removed = await this.channelsOf()?.removeAllOf(organizationId, id, userId ?? null);
    // Its push wakes stop their subscriptions at the service (a calendar
    // channel, a mail watch) and drop their secrets; the rows would go with
    // the agent, the subscriptions would not.
    await this.pushWakesOf()?.removeAllFor(id, organizationId);
    // Its scheduled job goes too; left behind it fired on until a tick
    // found the agent gone.
    await this.scheduleSyncOf()?.removeSchedule(id);
    await this.agentRepository.remove(agent);
    this.logger.log(
      `[DELETE_AGENT] Agent deleted: id=${id}` +
        (removed ? ` with ${removed.channels} channel(s) and ${removed.gateways} gateway(s)` : ''),
    );
  }

  /**
   * The channel service, or null in a positional unit spec built without
   * the container. Inside the app a failed lookup throws: deleting the
   * agent anyway would leave its channels answering.
   */
  private channelsOf(): AgentChannelsService | null {
    if (!this.moduleRef) return null;
    return this.moduleRef.get(AgentChannelsService, { strict: false });
  }

  /** The push wake service, or null in a positional unit spec built without the container. */
  private pushWakesOf(): PushWakesService | null {
    if (!this.moduleRef) return null;
    try {
      return this.moduleRef.get(PushWakesService, { strict: false });
    } catch {
      return null;
    }
  }

  /**
   * The scheduler's job sync, or null in a positional unit spec built
   * without the container. Inside the app a failed lookup throws: saving a
   * schedule change without moving the live job is the bug this guards.
   */
  private scheduleSyncOf(): AgentScheduleSync | null {
    if (!this.moduleRef) return null;
    return this.moduleRef.get<string, AgentScheduleSync>(AGENT_SCHEDULE_SYNC, { strict: false });
  }

  async activateAgent(id: string, organizationId: string, userId?: string): Promise<Agent> {
    const agent = await this.getAgent(id, organizationId, userId ? { id: userId } : undefined);
    if (userId) await this.checkAgentPermission(agent, userId);
    await this.readiness.assertReady(agent, userId);

    agent.status = AgentStatus.ACTIVE;
    const saved = await this.agentRepository.save(agent);
    this.logger.log(`[ACTIVATE_AGENT] Agent activated: id=${id}`);
    // A schedule left on while the agent was inactive starts firing again.
    await this.scheduleSyncOf()?.syncSchedule(saved);

    if (userId) {
      await this.auditService.log({ agentId: id, organizationId, userId, action: 'activated' });
    }

    return saved;
  }

  async deactivateAgent(id: string, organizationId: string, userId?: string): Promise<Agent> {
    const agent = await this.getAgent(id, organizationId, userId ? { id: userId } : undefined);
    if (userId) await this.checkAgentPermission(agent, userId);
    agent.status = AgentStatus.INACTIVE;
    const saved = await this.agentRepository.save(agent);
    this.logger.log(`[DEACTIVATE_AGENT] Agent deactivated: id=${id}`);
    // Its schedule stops firing now, not at its next tick.
    await this.scheduleSyncOf()?.syncSchedule(saved);

    if (userId) {
      await this.auditService.log({ agentId: id, organizationId, userId, action: 'deactivated' });
    }

    return saved;
  }

  async getReadiness(id: string, organizationId: string, userId: string) {
    // Reading the readiness takes reading the agent: getAgent answers an
    // agent the caller may not read with the not-found a missing one gets.
    const agent = await this.getAgent(id, organizationId, { id: userId });
    return this.readiness.inspect(agent, userId);
  }

  /**
   * Execution history for an agent.
   *
   * `limit` comes straight off the query string, so it is clamped to the same
   * ceiling the other list endpoints use. `nodeResults` stays in the
   * projection — the overview tab renders routing attribution out of it.
   */
  async getAgentExecutions(
    agentId: string,
    organizationId: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{
    data: AgentExecution[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    // Verify agent exists
    await this.getAgent(agentId, organizationId);

    const take = Math.min(
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_EXECUTIONS_PAGE_SIZE,
      MAX_EXECUTIONS_PAGE_SIZE,
    );
    const currentPage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const skip = (currentPage - 1) * take;
    const [data, total] = await this.agentExecutionRepository.findAndCount({
      where: { agentId, organizationId },
      order: { createdAt: 'DESC' },
      skip,
      take,
    });

    return {
      data,
      total,
      page: currentPage,
      limit: take,
      totalPages: Math.ceil(total / take),
    };
  }

  // ── Version Management ──

  async saveVersion(agentId: string, organizationId: string, changelog?: string, userId?: string): Promise<void> {
    const agent = await this.getAgent(agentId, organizationId, userId ? { id: userId } : undefined);
    if (userId) await this.checkAgentPermission(agent, userId);
    const versions: AgentVersionSnapshot[] = agent.metadata?.versions || [];
    versions.push({
      version: agent.version,
      pipeline: JSON.parse(JSON.stringify(agent.pipeline)),
      savedAt: new Date().toISOString(),
      changelog: changelog || `Version ${agent.version}`,
    });
    await this.agentRepository.update(agentId, {
      metadata: { ...agent.metadata, versions: trimAgentVersions(versions) },
    });
    this.logger.log(`[SAVE_VERSION] Saved version for agent=${agentId}, retained versions=${trimAgentVersions(versions).length}`);

    if (userId) {
      await this.auditService.log({
        agentId, organizationId, userId,
        action: 'version_saved',
        details: { version: agent.version, changelog },
      });
    }
  }

  async rollbackToVersion(agentId: string, organizationId: string, versionIndex: number, userId?: string): Promise<Agent> {
    const agent = await this.getAgent(agentId, organizationId, userId ? { id: userId } : undefined);
    if (userId) await this.checkAgentPermission(agent, userId);
    const versions: AgentVersionSnapshot[] = agent.metadata?.versions || [];
    if (versionIndex < 0 || versionIndex >= versions.length) {
      throw new BadRequestException('Invalid version index');
    }

    // Save the current pipeline state before rolling back so the rollback itself can be undone
    if (agent.pipeline && agent.pipeline.nodes && agent.pipeline.nodes.length > 0) {
      versions.push({
        version: agent.version,
        pipeline: JSON.parse(JSON.stringify(agent.pipeline)),
        savedAt: new Date().toISOString(),
        changelog: `Auto-saved before rollback to version index ${versionIndex}`,
      });
    }

    const targetVersion = versions[versionIndex];
    agent.pipeline = JSON.parse(JSON.stringify(targetVersion.pipeline));
    agent.version = targetVersion.version;
    agent.metadata = { ...agent.metadata, versions: trimAgentVersions(versions) };
    const saved = await this.agentRepository.save(agent);
    this.logger.log(`[ROLLBACK] Agent=${agentId} rolled back to version index=${versionIndex}, retained versions=${agent.metadata.versions.length}`);

    if (userId) {
      await this.auditService.log({
        agentId, organizationId, userId,
        action: 'rolled_back',
        details: { versionIndex, targetVersion: targetVersion.version, totalVersions: versions.length },
      });
    }

    return saved;
  }

  async getVersionHistory(agentId: string, organizationId: string): Promise<AgentVersionSnapshot[]> {
    const agent = await this.getAgent(agentId, organizationId);
    return agent.metadata?.versions || [];
  }

  // ── Templates ──

  getTemplates(): AgentTemplate[] {
    return getAgentTemplates();
  }

  /**
   * The caller's own draft agent made from a catalog template: what a
   * "Build this" link (`?template=<id>`) lands on after sign-up or sign-in.
   *
   * Only a catalog id is used; anything else is a 404 the page ignores. The
   * draft takes the template's words (name, description, personality,
   * instructions), steps and the tools it ships (code in the catalog, such
   * as ask-me-first's time check; toolsForTemplate), and nothing else: no
   * connections, credentials, memory or channels, so nobody's access
   * travels with it. `models` is the caller's choice among their own
   * organization's connections (the page picks one) and goes through
   * createAgent's checks like any new agent's.
   *
   * Signing in twice (the sign-up tab and the confirmation tab both do)
   * must not leave two drafts: a draft this user made from the same
   * template within the last day is returned instead of a new one.
   */
  async createFromTemplate(
    templateId: string,
    organizationId: string,
    userId: string,
    options: { models?: CreateAgentInput['models']; settings?: Record<string, number>; handoff?: string | null } = {},
  ): Promise<{ agent: Agent; created: boolean }> {
    // `settings`: what the visitor changed on the try page (travel time),
    // whole numbers the template declares, written into its instructions.
    // `handoff`: the same, sealed by the try page (template-handoff.ts).
    const carried = { ...handoffSettings(templateId, options.handoff), ...(options.settings ?? {}) };
    const template = renderAgentTemplate(templateId, carried);
    if (!template) throw new NotFoundException('There is no example with that id.');

    const since = new Date(Date.now() - TEMPLATE_DRAFT_REUSE_MS);
    const existing = await this.agentRepository
      .createQueryBuilder('agent')
      .where('agent.organizationId = :organizationId', { organizationId })
      .andWhere('agent.createdBy = :userId', { userId })
      .andWhere('agent.status = :status', { status: AgentStatus.DRAFT })
      .andWhere('agent.createdAt >= :since', { since })
      .andWhere(`(agent.metadata::jsonb ->> :key) = :templateId`, { key: AGENT_TEMPLATE_METADATA_KEY, templateId: template.id })
      .orderBy('agent.createdAt', 'DESC')
      .getOne();
    if (existing) return { agent: existing, created: false };

    const mode = template.mode ?? (template.pipeline.nodes.length > 0 ? 'workflow' : 'autonomous');
    const toolIds = mode === 'autonomous' ? await this.templateTools(template, organizationId, userId) : [];
    const agent = await this.createAgent(
      {
        name: await this.freeAgentName(organizationId, template.name),
        description: template.description,
        status: AgentStatus.DRAFT,
        mode,
        pipeline: mode === 'workflow' ? JSON.parse(JSON.stringify(template.pipeline)) : undefined,
        personality: template.personality,
        instructions: template.instructions,
        ...(toolIds.length ? { toolIds } : {}),
        ...(mode === 'autonomous' && options.models ? { models: options.models } : {}),
        visibility: 'private',
        metadata: { [AGENT_TEMPLATE_METADATA_KEY]: template.id },
      } as CreateAgentInput,
      organizationId,
      userId,
    );
    return { agent, created: true };
  }

  /** The tools a template ships, made (or found) in the organization. */
  private async templateTools(template: AgentTemplate, organizationId: string, userId: string): Promise<string[]> {
    if (!template.tools?.length) return [];
    const tools = this.moduleRef?.get(ToolsService, { strict: false });
    if (!tools) throw new BadRequestException('This example brings a tool, and tools cannot be made here');
    return toolsForTemplate(template, organizationId, userId, {
      tools: this.agentRepository.manager.getRepository(Tool),
      createTool: (dto, org, user) => tools.createTool(dto as any, org, user),
    });
  }

  // ── Import / Export ──

  async exportAgent(agentId: string, organizationId: string): Promise<any> {
    const agent = await this.getAgent(agentId, organizationId);
    return {
      name: agent.name,
      description: agent.description,
      pipeline: agent.pipeline,
      variables: agent.variables,
      settings: agent.settings,
      version: agent.version,
      exportedAt: new Date().toISOString(),
      exportVersion: '1.0',
    };
  }

  async importAgent(data: any, organizationId: string, userId: string): Promise<Agent> {
    if (!data || !data.pipeline) {
      throw new BadRequestException('Import data must contain a pipeline');
    }
    return this.createAgent(
      {
        name: await this.freeAgentName(organizationId, (data.name || 'Imported Agent') + ' (Imported)'),
        description: data.description,
        pipeline: data.pipeline,
        variables: data.variables,
        settings: data.settings,
      },
      organizationId,
      userId,
    );
  }

  // ── Cost Estimation ──

  /**
   * Estimate the cost per invocation of an agent pipeline based on its nodes.
   * LLM cost is estimated per call based on the model/provider:
   *   - Claude (Anthropic): ~2-4 cents per call
   *   - GPT-4 class (OpenAI): ~3-8 cents per call
   *   - GPT-3.5 / smaller models: ~0.2-1 cent per call
   *   - Unknown/unset: ~1-5 cents per call (conservative range)
   * Tool calls add a small fixed cost (~0.1 cents each).
   */
  async estimateCost(agentId: string, organizationId: string): Promise<EstimatedCost> {
    const agent = await this.getAgent(agentId, organizationId);
    return estimateAgentCost(agent);
  }

  /**
   * The manage gate for an agent (read-rule.ts): an agent the caller may
   * not read is the not-found a missing agent gets; one they may read but
   * not manage is a 403. The creator can always modify their own agent;
   * otherwise org owner/admin pass, team-scoped agents need a team lead.
   */
  private async checkAgentPermission(agent: Agent, userId: string): Promise<void> {
    await assertManageable(this.accessPolicy, userId, agent, 'Agent', { ownerManages: true });
  }

  /**
   * Validate pipeline:
   * - Must have exactly 1 input node
   * - Must have exactly 1 output node
   * - Must have no cycles (topological sort)
   * - All edges must reference existing nodes
   * - Condition nodes must have exactly 2 outgoing edges with sourceHandle 'true' and 'false'
   * - Merge nodes must have 2+ incoming edges
   * - Parallel nodes should have 2+ outgoing edges
   * - Sub-agent references must exist and not reference self
   */
}

/**
 * The machine an agent's runner-backed tools run on: label requirements
 * (`gpu=yes`) typed as text or sent as an object, stored as an object.
 * Empty clears them. A malformed entry is a 400 naming it.
 */
export function normaliseRunnerLabels(agentConfig: { runnerLabels?: Record<string, string> | string } | null | undefined): void {
  if (!agentConfig || agentConfig.runnerLabels === undefined) return;
  const labels = parseLabelRequirements(agentConfig.runnerLabels);
  if (Object.keys(labels).length > 0) agentConfig.runnerLabels = labels;
  else delete agentConfig.runnerLabels;
}
