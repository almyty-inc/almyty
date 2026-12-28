import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Version } from 'typeorm-versions';

import { Agent, AgentPipelineNode } from '../../entities/agent.entity';
import { AgentRun } from '../../entities/agent-run.entity';
import { AgentFile } from '../../entities/file.entity';
import { ApprovalRequest, ApprovalStatus } from '../../entities/approval-request.entity';
import { LlmProvider } from '../../entities/llm-provider.entity';
import { Organization } from '../../entities/organization.entity';
import { Tool } from '../../entities/tool.entity';
import { AgentsService } from './agents.service';
import { AgentConstraintsService } from '../agent-constraints/agent-constraints.service';
import { BUILT_IN_TOOLS } from './agent-runtime.service';
import { isOthersPrivate } from '../../common/authorization/private-visibility';
import { usableProviders } from '../llm-providers/private-provider';
import { AccessPolicyService } from '../../common/authorization/access-policy.service';
import { readAlwaysOn } from './always-on/always-on.types';
import { EMPTY_RUN_STATS } from './agent-run-stats';
import { formatCost, formatDuration } from '../../common/utils/format';

// ── Document shape ──

export interface TechDocModelEntry {
  /** Where this model reference lives on the agent. */
  source: string;
  providerId: string | null;
  providerName: string | null;
  providerType: string | null;
  model: string | null;
  temperature: number | null;
  maxTokens: number | null;
}

export interface TechDocToolEntry {
  id: string;
  name: string | null;
  type: string | null;
  description: string | null;
  /** Name of the source API for auto-generated tools, if any. */
  apiSource: string | null;
  /** Where the agent references this tool (agent tool list / pipeline node). */
  referencedBy: string[];
}

export interface TechDocBuiltInToolEntry {
  name: string;
  description: string;
}

export interface AgentTechnicalDocumentation {
  documentType: 'agent-technical-documentation';
  standard: 'EU AI Act Annex IV (informative mapping)';
  generatedAt: string;
  generalDescription: {
    id: string;
    name: string;
    description: string | null;
    purpose: string | null;
    mode: 'workflow' | 'autonomous';
    status: string;
    version: string;
    organization: { id: string; name: string | null };
    visibility: string | null;
    createdAt: Date | null;
    updatedAt: Date | null;
  };
  modelAndProviders: {
    models: TechDocModelEntry[];
    providers: Array<{ id: string; name: string; type: string }>;
    contextCompaction: { enabled: boolean; strategy: string | null };
  };
  capabilitiesAndTools: {
    tools: TechDocToolEntry[];
    unresolvedToolIds: string[];
    builtInTools: TechDocBuiltInToolEntry[];
    canCallAgents: boolean;
    canCreateAgents: boolean;
    pipelineSummary: {
      nodeCount: number;
      edgeCount: number;
      nodeTypes: Record<string, number>;
    } | null;
    collaboration: { strategy: string; participantCount: number; agentCount: number; modelCount: number } | null;
  };
  humanOversight: {
    approvalGate: {
      requestApprovalToolAvailable: boolean;
      note: string;
    };
    approvalHistory: {
      total: number;
      pending: number;
      approved: number;
      rejected: number;
      expired: number;
    };
    constraints: {
      promptInjectionEnabled: boolean;
      autoLearnEnabled: boolean;
      total: number;
      active: number;
      rules: Array<{ rule: string; origin: string; active: boolean; createdAt: Date }>;
    };
    verification: {
      enabled: boolean;
      policy: string | null;
      triggers: string[] | null;
      checkerCount: number;
      pipelineVerifyNodes: number;
    };
  };
  dataGovernance: {
    memory: { enabled: boolean; autoSave: boolean; scopes: string[] };
    fileAttachments: { count: number };
    inputs: {
      webhook: { configured: boolean };
      schedule: { enabled: boolean; intervalMinutes: number | null };
      alwaysOn: { enabled: boolean; intervalMinutes: number | null };
    };
  };
  loggingAndTraceability: {
    executions: {
      total: number;
      /** Runs that finished, whatever their answer's check said. */
      successful: number;
      /** Kept for readers of the old field; the same number as `completedPercent`. */
      successRatePercent: number;
      completedPercent: number;
      /** Finished runs a checker gave a verdict on, and how many passed (null percent when none was checked). */
      checked: number;
      checksPassed: number;
      checksPassedPercent: number | null;
      averageExecutionTimeMs: number;
      totalCostUsd: number;
      lastExecutedAt: Date | null;
    };
    autonomousRuns: { total: number };
    auditLog: { available: boolean; endpoint: string };
    entityVersioning: { available: boolean; mechanism: string; note: string };
  };
  changeHistory: Array<{
    version: string;
    savedAt: string;
    changelog: string;
    nodeCount: number;
  }>;
  /**
   * The agent's own edit history (typeorm-versions snapshots), newest
   * first: an edit made without "Save version" is still a change, and the
   * section said "No saved version snapshots" right after one.
   */
  recordedEdits?: Array<{
    at: string;
    change: 'Created' | 'Edited' | 'Deleted';
    fields: string[];
  }>;
  disclaimer: string;
}

/**
 * One Markdown table cell from any text: line breaks flattened, pipes
 * escaped and HTML neutralised. A tool description with a newline or raw
 * HTML (an imported API's `<p>...</p>`) split or swallowed the row.
 */
export function markdownCell(text: string): string {
  return text
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .trim();
}

/** Snapshot fields that change on every save and say nothing about the agent. */
const NOISE_FIELDS = new Set([
  'updatedAt', 'createdAt', 'version', 'metadata', 'totalExecutions', 'successfulExecutions',
  'checkedExecutions', 'passedCheckExecutions', 'averageExecutionTime', 'totalCost', 'lastExecutedAt',
]);

/** `part` of `whole` as a percent with one decimal, or null when `whole` is zero. */
function percentOf(part: number | null | undefined, whole: number | null | undefined): number | null {
  if (!whole) return null;
  return Math.round(((part ?? 0) / whole) * 1000) / 10;
}
/** The top-level fields that differ between two snapshots of the agent. */
export function changedFields(before: Record<string, any> | null, after: Record<string, any> | null): string[] {
  if (!before || !after) return [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((k) => !NOISE_FIELDS.has(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .sort();
}

const DISCLAIMER =
  'This document was machine-generated by almyty from the agent configuration and ' +
  'operational records at the time of export. It is an informative aid mapped to the ' +
  'structure of EU AI Act Annex IV; it is not a conformity assessment. The deployer ' +
  'remains responsible for their own risk classification, conformity assessment, and ' +
  'any legally required technical documentation.';

const CHANGE_HISTORY_LIMIT = 10;

/**
 * Assembles an EU AI Act Annex-IV-style technical documentation export
 * ("agent card") for a single agent, reusing what almyty already knows:
 * model/provider config, tools, constraints, memory config, oversight
 * (request_approval + approvals history), schedule/webhook inputs and
 * version history. Also renders the same data as Markdown.
 */
@Injectable()
export class AgentTechDocHelper {
  constructor(
    private readonly agentsService: AgentsService,
    private readonly constraintsService: AgentConstraintsService,
    @InjectRepository(Tool)
    private readonly toolRepository: Repository<Tool>,
    @InjectRepository(LlmProvider)
    private readonly llmProviderRepository: Repository<LlmProvider>,
    @InjectRepository(Organization)
    private readonly organizationRepository: Repository<Organization>,
    @InjectRepository(AgentRun)
    private readonly runRepository: Repository<AgentRun>,
    @InjectRepository(ApprovalRequest)
    private readonly approvalRepository: Repository<ApprovalRequest>,
    @InjectRepository(AgentFile)
    private readonly fileRepository: Repository<AgentFile>,
    @Optional() private readonly accessPolicy?: AccessPolicyService,
  ) {}

  /**
   * `viewerId` is who is reading. The agent itself 404s when it is another
   * member's private agent, and another member's private provider or tool
   * it references is not named (see resolveProviders / collectTools). No
   * viewer cannot own anything private, so nothing private is named.
   */
  async build(agentId: string, organizationId: string, viewerId: string | null): Promise<AgentTechnicalDocumentation> {
    // Throws NotFoundException (404) for missing agents — reuse the canonical lookup.
    const agent = await this.agentsService.getAgent(agentId, organizationId, viewerId ? { id: viewerId } : null);
    const runStats = (await this.agentsService.runStats([agent.id])).get(agent.id) ?? EMPTY_RUN_STATS;
    const organization = await this.organizationRepository.findOne({ where: { id: organizationId } });

    const nodes: AgentPipelineNode[] = agent.pipeline?.nodes ?? [];
    const edges = agent.pipeline?.edges ?? [];

    const modelEntries = this.collectModelEntries(agent, nodes);
    await this.resolveProviders(modelEntries, organizationId, viewerId);

    const { tools, unresolvedToolIds } = await this.collectTools(agent, nodes, organizationId, viewerId);

    const [approvalCounts, constraints, runCount, fileCount] = await Promise.all([
      this.countApprovals(agentId, organizationId),
      this.constraintsService.list(organizationId, agentId),
      this.runRepository.count({ where: { agentId, organizationId } }),
      this.fileRepository.count({ where: { agentId, organizationId } }),
    ]);

    const isAutonomous = agent.mode === 'autonomous';
    const verify = agent.agentConfig?.verify;
    const pipelineVerifyNodes = nodes.filter((n) => n.type === 'verify').length;
    const schedule = agent.settings?.schedule as
      | { enabled?: boolean; intervalMinutes?: number }
      | undefined;

    const nodeTypes: Record<string, number> = {};
    for (const node of nodes) {
      nodeTypes[node.type] = (nodeTypes[node.type] ?? 0) + 1;
    }

    const versions = (agent.metadata?.versions ?? []) as Array<{
      version: string;
      savedAt: string;
      changelog: string;
      pipeline?: { nodes?: unknown[] };
    }>;

    const providers = [
      ...new Map(
        modelEntries
          .filter((e) => e.providerId && e.providerName)
          .map((e) => [
            e.providerId as string,
            { id: e.providerId as string, name: e.providerName as string, type: e.providerType ?? 'unknown' },
          ]),
      ).values(),
    ];

    return {
      documentType: 'agent-technical-documentation',
      standard: 'EU AI Act Annex IV (informative mapping)',
      generatedAt: new Date().toISOString(),

      generalDescription: {
        id: agent.id,
        name: agent.name,
        description: agent.description ?? null,
        purpose: agent.instructions || agent.description || null,
        mode: agent.mode,
        status: agent.status,
        version: agent.version,
        organization: { id: organizationId, name: organization?.name ?? null },
        visibility: agent.visibility ?? null,
        createdAt: agent.createdAt ?? null,
        updatedAt: agent.updatedAt ?? null,
      },

      modelAndProviders: {
        models: modelEntries,
        providers,
        contextCompaction: {
          enabled: !!agent.modelConfig?.compaction?.enabled,
          strategy: agent.modelConfig?.compaction?.strategy ?? null,
        },
      },

      capabilitiesAndTools: {
        tools,
        unresolvedToolIds,
        builtInTools: this.collectBuiltInTools(agent),
        canCallAgents: !!agent.agentConfig?.canCallAgents,
        canCreateAgents: !!agent.agentConfig?.canCreateAgents,
        pipelineSummary: isAutonomous
          ? null
          : { nodeCount: nodes.length, edgeCount: edges.length, nodeTypes },
        collaboration: agent.collaboration?.strategy
          ? {
              strategy: agent.collaboration.strategy,
              participantCount: agent.collaboration.participants?.length ?? 0,
              agentCount: (agent.collaboration.participants ?? []).filter((p) => p.kind === 'agent').length,
              modelCount: (agent.collaboration.participants ?? []).filter((p) => p.kind === 'model').length,
            }
          : null,
      },

      humanOversight: {
        approvalGate: {
          requestApprovalToolAvailable: isAutonomous,
          note: isAutonomous
            ? 'The built-in request_approval tool pauses the run (WAITING_APPROVAL) until an authorized user approves or rejects. Rejection cancels the run.'
            : 'Workflow (pipeline) agents execute a fixed DAG; the request_approval built-in tool is only injected into autonomous runs.',
        },
        approvalHistory: approvalCounts,
        constraints: {
          promptInjectionEnabled: !!agent.agentConfig?.constraints?.enabled,
          autoLearnEnabled: !!agent.agentConfig?.constraints?.autoLearn,
          total: constraints.length,
          active: constraints.filter((c) => c.active).length,
          rules: constraints.map((c) => ({
            rule: c.rule,
            origin: c.origin,
            active: c.active,
            createdAt: c.createdAt,
          })),
        },
        verification: {
          enabled: !!verify?.enabled || pipelineVerifyNodes > 0,
          policy: verify?.policy ?? null,
          triggers: verify?.triggers ?? null,
          checkerCount: this.collectVerifyCheckers(agent, nodes).length,
          pipelineVerifyNodes,
        },
      },

      dataGovernance: {
        memory: {
          enabled: !!agent.memoryConfig?.enabled,
          autoSave: !!agent.memoryConfig?.autoSave,
          scopes: agent.memoryConfig?.scopes ?? [],
        },
        fileAttachments: { count: fileCount },
        inputs: {
          webhook: { configured: !!agent.webhookUrl },
          schedule: {
            enabled: !!schedule?.enabled,
            intervalMinutes: schedule?.intervalMinutes ?? null,
          },
          alwaysOn: {
            enabled: !!readAlwaysOn(agent.alwaysOn)?.enabled,
            intervalMinutes: readAlwaysOn(agent.alwaysOn)?.wakeOn.timer?.everyMinutes ?? null,
          },
        },
      },

      loggingAndTraceability: {
        executions: {
          // From the runs the agent still has (agent-run-stats.ts), not the
          // lifetime counters a deleted or swept run leaves behind.
          total: runStats.runs,
          successful: runStats.completed,
          successRatePercent: percentOf(runStats.completed, runStats.runs) ?? 0,
          completedPercent: percentOf(runStats.completed, runStats.runs) ?? 0,
          checked: runStats.checked,
          checksPassed: runStats.checksPassed,
          checksPassedPercent: percentOf(runStats.checksPassed, runStats.checked),
          averageExecutionTimeMs: runStats.averageRunTimeMs,
          totalCostUsd: runStats.totalCost,
          lastExecutedAt: agent.lastExecutedAt ?? null,
        },
        autonomousRuns: { total: runCount },
        auditLog: {
          available: true,
          endpoint: `/agents/${agent.id}/audit-log`,
        },
        entityVersioning: {
          available: true,
          mechanism: 'typeorm-versions',
          note: 'Every create/update/delete of the agent entity is snapshotted automatically and retrievable via the versions API.',
        },
      },

      changeHistory: versions
        .slice(-CHANGE_HISTORY_LIMIT)
        .reverse()
        .map((v) => ({
          version: v.version,
          savedAt: v.savedAt,
          changelog: v.changelog,
          nodeCount: v.pipeline?.nodes?.length ?? 0,
        })),

      recordedEdits: await this.recordedEdits(agent.id),

      disclaimer: DISCLAIMER,
    };
  }

  /**
   * The newest edits of the agent from its entity snapshots, each with the
   * fields it changed. Best effort: without the versions table the section
   * falls back to the saved versions alone.
   */
  private async recordedEdits(agentId: string): Promise<NonNullable<AgentTechnicalDocumentation['recordedEdits']>> {
    try {
      const snapshots = await this.runRepository.manager.getRepository(Version).find({
        where: { itemType: 'Agent', itemId: agentId },
        order: { timestamp: 'DESC' },
        take: CHANGE_HISTORY_LIMIT + 1,
      });
      const words = { INSERT: 'Created', UPDATE: 'Edited', REMOVE: 'Deleted' } as const;
      return snapshots.slice(0, CHANGE_HISTORY_LIMIT).map((v, i) => ({
        at: new Date(v.timestamp).toISOString(),
        change: words[v.event as keyof typeof words] ?? 'Edited',
        fields: v.event === 'UPDATE' ? changedFields(snapshots[i + 1]?.object ?? null, v.object ?? null) : [],
      }));
    } catch {
      return [];
    }
  }

  /** Render the structured document as human-readable Markdown. */
  renderMarkdown(doc: AgentTechnicalDocumentation): string {
    const g = doc.generalDescription;
    const lines: string[] = [];
    const fmt = (v: unknown): string => {
      if (v === null || v === undefined || v === '') return '—';
      if (v instanceof Date) return v.toISOString();
      return String(v);
    };
    const cell = (v: unknown): string => markdownCell(fmt(v));

    lines.push(`# Technical Documentation: ${g.name}`);
    lines.push('');
    lines.push(`_${doc.standard}. Generated ${doc.generatedAt} by almyty._`);
    lines.push('');

    lines.push('## 1. General Description');
    lines.push('');
    lines.push(`- **Agent ID**: ${g.id}`);
    lines.push(`- **Name**: ${g.name}`);
    lines.push(`- **Description**: ${fmt(g.description)}`);
    lines.push(`- **Intended purpose**: ${fmt(g.purpose)}`);
    lines.push(`- **Mode**: ${g.mode}`);
    lines.push(`- **Status**: ${g.status}`);
    lines.push(`- **Current version**: ${g.version}`);
    lines.push(`- **Organization**: ${fmt(g.organization.name)} (${g.organization.id})`);
    lines.push(`- **Created**: ${fmt(g.createdAt)}`);
    lines.push(`- **Last updated**: ${fmt(g.updatedAt)}`);
    lines.push('');

    lines.push('## 2. Models and Providers');
    lines.push('');
    if (doc.modelAndProviders.models.length === 0) {
      lines.push('No LLM model configuration found on this agent.');
    } else {
      lines.push('| Source | Provider | Type | Model | Temperature | Max tokens |');
      lines.push('|---|---|---|---|---|---|');
      for (const m of doc.modelAndProviders.models) {
        lines.push(
          `| ${cell(m.source)} | ${cell(m.providerName)} | ${cell(m.providerType)} | ${cell(m.model)} | ${cell(m.temperature)} | ${cell(m.maxTokens)} |`,
        );
      }
    }
    lines.push('');
    lines.push(
      `Context compaction: ${doc.modelAndProviders.contextCompaction.enabled ? `enabled (${fmt(doc.modelAndProviders.contextCompaction.strategy)})` : 'disabled'}.`,
    );
    lines.push('');

    const c = doc.capabilitiesAndTools;
    lines.push('## 3. Capabilities and Tools');
    lines.push('');
    if (c.tools.length === 0) {
      lines.push('No user-defined tools are attached to this agent.');
    } else {
      lines.push('| Tool | Type | API source | Description | Referenced by |');
      lines.push('|---|---|---|---|---|');
      for (const t of c.tools) {
        lines.push(
          `| ${cell(t.name)} | ${cell(t.type)} | ${cell(t.apiSource)} | ${cell(t.description)} | ${cell(t.referencedBy.join('; '))} |`,
        );
      }
    }
    if (c.unresolvedToolIds.length > 0) {
      lines.push('');
      lines.push(`Unresolved tool references (deleted or inaccessible): ${c.unresolvedToolIds.join(', ')}`);
    }
    lines.push('');
    if (c.builtInTools.length > 0) {
      lines.push('Built-in tools:');
      lines.push('');
      for (const b of c.builtInTools) {
        lines.push(`- **${b.name}**: ${b.description}`);
      }
      lines.push('');
    }
    lines.push(`- Can invoke other agents: ${c.canCallAgents ? 'yes' : 'no'}`);
    lines.push(`- Can create temporary agents: ${c.canCreateAgents ? 'yes' : 'no'}`);
    if (c.pipelineSummary) {
      const types = Object.entries(c.pipelineSummary.nodeTypes)
        .map(([k, v]) => `${k} ×${v}`)
        .join(', ');
      lines.push(
        `- Pipeline: ${c.pipelineSummary.nodeCount} nodes, ${c.pipelineSummary.edgeCount} edges (${types || 'empty'})`,
      );
    }
    if (c.collaboration) {
      const { strategy, participantCount, agentCount, modelCount } = c.collaboration;
      lines.push(
        `- Collaboration: ${strategy} with ${participantCount} participants (${agentCount} agents, ${modelCount} models)`,
      );
    }
    lines.push('');

    const h = doc.humanOversight;
    lines.push('## 4. Human Oversight');
    lines.push('');
    lines.push(
      `- request_approval tool available: ${h.approvalGate.requestApprovalToolAvailable ? 'yes' : 'no'}`,
    );
    lines.push(`- ${h.approvalGate.note}`);
    lines.push(
      `- Approval history: ${h.approvalHistory.total} total (${h.approvalHistory.approved} approved, ${h.approvalHistory.rejected} rejected, ${h.approvalHistory.pending} pending, ${h.approvalHistory.expired} expired)`,
    );
    lines.push(
      `- Constraints: ${h.constraints.active} active of ${h.constraints.total} (prompt injection ${h.constraints.promptInjectionEnabled ? 'on' : 'off'}, auto-learn ${h.constraints.autoLearnEnabled ? 'on' : 'off'})`,
    );
    for (const r of h.constraints.rules.filter((x) => x.active)) {
      lines.push(`  - [${r.origin}] ${r.rule}`);
    }
    lines.push(
      `- Verification: ${h.verification.enabled ? 'enabled' : 'disabled'}${h.verification.policy ? ` (policy: ${h.verification.policy})` : ''}, ${h.verification.checkerCount} checkers, ${h.verification.pipelineVerifyNodes} pipeline verify nodes`,
    );
    lines.push('');

    const d = doc.dataGovernance;
    lines.push('## 5. Data Governance');
    lines.push('');
    lines.push(
      `- Long-term memory: ${d.memory.enabled ? 'enabled' : 'disabled'}${d.memory.enabled ? ` (auto-save ${d.memory.autoSave ? 'on' : 'off'}${d.memory.scopes.length ? `, scopes: ${d.memory.scopes.join(', ')}` : ''})` : ''}`,
    );
    lines.push(`- File attachments: ${d.fileAttachments.count}`);
    lines.push(`- Webhook trigger: ${d.inputs.webhook.configured ? 'configured' : 'not configured'}`);
    lines.push(
      `- Schedule: ${d.inputs.schedule.enabled ? `every ${d.inputs.schedule.intervalMinutes} minutes` : 'disabled'}`,
    );
    lines.push(
      `- Always on: ${d.inputs.alwaysOn.enabled ? (d.inputs.alwaysOn.intervalMinutes ? `wakes every ${d.inputs.alwaysOn.intervalMinutes} minutes and on events` : 'wakes on events') : 'off'}`,
    );
    lines.push('');

    const l = doc.loggingAndTraceability;
    lines.push('## 6. Logging and Traceability');
    lines.push('');
    lines.push(
      `- Pipeline executions: ${l.executions.total} total, ${l.executions.successful} completed (${l.executions.completedPercent}%)`,
    );
    if (l.executions.checksPassedPercent !== null) {
      // "No contradictions found", not "passed": a pass means the check found no
      // mismatch with the tool results, not that the answer is right.
      const checked = l.executions.checked;
      lines.push(
        `- No contradictions found: ${l.executions.checksPassed} of ${checked} checked run${checked === 1 ? '' : 's'} (${l.executions.checksPassedPercent}%). The check compares an answer's names, dates, versions, ids, counts and labels with what the tools returned; it can't confirm everything an answer says.`,
      );
    }
    lines.push(`- Autonomous runs: ${l.autonomousRuns.total}`);
    // Read as the dashboard reads them; the JSON form keeps the exact numbers.
    lines.push(`- Average execution time: ${formatDuration(l.executions.averageExecutionTimeMs)}`);
    lines.push(`- Accumulated cost: ${formatCost(l.executions.totalCostUsd)}`);
    lines.push(`- Last executed: ${fmt(l.executions.lastExecutedAt)}`);
    lines.push(`- Audit log: available at \`${l.auditLog.endpoint}\``);
    lines.push(`- Entity versioning: ${l.entityVersioning.mechanism} — ${l.entityVersioning.note}`);
    lines.push('');

    lines.push('## 7. Change History');
    lines.push('');
    const edits = doc.recordedEdits ?? [];
    if (doc.changeHistory.length === 0 && edits.length === 0) {
      lines.push('No saved versions and no recorded edits.');
    }
    if (edits.length > 0) {
      lines.push('Recorded edits (every save of the agent is snapshotted; who made each one is on the audit trail):');
      lines.push('');
      lines.push('| When | Change | Fields changed |');
      lines.push('|---|---|---|');
      for (const e of edits) {
        lines.push(`| ${cell(e.at)} | ${cell(e.change)} | ${cell(e.fields.length ? e.fields.join(', ') : null)} |`);
      }
      lines.push('');
    }
    if (doc.changeHistory.length > 0) {
      lines.push('Saved versions:');
      lines.push('');
      lines.push('| Version | Saved at | Changelog | Pipeline nodes |');
      lines.push('|---|---|---|---|');
      for (const v of doc.changeHistory) {
        lines.push(`| ${cell(v.version)} | ${cell(v.savedAt)} | ${cell(v.changelog)} | ${cell(v.nodeCount)} |`);
      }
    }
    lines.push('');

    lines.push('## Disclaimer');
    lines.push('');
    lines.push(doc.disclaimer);
    lines.push('');

    return lines.join('\n');
  }

  // ── Internals ──

  private nodeConfig(node: AgentPipelineNode): Record<string, any> {
    return node.data || node.config || {};
  }

  private collectModelEntries(agent: Agent, nodes: AgentPipelineNode[]): TechDocModelEntry[] {
    const entries: TechDocModelEntry[] = [];
    const push = (source: string, cfg: { providerId?: string; model?: string; temperature?: number; maxTokens?: number }) => {
      entries.push({
        source,
        providerId: cfg.providerId ?? null,
        providerName: null,
        providerType: null,
        model: cfg.model ?? null,
        temperature: cfg.temperature ?? null,
        maxTokens: cfg.maxTokens ?? null,
      });
    };

    if (agent.modelConfig && (agent.modelConfig.providerId || agent.modelConfig.model)) {
      push('agent config', agent.modelConfig);
    }
    for (const node of nodes.filter((n) => n.type === 'llm_call')) {
      push(`pipeline llm_call node ${node.id}`, this.nodeConfig(node));
    }
    for (const checker of this.collectVerifyCheckers(agent, nodes)) {
      push(`verify checker${checker.name ? ` "${checker.name}"` : ''}`, checker);
    }
    if (agent.modelConfig?.compaction?.enabled && agent.modelConfig.compaction.providerId) {
      push('context compaction', agent.modelConfig.compaction);
    }
    return entries;
  }

  private collectVerifyCheckers(
    agent: Agent,
    nodes: AgentPipelineNode[],
  ): Array<{ name?: string; providerId?: string; model?: string; temperature?: number; maxTokens?: number }> {
    const checkers = [...(agent.agentConfig?.verify?.checkers ?? [])];
    for (const node of nodes.filter((n) => n.type === 'verify')) {
      const cfg = this.nodeConfig(node);
      if (Array.isArray(cfg.checkers)) checkers.push(...cfg.checkers);
    }
    return checkers;
  }

  private async resolveProviders(entries: TechDocModelEntry[], organizationId: string, viewerId: string | null): Promise<void> {
    const ids = [...new Set(entries.map((e) => e.providerId).filter(Boolean))] as string[];
    if (ids.length === 0) return;
    const providers = await this.llmProviderRepository.find({
      where: { id: In(ids), organizationId },
    });
    // A provider the viewer may not use (another member's private one, a
    // team's they are not on) is not named: its entry keeps the id the
    // agent config already shows and nothing else, like a deleted one.
    const byId = new Map((await usableProviders(this.accessPolicy, organizationId, viewerId, providers)).map((p) => [p.id, p]));
    for (const entry of entries) {
      const provider = entry.providerId ? byId.get(entry.providerId) : undefined;
      if (provider) {
        entry.providerName = provider.name;
        entry.providerType = provider.type;
      }
    }
  }

  private async collectTools(
    agent: Agent,
    nodes: AgentPipelineNode[],
    organizationId: string,
    viewerId: string | null,
  ): Promise<{ tools: TechDocToolEntry[]; unresolvedToolIds: string[] }> {
    const references = new Map<string, string[]>();
    const addRef = (toolId: string, source: string) => {
      if (!toolId) return;
      const existing = references.get(toolId) ?? [];
      if (!existing.includes(source)) existing.push(source);
      references.set(toolId, existing);
    };

    for (const toolId of agent.toolIds ?? []) addRef(toolId, 'agent tool list');
    for (const node of nodes.filter((n) => n.type === 'tool_call')) {
      const cfg = this.nodeConfig(node);
      if (cfg.toolId) addRef(cfg.toolId, `pipeline tool_call node ${node.id}`);
    }
    for (const node of nodes.filter((n) => n.type === 'llm_call')) {
      const cfg = this.nodeConfig(node);
      for (const toolId of cfg.toolIds ?? []) addRef(toolId, `pipeline llm_call node ${node.id}`);
    }

    const toolIds = [...references.keys()];
    const found =
      toolIds.length > 0
        ? await this.toolRepository.find({
            where: { id: In(toolIds), organizationId },
            relations: { api: true },
          })
        : [];
    // Another member's private tool is listed as unresolved, the same as
    // a missing one; its name and API stay out of the document.
    const foundById = new Map(found.filter((t) => !isOthersPrivate(t, viewerId)).map((t) => [t.id, t]));

    const tools: TechDocToolEntry[] = [];
    const unresolvedToolIds: string[] = [];
    for (const toolId of toolIds) {
      const tool = foundById.get(toolId);
      if (!tool) {
        unresolvedToolIds.push(toolId);
        continue;
      }
      tools.push({
        id: tool.id,
        name: tool.name ?? null,
        type: tool.type ?? null,
        description: tool.description ?? null,
        apiSource: tool.api?.name ?? null,
        referencedBy: references.get(toolId) ?? [],
      });
    }
    return { tools, unresolvedToolIds };
  }

  private collectBuiltInTools(agent: Agent): TechDocBuiltInToolEntry[] {
    // Mirrors AgentRuntimeBuilders.buildToolDefinitions — built-in tools are
    // injected only for autonomous runs.
    if (agent.mode !== 'autonomous') return [];
    const tools: TechDocBuiltInToolEntry[] = [
      { name: BUILT_IN_TOOLS.wait.name, description: BUILT_IN_TOOLS.wait.description },
      { name: BUILT_IN_TOOLS.ask_user.name, description: BUILT_IN_TOOLS.ask_user.description },
      {
        name: BUILT_IN_TOOLS.request_approval.name,
        description: BUILT_IN_TOOLS.request_approval.description,
      },
    ];
    if (agent.memoryConfig?.enabled) {
      tools.push(
        { name: BUILT_IN_TOOLS.store_memory.name, description: BUILT_IN_TOOLS.store_memory.description },
        { name: BUILT_IN_TOOLS.recall_memory.name, description: BUILT_IN_TOOLS.recall_memory.description },
        { name: BUILT_IN_TOOLS.forget_memory.name, description: BUILT_IN_TOOLS.forget_memory.description },
      );
    }
    if (agent.agentConfig?.canCreateAgents) {
      tools.push(
        { name: 'create_agent', description: 'Create a temporary specialist agent for a specific task.' },
        { name: 'invoke_agent', description: 'Run another agent with the given input and wait for its response.' },
      );
    }
    return tools;
  }

  private async countApprovals(
    agentId: string,
    organizationId: string,
  ): Promise<{ total: number; pending: number; approved: number; rejected: number; expired: number }> {
    const statuses: ApprovalStatus[] = ['pending', 'approved', 'rejected', 'expired'];
    const [pending, approved, rejected, expired] = await Promise.all(
      statuses.map((status) =>
        this.approvalRepository.count({ where: { agentId, organizationId, status } }),
      ),
    );
    return { total: pending + approved + rejected + expired, pending, approved, rejected, expired };
  }
}
