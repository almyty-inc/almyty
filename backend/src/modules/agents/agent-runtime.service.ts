import { Injectable, Logger, NotFoundException, BadRequestException, Inject, Optional, forwardRef, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AgentExecutionEngine } from './agent-execution.engine';
import { agentIsInvokable } from './agent-invocation';
import { RunTracePrivacyService } from './run-trace-privacy.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Workspace } from '../../entities/workspace.entity';
import { HostedModelCall } from '../../entities/hosted-model-call.entity';
import { releaseRunWorkspaces } from '../workspace/run-end-release';
import { notDone, onRunWritten, writeRun } from './run-event-writer';
import { ChildTag, PARENT_ENDED_ERROR, cancelLiveChildren, runEndedBy } from './child-runs';
import { serveRunFromLog, serveRunsFromLog } from './run-log-source';
import { linkSubAgentSteps } from './sub-agent-steps';
import type { StepOutcome } from './run-lease';
import type { RunEventDraft } from './run-events';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { InjectRedis } from '@nestjs-modules/ioredis';
import Redis from 'ioredis';
import { AgentRun, AgentRunStatus, AgentMode } from '../../entities/agent-run.entity';
import { Agent } from '../../entities/agent.entity';
import { AuditAction, AuditResource } from '../../entities/audit-log.entity';
import { AuditLogService } from '../audit-log/audit-log.service';
import { Organization } from '../../entities/organization.entity';
import { Tool } from '../../entities/tool.entity';
import { EventEmitter } from 'events';
import { LlmProvidersService } from '../llm-providers/llm-providers.service';
import { ToolExecutorService } from '../tools/tool-executor.service';
import { CanonicalMemoryService } from '../memory/canonical/canonical-memory.service';
import { MemoryAccountsService } from '../memory/canonical/memory-accounts.service';
import { Tier } from '../memory/canonical/canonical.types';
import { Conversation } from '../../entities/conversation.entity';
import { Message, MessageContent } from '../../entities/message.entity';
import { User } from '../../entities/user.entity';
import { withAttachedFiles } from './attached-files';
import { AgentRuntimeBuilders } from './agent-runtime-builders';
import { AgentCollaborationHelper } from './agent-collaboration.helper';
import { AgentBuiltInToolsHelper } from './agent-builtin-tools.helper';
import { AgentRuntimeEventsHelper } from './agent-runtime-events.helper';
import { AgentRuntimeMiscHelper } from './agent-runtime-misc.helper';
import { AgentStepProcessor } from './agent-step-processor';
import { ApprovalsService } from '../approvals/approvals.service';
import { describeLimitTrip } from './run-limits';
import { BudgetsService } from '../budgets/budgets.service';
import { conversationTitle } from './conversation-title';
import { runForViewers, runLogView } from './run-log-privacy';
import { withStepCount } from './run-step-count';
import { withAskedTimeZone } from './run-clock';
import type { ClientToolSpec } from './client-tools';
import { rejectionForModel } from './unknown-writes';
import { abortRunCalls } from './run-cancel-signal';
import {
  ExecutionAccessService,
  ExecutionPrincipal,
  userPrincipal,
} from '../../common/authorization/execution-access.service';

/**
 * Built-in tool definitions that the agent runtime injects for autonomous agents.
 */
export const BUILT_IN_TOOLS = {
  wait: {
    name: 'wait',
    description: 'Pause execution for a specified duration (in seconds). Use this when you need to wait before continuing, e.g. waiting for an external process.',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'Number of seconds to wait (1-3600)' },
        reason: { type: 'string', description: 'Why the agent is waiting' },
      },
      required: ['seconds'],
    },
  },
  ask_user: {
    name: 'ask_user',
    description: 'Ask the user a question and wait for their response. Use this when you need clarification or approval.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to ask the user' },
      },
      required: ['question'],
    },
  },
  store_memory: {
    name: 'store_memory',
    description: 'Save an important fact, preference, or piece of context to long-term memory for future use.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The memory content to store' },
        type: { type: 'string', enum: ['fact', 'preference', 'context', 'episode', 'instruction'], description: 'Type of memory' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags for categorization' },
      },
      required: ['content'],
    },
  },
  recall_memory: {
    name: 'recall_memory',
    description: 'Search long-term memory for relevant information about a topic.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for in memory' },
        limit: { type: 'number', description: 'Max number of results (default 5)' },
      },
      required: ['query'],
    },
  },
  forget_memory: {
    name: 'forget_memory',
    description: 'Delete something from your memory when the person asks you to forget it, or when it is no longer true. Deletes the best match (or up to `limit`) among what you saved and what the person added, and says what was deleted.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to forget, in a few words, e.g. "at most 10 hours a week"' },
        limit: { type: 'number', description: 'How many matching memories to delete (default 1, at most 5)' },
      },
      required: ['query'],
    },
  },
  request_approval: {
    name: 'request_approval',
    description: 'Pause execution and request human approval before proceeding. The run halts at WAITING_APPROVAL until an authorized user approves or rejects via the UI. On approval, this tool resolves with { approved: true, decided_by, decision_reason } (who approved, and their note); on rejection the run terminates as cancelled. Not for a tool that already asks a person first on its own (listed under ASKING FIRST): call that tool directly, or the person is asked twice.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why this action requires human approval (shown to the approver).' },
        payload: { type: 'object', description: 'Optional structured details about what would happen on approval (the action plan, tool args, diff, etc.).' },
      },
      required: ['reason'],
    },
  },
};


/** Page size for GET /agents/:id/runs when the caller does not ask for one. */
export const DEFAULT_RUNS_PAGE_SIZE = 20;
/**
 * Hard ceiling on one page of runs. Matches the ceiling `tools.service.ts`
 * and `gateways.service.ts` already apply to their own list endpoints.
 */
export const MAX_RUNS_PAGE_SIZE = 100;

/**
 * Columns the runs list response emits. `workingMemory` is deliberately
 * absent — it is the run's scratch state, is never rendered in the list, and
 * is one of the larger json columns on the row.
 */
export const AGENT_RUN_LIST_COLUMNS = {
  id: true,
  agentId: true,
  organizationId: true,
  userId: true,
  endUserId: true,
  conversationId: true,
  mode: true,
  status: true,
  steps: true,
  currentStep: true,
  maxSteps: true,
  input: true,
  output: true,
  error: true,
  totalCost: true,
  totalTokens: true,
  executionTime: true,
  recursionDepth: true,
  toolCallCount: true,
  metadata: true,
  // The channel a run came in on (web chat, A2A, Slack ...), null for the dashboard and the API.
  channelId: true,
  // The seq of the run's last logged event: where a live view of it resumes.
  headSeq: true,
  limits: true,
  parentRunId: true,
  createdAt: true,
  updatedAt: true,
} as const;
@Injectable()
export class AgentRuntimeService implements OnModuleInit, OnModuleDestroy {
  readonly logger = new Logger(AgentRuntimeService.name);
  private stopWatchingRunEnds?: () => void;

  onModuleDestroy(): void {
    this.stopWatchingRunEnds?.();
    this.stopWatchingRunEnds = undefined;
  }

  onModuleInit(): void {
    // A child never outlives its parent (child-runs.ts): a run that ends
    // cancels its children still going, and each of those its own.
    this.stopWatchingRunEnds = onRunWritten((written) => {
      if (!runEndedBy(written)) return;
      return this.cancelChildrenOf(written.after.id).then(() => undefined);
    });
    // Wire the emitter cleanup hook so terminal events flush
    // collaboration-temp agents tied to the run.
    this.events.setCleanupHook((runId) => this.misc.cleanupTemporaryAgents(runId));
    // Live run views send the log with tool-call arguments' personal data
    // hidden under the run's organization's filter (run-log-privacy.ts).
    this.events.setRunLogView(
      runLogView(
        (runId) => this.runRepository.findOne({ where: { id: runId }, select: { id: true, organizationId: true, userId: true } }),
        (data, options) => this.toolExecutorService.hidePersonalData(data, options),
      ),
    );
    // HITL: when an approval is decided, resume or terminate the run.
    this.approvals.on('approval.decided', async (approval: any) => {
      try {
        await this.handleApprovalDecided(approval);
      } catch (err: any) {
        this.logger.error(`approval.decided handler failed for run ${approval?.runId}: ${err?.message ?? err}`);
      }
    });
  }

  constructor(
    @InjectRepository(AgentRun)
    readonly runRepository: Repository<AgentRun>,
    @InjectRepository(Agent)
    readonly agentRepository: Repository<Agent>,
    @InjectRepository(Tool)
    readonly toolRepository: Repository<Tool>,
    @InjectRepository(Organization)
    readonly organizationRepository: Repository<Organization>,
    @InjectRepository(Conversation)
    readonly conversationRepository: Repository<Conversation>,
    @InjectRepository(Message)
    readonly messageRepository: Repository<Message>,
    @InjectQueue('agent-runtime')
    readonly runtimeQueue: Queue,
    @Inject(forwardRef(() => LlmProvidersService))
    readonly llmProvidersService: LlmProvidersService,
    @Inject(forwardRef(() => ToolExecutorService))
    readonly toolExecutorService: ToolExecutorService,
    @Inject(forwardRef(() => CanonicalMemoryService))
    readonly memoryService: CanonicalMemoryService,
    @InjectRedis() readonly redis: Redis,
    readonly builders: AgentRuntimeBuilders,
    @Inject(forwardRef(() => AgentCollaborationHelper))
    readonly collaboration: AgentCollaborationHelper,
    @Inject(forwardRef(() => AgentBuiltInToolsHelper))
    readonly builtInTools: AgentBuiltInToolsHelper,
    readonly events: AgentRuntimeEventsHelper,
    readonly misc: AgentRuntimeMiscHelper,
    // Optional so the runtime still constructs in tests and in any
    // context where the audit module is not wired; a missing audit sink
    // must not stop runs.
    @Optional()
    private readonly auditLogService: AuditLogService | undefined,
    @Inject(forwardRef(() => AgentStepProcessor))
    readonly processor: AgentStepProcessor,
    @Inject(forwardRef(() => ApprovalsService))
    readonly approvals: ApprovalsService,
    readonly budgets: BudgetsService,
    // The team/private execution gate every run start goes through.
    readonly executionAccess: ExecutionAccessService,
    // The memory account an agent chose (almyty's own or an outside one),
    // its retention, and the organization's accounts (AgentMemoryKeeper).
    @Optional()
    readonly memoryAccounts?: MemoryAccountsService,
    // A cancelled run's runner workspaces are released at once
    // (releaseRunWorkspaces); without it the workspace tick does it.
    @Optional()
    @InjectRepository(Workspace)
    readonly workspaceRepository?: Repository<Workspace>,
    // Personal data hidden in the steps a run stores (run-trace-privacy.service).
    @Optional()
    readonly tracePrivacy?: RunTracePrivacyService,
    // What the CLIs a run launched on a hosted machine spent (machine-spend.ts).
    @Optional()
    @InjectRepository(HostedModelCall)
    readonly hostedModelCalls?: Repository<HostedModelCall>,
    // The workflow engine, looked up when an autonomous run calls a
    // workflow agent (runWorkflowSubAgent). Looked up, not injected: the
    // engine already depends on this module's services.
    @Optional()
    private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Start a new autonomous agent run
   */
  /**
   * Start an autonomous run.
   *
   * `userId` is a dashboard user, or null when a visitor on a published
   * surface started this. Their identity goes in `options.endUserId`:
   * an end user has no account here, so putting their id in `userId`
   * writes a value into a column that references `users` and every
   * conversation write after it fails.
   */
  async startRun(
    agentId: string,
    organizationId: string,
    userId: string | null,
    input: any,
    options?: {
      maxSteps?: number;
      /** In the organization's currency. */
      maxCostCents?: number;
      /** Limits in other currencies, cents of each. */
      maxCostCentsByCurrency?: Record<string, number>;
      /** Only these currencies (a child run carries its parent's). */
      costCurrencies?: string[];
      maxDurationMs?: number;
      parentRunId?: string;
      conversationId?: string;
      endUserId?: string | null;
      /**
       * The agent channel this run answers on: whose spend cap it counts
       * against (run.channelId), and the gateway a new conversation is filed
       * under, which is what channel retention and visitor erasure find it by.
       */
      channelId?: string | null;
      gatewayId?: string | null;
      /** Extra run metadata the surface wants the runtime to see (e.g. visitorMemory). */
      metadata?: Record<string, any>;
      /**
       * Files that came with the input, as references to stored files
       * (`{type: 'file', fileId, mimeType, name, text}`). They are kept on the
       * user message and resolved per model when the run calls one
       * (llm-providers/message-attachments.resolver.ts).
       */
      attachments?: MessageContent[];
      /**
       * Whose scope the run executes in. A top-level run is its starter's
       * (session, API key, the owner at a heartbeat) or its gateway's; a
       * child run passes its parent's (principalOfRun) so the whole tree
       * stays in the scope it started in. Without one the run is `userId`'s.
       */
      principal?: ExecutionPrincipal;
      /**
       * The caller drives this run's steps itself, through processStep, and
       * waits on nothing: no first step is queued. A strategy's child run
       * (an explorer, an agent panelist or teammate) is driven this way by
       * the worker already running its parent, so a parent never holds the
       * only worker while its child waits in the queue behind it.
       */
      inline?: boolean;
      /**
       * Take the agent's own run limits (Always on) instead of this call's
       * maxSteps / maxCostCents / maxDurationMs and their defaults.
       */
      agentLimits?: boolean;
      /**
       * A URL the run's result is POSTed to when it ends (RunCallbackService),
       * already accepted by acceptCallbackUrl. Only an API caller gives one.
       */
      callbackUrl?: string;
      /**
       * Tools the caller runs itself (client-tools.ts), already checked by
       * normalizeClientTools. Kept on the run's metadata and offered to the
       * model with the agent's own; only an API caller declares them.
       */
      clientTools?: ClientToolSpec[];
    },

  ): Promise<AgentRun> {
    const principal: ExecutionPrincipal = options?.principal ?? userPrincipal(userId);
    const agent = await this.agentRepository.findOne({ where: { id: agentId, organizationId } });
    // A team agent runs only for its team (and org owners/admins, the same
    // rule that lets them see it); another member's private agent runs for
    // nobody else -- as a top-level run, a collaboration participant, or a
    // child run. Same answer as a missing agent.
    await this.executionAccess.assertCanExecute(principal, agent, 'Agent');

    if (agent.mode !== 'autonomous') {
      throw new BadRequestException('Agent is not in autonomous mode. Use /invoke for workflow agents.');
    }

    // Cross-run spend-budget enforcement (P2 cost governance). Runs
    // BEFORE any conversation/run row is created so a rejected run
    // leaves no residue. For a `reject` budget this throws
    // BudgetExceededException (403); for `warn_log` it records an alert
    // and returns; with no matching budget it is a no-op. This is the
    // org/period ceiling — the per-run `maxCostCents` cap below is
    // unchanged and still stops an individual run mid-flight.
    await this.budgets.enforceForRun(organizationId, agentId);

    // Enforce maxChainDepth: count how many ancestors the new run will have
    // by walking the parentRunId chain. The new run's nesting level equals
    // (ancestor count) + 1, so we reject when ancestor count >= maxChainDepth.
    //
    // The previous version only checked AFTER finding another grandparent,
    // so a maxChainDepth of 1 ("only roots") never fired even when creating
    // a child of a root run. Now the check fires from the start (depth=1
    // means "the new run already has 1 ancestor — its parent"), and again
    // after each step up the chain.
    //
    // Also added a hard iteration cap (MAX_PARENT_WALK) so a corrupted
    // parent chain with a cycle can't loop forever.
    // How many ancestors this run will have. Persisted onto the row as
    // `recursionDepth`, which is the ledger `checkRunLimits` compares
    // `maxRecursionDepth` against -- a column nothing ever wrote, so that
    // comparison was always 0 > N and RECURSION_DEPTH_EXCEEDED could not
    // fire. Depth 0 is a top-level run.
    let recursionDepth = 0;
    if (options?.parentRunId) {
      // Hard, unconditional ceiling on recursive run nesting. A per-agent
      // collaboration.rules.maxChainDepth may tighten this but never loosen
      // it. Without an absolute cap, an autonomous agent with
      // canCallAgents/canCreateAgents (or a cycle A->B->A) could spawn child
      // runs without bound — a fork-bomb that exhausts the worker pool, DB,
      // and LLM budget.
      const HARD_MAX_CHAIN_DEPTH = 10;
      const configured = agent.collaboration?.rules?.maxChainDepth;
      const maxChainDepth = configured
        ? Math.min(configured, HARD_MAX_CHAIN_DEPTH)
        : HARD_MAX_CHAIN_DEPTH;
      const MAX_PARENT_WALK = 1000;
      let depth = 1;
      let currentParentId: string | null = options.parentRunId;
      let walks = 0;
      while (currentParentId) {
        if (depth >= maxChainDepth) {
          throw new BadRequestException(`Chain depth limit exceeded (max: ${maxChainDepth})`);
        }
        if (++walks > MAX_PARENT_WALK) {
          this.logger.warn(`Parent chain walk exceeded ${MAX_PARENT_WALK} hops for run ${currentParentId} — possible cycle, aborting walk`);
          break;
        }
        // Scope the parent-chain walk to the caller's org. Without
        // this, a caller in org A could pass a parent run id from
        // org B and the walker would traverse org B's chain to
        // calculate depth — a cross-org probe vector (the walker's
        // depth outcome observably affects whether the new run is
        // accepted or rejected).
        const parentRun = await this.runRepository.findOne({
          where: { id: currentParentId, organizationId },
          select: { id: true, parentRunId: true },
        });
        if (!parentRun || !parentRun.parentRunId) break;
        depth++;
        currentParentId = parentRun.parentRunId;
      }
      recursionDepth = depth;

      // The configured ceiling, on top of the absolute one above.
      // `maxRecursionDepth` is resolved min-wins across the operator env
      // floor, the organization and the agent, and until now the only thing
      // that ever read it was a comparison against a column that stayed 0 --
      // so an operator who set RUN_LIMIT_MAX_RECURSION_DEPTH got the
      // hard-coded 10 regardless. Rejected here rather than at the child's
      // first step, so a run that cannot be allowed leaves no row behind.
      const nestedLimits = await this.misc.resolveLimits({
        organizationId,
        agent,
        maxSteps: options?.maxSteps,
        limits: {
          ...(options?.maxSteps ? { maxSteps: options.maxSteps } : {}),
          ...(options?.maxCostCents ? { maxCostCents: options.maxCostCents } : {}),
          ...(options?.maxCostCentsByCurrency ? { maxCostCentsByCurrency: options.maxCostCentsByCurrency } : {}),
          ...(options?.costCurrencies ? { costCurrencies: options.costCurrencies } : {}),
          ...(options?.maxDurationMs ? { maxDurationMs: options.maxDurationMs } : {}),
        },
      } as unknown as AgentRun);
      if (recursionDepth > nestedLimits.maxRecursionDepth) {
        const trip = describeLimitTrip('RECURSION_DEPTH_EXCEEDED');
        throw new BadRequestException(`${trip.code}: ${trip.message}`);
      }
    }

    // Reuse an existing conversation or create a new one. A conversation is
    // titled after the first thing said in it, so a list of them (the
    // visitor-data table, a chat's history) reads as what each was about.
    const title = conversationTitle(input);
    let savedConversation: Conversation;
    if (options?.conversationId) {
      const existing = await this.conversationRepository.findOne({
        where: { id: options.conversationId, organizationId },
      } as any);
      if (!existing) {
        throw new BadRequestException('Conversation not found');
      }
      savedConversation = existing;
      if (!existing.title && title) {
        await this.conversationRepository.update({ id: existing.id }, { title });
        existing.title = title;
      }
    } else {
      const conversation = Conversation.createConversation({
        agentId,
        organizationId,
        userId: userId ?? undefined,
        endUserId: options?.endUserId ?? null,
        ...(options?.gatewayId ? { gatewayId: options.gatewayId } : {}),
        ...(title ? { title } : {}),
      });
      savedConversation = await this.conversationRepository.save(conversation);
    }

    // Persist initial user message
    const userMessage = Message.createUserMessage(
      savedConversation.id,
      // ?? {}: JSON.stringify(undefined) is undefined, not a string.
      withAttachedFiles(typeof input === 'string' ? input : JSON.stringify(input ?? {}), options?.attachments),
    );
    await this.messageRepository.save(userMessage);

    // An always-on wake runs on the agent's own limits: the agent's, the
    // organization's and the install's, resolved the way every step resolves
    // them, not the fixed defaults below (which cap a run at 50 steps and $1
    // whatever the agent says).
    const agentLimits = options?.agentLimits
      ? await this.misc.resolveLimits({ organizationId, agent, limits: {} } as unknown as AgentRun)
      : null;
    // Every other run: what the caller asked for (or the defaults), held to
    // the agent's, the organization's and the install's ceilings. Min-wins,
    // so this never raises a request; it records the limit that will hold.
    const effectiveLimits = agentLimits
      ? null
      : await this.misc.resolveLimits({
          organizationId,
          agent,
          limits: {
            maxSteps: options?.maxSteps || 50,
            maxDurationMs: options?.maxDurationMs || 3600000, // 1 hour
            maxCostCents: options?.maxCostCents || 100, // 1.00 in the organization's currency
            maxToolCalls: 100,
          },
        } as unknown as AgentRun);
    // Spending limits in other currencies than the organization's, and the
    // currencies a child run may spend in at all (its parent's), kept with
    // the run so every step holds it to them (common/cost-caps.ts).
    const currencyLimits = {
      ...(options?.maxCostCentsByCurrency && Object.keys(options.maxCostCentsByCurrency).length
        ? { maxCostCentsByCurrency: options.maxCostCentsByCurrency }
        : {}),
      ...(options?.costCurrencies ? { costCurrencies: options.costCurrencies } : {}),
    };
    // With the time zone it was asked in (the browser's, a schedule's, its
    // parent's): its steps are told the date on that clock (run-clock.ts).
    const runMetadata = {
      ...withAskedTimeZone(options?.metadata),
      // The tools its caller runs (client-tools.ts), offered with the agent's own.
      ...(options?.clientTools?.length ? { clientTools: options.clientTools } : {}),
    };
    const run = this.runRepository.create({
      agentId,
      organizationId,
      userId: userId ?? null,
      endUserId: options?.endUserId ?? null,
      channelId: options?.channelId ?? null,
      conversationId: savedConversation.id,
      mode: AgentMode.AUTONOMOUS,
      status: AgentRunStatus.RUNNING,
      input,
      steps: [],
      currentStep: 0,
      // A run on its agent's own limits asks for nothing itself. The rest
      // record what will actually hold them: the caller's request (or the
      // defaults) after the agent's, the organization's and the install's
      // ceilings, so the run page shows the agent's 10 steps, not 50.
      maxSteps: agentLimits ? agentLimits.maxSteps : effectiveLimits!.maxSteps,
      limits: agentLimits
        ? { ...currencyLimits }
        : {
            maxSteps: effectiveLimits!.maxSteps,
            maxDurationMs: effectiveLimits!.maxDurationMs,
            maxCostCents: effectiveLimits!.maxCostCents,
            maxToolCalls: effectiveLimits!.maxToolCalls,
            ...currencyLimits,
          },
      parentRunId: options?.parentRunId || null,
      // Whose scope the run executes in, for every step the queue worker
      // processes later: child runs and tool calls are authorized against
      // this, not against the resources they name.
      principal,
      // The nesting ledger, counted above. Written here so the per-step
      // `checkRunLimits` compares a real number instead of the column's
      // default 0 -- which is what made RECURSION_DEPTH_EXCEEDED dead code.
      recursionDepth,
      toolCallCount: 0,
      // Due at once: a worker claims it by lease (run-lease.ts), and the
      // wake sweep nudges it should its first job never run.
      nextWakeAt: new Date(),
      // Where its result is POSTed when it ends (run-callback.service.ts),
      // checked by the caller (acceptCallbackUrl) and again when it is sent.
      ...(options?.callbackUrl ? { callbackUrl: options.callbackUrl } : {}),
      ...(Object.keys(runMetadata).length ? { metadata: runMetadata } : {}),
    });

    const savedRun = await this.runRepository.save(run);

    // The opening message is the run's own: a standing thread leaves out
    // the messages of a wake that was cancelled or failed (unfinished-wakes.ts),
    // its opening request included. Best effort: the run goes on regardless.
    if (userMessage.id && savedRun.id) {
      try {
        await this.messageRepository.update?.({ id: userMessage.id }, { runId: savedRun.id });
      } catch (err: any) {
        this.logger.warn(`Could not tie the opening message to run ${savedRun.id}: ${err?.message ?? err}`);
      }
    }

    savedRun.agent = agent;

    // Audit the ceilings that actually applied, resolved rather than
    // requested, so a later question of "which limits governed this run"
    // has an answer that does not depend on replaying today's policy
    // against yesterday's run.
    void this.recordResolvedLimits(savedRun, agent, userId);

    // Create event emitter for this run (for SSE streaming)
    this.events.ensureRunEmitter(savedRun.id);

    // Enqueue first step, unless the caller drives the run itself.
    if (!options?.inline) {
      await this.runtimeQueue.add('next-step', { runId: savedRun.id, seq: 0, step: 0 }, {
        jobId: `step:${savedRun.id}:0`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 50,
      });
    }

    this.logger.log(`Started run ${savedRun.id} for agent ${agent.name}`);
    return savedRun;
  }

  /**
   * Process one step of a run (called by BullMQ processor).
   * Makes a single LLM call. If the LLM returns tool_calls, executes them and returns 'continue'.
   * If the LLM returns content without tool_calls, the run is done.
   */
  /**
   * Process one step of a run (called by BullMQ processor). Delegates
   * to AgentStepProcessor — see that file for the full inner loop.
   */
  async processStep(runId: string, options: { step?: number } = {}): Promise<StepOutcome> {
    return this.processor.processStep(runId, options);
  }

  // ---------------------------------------------------------------------------
  // Built-in tool execution
  // ---------------------------------------------------------------------------

  /**
   * Execute a built-in tool. Returns null if the tool name is not a built-in.
   */

  // ---------------------------------------------------------------------------
  // Public API (unchanged)
  // ---------------------------------------------------------------------------

  /**
   * Get a run by ID. Optionally also asserts that the run belongs to
   * a specific agent — the run-scoped controller endpoints
   * `/agents/:id/runs/:runId/...` use this to enforce routing
   * correctness. Previously the `:id` path segment was decorative:
   * any runId in the caller's org would resolve through the endpoint
   * regardless of which agent it was attached to, which meant the
   * URL path wasn't actually a hierarchical constraint.
   */
  async getRun(runId: string, organizationId: string, agentId?: string): Promise<AgentRun> {
    const run = await this.runRepository.findOne({
      where: agentId
        ? { id: runId, organizationId, agentId }
        : { id: runId, organizationId },
      relations: { agent: true },
    });
    if (!run) throw new NotFoundException('Run not found');
    // The run as its log describes it; the row's state is a cache of that
    // (durable runs step 5, run-log-source.ts).
    return (await serveRunFromLog(this.runRepository, run, 'run_view')).run;
  }

  /**
   * A run as the run view shows it (GET /agents/:id/runs/:runId and the
   * API-key route): getRun, with the arguments of the calls held in its
   * working memory and of its steps hidden under the organization's PII
   * filter (run-log-privacy.ts). The run itself keeps the real ones.
   */
  async getRunForViewer(runId: string, organizationId: string, agentId?: string): Promise<AgentRun> {
    const [run] = await linkSubAgentSteps([await this.getRun(runId, organizationId, agentId)], {
      runs: this.runRepository,
      agents: this.agentRepository,
    });
    // With its step count as the run page counts it (run-step-count.ts).
    return withStepCount(
      await runForViewers(run, (values) =>
        this.toolExecutorService.hidePersonalData(values, { organizationId: run.organizationId, userId: run.userId ?? undefined }),
      ),
    );
  }

  /**
   * List runs for an agent.
   *
   * `limit` is caller-set, so it needs a ceiling: `?limit=100000` used to put
   * 100,000 rows in heap each carrying its full `steps` array. The number is
   * the same one `tools.service.ts` and `gateways.service.ts` already use.
   * `workingMemory` is projected away — it is the run's scratch state and
   * nothing in the list response emits it.
   *
   * Each run is served from its log (run-log-source.ts): the Runs tab
   * starts a live view from the listed run and its `headSeq`, and folds the
   * events after it, so the two have to be the same projection.
   */
  async listRuns(agentId: string, organizationId: string, page = 1, limit = 20) {
    const take = Math.min(
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_RUNS_PAGE_SIZE,
      MAX_RUNS_PAGE_SIZE,
    );
    const currentPage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const skip = (currentPage - 1) * take;
    const [rows, total] = await this.runRepository.findAndCount({
      where: { agentId, organizationId },
      order: { createdAt: 'DESC' },
      select: AGENT_RUN_LIST_COLUMNS,
      skip,
      take,
    });
    const served = await serveRunsFromLog(this.runRepository, rows, 'run_list');
    // Specialists' steps of runs from before they named their run (sub-agent-steps.ts).
    const linked = await linkSubAgentSteps(served, { runs: this.runRepository, agents: this.agentRepository });
    // Where each run came from (`metadata.source`: a2a, mcp, a channel's adapter ...), on the row itself,
    // and its step count as the run page counts it (run-step-count.ts).
    const data = linked.map((run: any) => withStepCount(Object.assign(run, { source: run?.metadata?.source ?? null })));
    return { data, total, page: currentPage, limit: take, totalPages: Math.ceil(total / take) };
  }

  /**
   * Cancel the children of a run still going (child-runs.ts). Called when
   * the run ends; each child cancelled ends too, so its own children follow.
   * Never throws: the parent's end stands whatever happens here.
   */
  async cancelChildrenOf(parentRunId: string, reason = PARENT_ENDED_ERROR): Promise<string[]> {
    try {
      return await cancelLiveChildren(this.runRepository, parentRunId, (id) => this.endChildRun(id, reason));
    } catch (err: any) {
      this.logger.warn(`Could not cancel the child runs of run ${parentRunId}: ${err?.message ?? err}`);
      return [];
    }
  }

  /**
   * End a child run as cancelled, with `reason` as its error: a child whose
   * parent ended, gave up waiting for it, or needs a person it cannot ask.
   * Only a run still going; one that ended keeps its ending. Its
   * workspaces and pending approvals are let go like any cancelled run's.
   * Returns whether it was cancelled here.
   */
  async endChildRun(childRunId: string, reason: string): Promise<boolean> {
    const ended = await writeRun(this.runRepository, { id: childRunId, status: notDone() }, { status: AgentRunStatus.CANCELLED, error: reason });
    if (!ended) return false;
    await releaseRunWorkspaces(this.workspaceRepository, childRunId, this.runRepository);
    await this.closeApprovalsOfCancelledRun(childRunId, ended.organizationId);
    this.emitEvent(childRunId, 'run.cancelled', { reason });
    return true;
  }

  /** Forward a child run's events to its parent's stream until the returned function is called (child-runs.ts). */
  forwardChildEvents(childRunId: string, parentRunId: string, tag: ChildTag): () => void {
    return this.events.forwardChildEvents(childRunId, parentRunId, tag);
  }

  /**
   * Cancel a run. Optional agentId argument asserts the run belongs
   * to that agent (for the /agents/:id/runs/:runId/cancel route).
   * Optional userId names who did it on the audit row; both are appended
   * last so no existing positional caller shifts.
   */
  async cancelRun(runId: string, organizationId: string, agentId?: string, userId?: string): Promise<AgentRun> {
    const run = await this.getRun(runId, organizationId, agentId);
    if (run.isDone()) {
      throw new BadRequestException('Run is already completed');
    }
    // Only a run still going: one that finished in the meantime keeps its ending.
    if (!(await writeRun(this.runRepository, { id: run.id, status: notDone() }, { status: AgentRunStatus.CANCELLED }))) {
      throw new BadRequestException('Run is already completed');
    }
    run.status = AgentRunStatus.CANCELLED;
    // Its model calls in flight here stop now; in another process they stop
    // when their watch reads the status (run-cancel-signal.ts).
    abortRunCalls(run.id);
    await releaseRunWorkspaces(this.workspaceRepository, run.id, this.runRepository);
    await this.closeApprovalsOfCancelledRun(run.id, organizationId, userId ?? null);
    this.emitEvent(runId, 'run.cancelled', {});

    // RUN_CANCEL was declared on AuditAction and emitted by nothing.
    // Cancelling stops work the organization is paying for and any member
    // can do it, so it leaves a row like every other sensitive action.
    // Fire and forget, for the same reason run_start is.
    this.auditLogService
      ?.log({
        organizationId,
        userId,
        action: AuditAction.RUN_CANCEL,
        resourceType: AuditResource.AGENT_RUN,
        resourceId: run.id,
        details: {
          kind: 'autonomous_run',
          agentId: run.agentId,
          cancelledAtStep: run.currentStep,
          totalCost: run.totalCost,
          totalTokens: run.totalTokens,
        },
      })
      .catch((err: any) => {
        this.logger.warn(`Could not audit cancel for run ${run.id}: ${err?.message}`);
      });

    return run;
  }

  /**
   * Close the pending approval requests of a run that was just cancelled,
   * by cancelRun or by anything else that ends a run as CANCELLED (a race's
   * losing participants). A decision on them would mean nothing now
   * (handleApprovalDecided ignores a run that no longer waits), and left
   * pending they sat in the queue until they expired. No decision event,
   * so nothing they held runs and the run stays ended. Best effort: the run
   * is cancelled either way.
   */
  async closeApprovalsOfCancelledRun(runId: string, organizationId: string, closedBy: string | null = null): Promise<void> {
    try {
      await this.approvals?.closeForRun?.(runId, organizationId, closedBy);
    } catch (err: any) {
      this.logger.warn(`Could not close the approval requests of cancelled run ${runId}: ${err?.message ?? err}`);
    }
  }

  /**
   * Send input to a waiting run (human-in-the-loop). Same optional
   * agentId assertion as cancelRun.
   */
  async sendInput(
    runId: string,
    organizationId: string,
    input: string,
    agentId?: string,
    /** Files that came with the message, as references (see startRun's `attachments`). */
    attachments?: MessageContent[],
  ): Promise<AgentRun> {
    const run = await this.getRun(runId, organizationId, agentId);
    if (run.status !== AgentRunStatus.WAITING_INPUT) {
      throw new BadRequestException('Run is not waiting for input');
    }

    // Persist user message
    let messageId: string | null = null;
    if (run.conversationId) {
      const userMsg = Message.createUserMessage(run.conversationId, withAttachedFiles(input, attachments));
      userMsg.runId = run.id;
      messageId = (await this.messageRepository.save(userMsg))?.id ?? null;
    }
    // Only a run still waiting: the input goes on its log (the message by
    // id; its words are the conversation's), with the resume.
    const resumed = await writeRun(
      this.runRepository,
      { id: run.id, status: AgentRunStatus.WAITING_INPUT },
      { status: AgentRunStatus.RUNNING },
      [{ type: 'input_received', step: null, payload: { messageId, attachments: attachments?.length ?? 0 } }],
    );
    if (!resumed) throw new BadRequestException('Run is not waiting for input');
    run.status = AgentRunStatus.RUNNING;

    // Resume execution. Seed the seq from a timestamp so the resumed
    // job's id sits outside the sequential range used before the pause,
    // and a duplicate resume within the same tick still collapses to one.
    const resumeSeq = Date.now();
    await this.runtimeQueue.add('next-step', { runId, seq: resumeSeq, step: run.currentStep }, {
      jobId: `step:${runId}:${resumeSeq}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });

    return run;
  }

  /**
   * Queue the next step of a run a writer outside the step just resumed (a
   * client tool's outcome, client-tools.service.ts). The seq is seeded from
   * a timestamp, as sendInput's, so the job id sits outside the range used
   * before the pause and a duplicate resume in the same tick collapses.
   */
  async queueResume(runId: string, step: number): Promise<void> {
    const resumeSeq = Date.now();
    await this.runtimeQueue.add('next-step', { runId, seq: resumeSeq, step }, {
      jobId: `step:${runId}:${resumeSeq}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });
  }

  /** Get SSE event emitter for a run. */
  /**
   * Emit a run_start audit event carrying the resolved limits snapshot.
   *
   * Fire and forget: an audit write must never be the reason a run fails
   * to start, and the ceilings are enforced at the point of use whether
   * or not this row lands.
   */
  private async recordResolvedLimits(
    run: AgentRun,
    agent: Agent,
    userId: string | null,
  ): Promise<void> {
    try {
      const limits = await this.misc.resolveLimits(run);
      await this.auditLogService?.log({
        organizationId: run.organizationId,
        userId: userId ?? undefined,
        action: AuditAction.RUN_START,
        resourceType: AuditResource.AGENT,
        resourceId: agent.id,
        resourceName: agent.name,
        details: { runId: run.id, resolvedLimits: limits },
      });
    } catch (err: any) {
      this.logger.warn(`Could not audit resolved limits for run ${run.id}: ${err.message}`);
    }
  }

  getRunEmitter(runId: string): EventEmitter | null {
    return this.events.getRunEmitter(runId);
  }

  /** Emit an event for SSE subscribers. */
  emitEvent(runId: string, type: string, data: any) {
    this.events.emitEvent(runId, type, data);
  }

  /** Subscribe to run events via Redis Streams (cross-pod). */
  async subscribeRunEvents(
    runId: string,
    handler: (event: { type: string; data: any; timestamp: string }, id?: string) => void,
    signal?: AbortSignal,
    timeoutMs = 300_000,
  ): Promise<void> {
    return this.events.subscribeRunEvents(runId, handler, signal, timeoutMs);
  }

  /** Where a run's runtime event stream ends right now (AgentRuntimeEventsHelper.lastRunEventPos). */
  async lastRunEventPos(runId: string): Promise<string | null> {
    return this.events.lastRunEventPos(runId);
  }

  /**
   * A live run view that resumes: the run's logged events after `afterSeq`
   * from its event log, then the live stream (AgentRuntimeEventsHelper.subscribeRunLog).
   */
  async subscribeRunLog(...args: Parameters<AgentRuntimeEventsHelper['subscribeRunLog']>): Promise<void> {
    return this.events.subscribeRunLog(...args);
  }

  /** Best-effort periodic sweep of orphaned run emitters. */
  async sweepOrphanedRunEmitters(): Promise<void> {
    return this.events.sweepOrphanedRunEmitters();
  }

  // ── Delegations to AgentRuntimeMiscHelper ──
  waitForRun(...args: Parameters<AgentRuntimeMiscHelper['waitForRun']>) { return this.misc.waitForRun(...args); }

  /**
   * An autonomous run calling a workflow agent it may call
   * (agentConfig.callableAgentIds). A workflow has no ReAct loop, so it is
   * not started as a child run: its pipeline runs once on the workflow
   * engine, in the calling run's scope, with the call's text as
   * `input.message`. The same access and active checks as any run start.
   */
  async runWorkflowSubAgent(
    agentId: string,
    organizationId: string,
    userId: string | null,
    input: string,
    options: { principal: ExecutionPrincipal; parentRunId: string },
  ): Promise<{ id?: string; status: string; output?: any; error?: string | null; totalCost?: number; costs?: Record<string, number> }> {
    const agent = await this.agentRepository.findOne({ where: { id: agentId, organizationId } });
    await this.executionAccess.assertCanExecute(options.principal, agent, 'Agent');
    if (!agentIsInvokable(agent)) {
      throw new BadRequestException(`"${agent!.name}" is ${agent!.status}; only an active agent can be called.`);
    }
    const engine = this.moduleRef?.get(AgentExecutionEngine, { strict: false });
    if (!engine) throw new BadRequestException('Workflow agents cannot be called from this server.');
    const execution: any = await engine.execute(
      agent!,
      organizationId,
      userId as string,
      {
        input: { message: input },
        metadata: { parentRunId: options.parentRunId, source: 'sub_agent' },
        principal: options.principal,
      },
      undefined,
      { nestingDepth: 1, workspaceRunId: options.parentRunId },
    );
    return execution;
  }


  /**
   * React to an approval decision. On 'approved' the run is moved
   * back to RUNNING and re-queued for the next step. So it is on
   * 'rejected': the rejection, with who and their note, goes back to the
   * agent as the call's result and it carries on without the action (run
   * 16cf7e67 was cancelled outright by a rejection whose note said what to
   * do instead). Only a rejection that asks to stop the run
   * (`payload._stopRun`) cancels it, and so does an expiry, except for a
   * change set or a write whose outcome was lost: those resume either way.
   *
   * Either way the request_approval call's result becomes the decision
   * ({ approved, decided_by, decision_reason }), as the tool promises: the
   * model saw "Awaiting human approval" and, resumed, had no way to tell
   * it was approved, by whom, or what the reviewer wrote.
   */
  private async handleApprovalDecided(approval: {
    id?: string;
    runId: string | null;
    status: 'approved' | 'rejected' | 'expired';
    decisionReason: string | null;
    decidedBy?: string | null;
    toolCallId: string | null;
    payload?: Record<string, any> | null;
  }): Promise<void> {
    // A held tool call has no run: ToolApprovalGateService runs it.
    if (!approval.runId) return;
    const run = await this.runRepository.findOne({ where: { id: approval.runId } });
    if (!run) return;
    if (run.status !== AgentRunStatus.WAITING_APPROVAL) return;

    // Only request_approval's own call gets the decision as its result. A
    // held tool call (an ask-first or amount rule, `_gate` in its payload)
    // gets its real result when it runs after the approval; writing the
    // decision too gave that call two results, and the model read the
    // first one, the decision, as the call's outcome. A write whose outcome
    // was lost gets the decision added to its result by the step that
    // resumes (AgentStepProcessor.tellUnknownWriteDecision).
    const kind = approval.payload?.kind;
    if (kind !== 'change_set' && kind !== 'unknown_outcome' && !approval.payload?._gate) {
      await this.recordDecisionForModel(run, approval);
    }

    // The decision on the run's log: who, what, and their note. Written
    // with the status it moves the run to, and only while the run is still
    // waiting (a second listener, or a cancel in between, writes nothing).
    const decided: RunEventDraft = {
      type: 'approval_decided',
      step: null,
      payload: {
        approvalId: approval.id ?? null,
        kind: kind === 'change_set' || kind === 'unknown_outcome' ? kind : approval.payload?._gate ? 'tool_call' : 'run',
        status: approval.status,
        decidedBy: approval.status === 'expired' ? null : approval.decidedBy ?? null,
        decisionReason: approval.decisionReason ?? null,
        toolCallId: approval.toolCallId ?? null,
        ...(approval.status === 'rejected' && approval.payload?._stopRun === true ? { stopRun: true } : {}),
      },
    };
    const waiting = { id: run.id, status: AgentRunStatus.WAITING_APPROVAL };

    // A rejection goes back to the agent, which carries on without the
    // action; a rejection that asks to stop the run, and an expiry, end it.
    // A script's change set (code mode) resumes the run whatever the
    // decision short of a stop: rejected or expired, none of it runs, the
    // model is told so and carries on (docs/design/code-mode.md, part D). So
    // does a write whose outcome was lost (unknown-writes.ts): rejected or
    // expired, the model is told to carry on without it.
    const stopRun = approval.status === 'rejected' && approval.payload?._stopRun === true;
    const resume = !stopRun && (approval.status !== 'expired' || kind === 'change_set' || kind === 'unknown_outcome');
    if (resume) {
      if (!(await writeRun(this.runRepository, waiting, { status: AgentRunStatus.RUNNING }, [decided]))) return;
      run.status = AgentRunStatus.RUNNING;
      // Same seq-from-timestamp rule as the resume path above, and for
      // the same reason. Without a seq the processor read it as 0 and
      // enqueued the next step as `step:<runId>:1` -- an id already in
      // Redis from before the pause, which Bull drops silently. The run
      // then sat RUNNING with nothing queued until the reaper timed it
      // out half an hour later with a misleading "worker likely
      // terminated".
      const resumeSeq = Date.now();
      await this.runtimeQueue.add('next-step', { runId: run.id, seq: resumeSeq, step: run.currentStep }, {
        jobId: `step:${run.id}:${resumeSeq}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 50,
      });
      this.logger.log(`run ${run.id} resumed after approval`);
      // Whoever follows the run live (a web chat visitor waiting on the
      // reply) learns it is working again.
      this.emitEvent(run.id, 'approval.decided', { status: approval.status, resumed: true });
    } else {
      const error = approval.status === 'expired'
        ? 'approval expired'
        : `approval rejected${approval.decisionReason ? `: ${approval.decisionReason}` : ''}`;
      if (!(await writeRun(this.runRepository, waiting, { status: AgentRunStatus.CANCELLED, error }, [decided]))) return;
      run.status = AgentRunStatus.CANCELLED;
      run.error = error;
      await releaseRunWorkspaces(this.workspaceRepository, run.id, this.runRepository);
      // Anything else the run was waiting on means nothing now.
      if (stopRun) await this.closeApprovalsOfCancelledRun(run.id, run.organizationId, approval.decidedBy ?? null);
      this.logger.log(`run ${run.id} cancelled after approval ${approval.status}${stopRun ? ' (stop run)' : ''}`);
      // The run's live stream ends here, with why: a visitor waiting on the
      // reply was otherwise left on a reply that never came.
      this.emitEvent(run.id, 'run.cancelled', {
        error,
        reasonCode: approval.status === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_REJECTED',
      });
    }
  }

  /**
   * Write the decision over the request_approval call's "Awaiting human
   * approval" result, so the model reads it when the run resumes (and a
   * later run in the same conversation reads a rejection). Best effort: a
   * failure here never holds the run.
   */
  private async recordDecisionForModel(
    run: AgentRun,
    approval: { status: 'approved' | 'rejected' | 'expired'; decisionReason: string | null; decidedBy?: string | null; toolCallId: string | null },
  ): Promise<void> {
    if (!run.conversationId || !approval.toolCallId) return;
    try {
      const decidedBy = approval.status === 'expired' ? null : await this.deciderName(approval.decidedBy ?? null);
      const decision = {
        approved: approval.status === 'approved',
        status: approval.status,
        decided_by: decidedBy,
        decision_reason: approval.decisionReason ?? null,
        // A rejection does not end the run: the agent is told, in words, to carry on without it.
        ...(approval.status === 'rejected' ? { message: rejectionForModel(decidedBy, approval.decisionReason ?? null) } : {}),
      };
      const content = JSON.stringify(decision);
      const updated = await this.messageRepository.update(
        { conversationId: run.conversationId, toolCallId: approval.toolCallId },
        { content },
      );
      if (!updated.affected) {
        const msg = Message.createToolResultMessage(run.conversationId, approval.toolCallId, content);
        msg.runId = run.id;
        await this.messageRepository.save(msg);
      }
    } catch (err: any) {
      this.logger.warn(`could not record the approval decision for run ${run.id}: ${err?.message ?? err}`);
    }
  }

  /** The reviewer by name (or email), for the model; null when unknown. */
  async deciderName(userId: string | null): Promise<string | null> {
    if (!userId) return null;
    try {
      const user = await this.messageRepository.manager.getRepository(User).findOne({
        where: { id: userId },
        select: { id: true, firstName: true, lastName: true, email: true },
      });
      if (!user) return null;
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
      return name || user.email || null;
    } catch {
      return null;
    }
  }
}

/**
 * Translate a legacy `type` parameter ('fact', 'preference', 'context',
 * 'episode', 'instruction') into a canonical memory tier. The legacy
 * type field carried two orthogonal axes — durability and shape —
 * that the canonical schema separates: durability becomes `tier`, shape
 * becomes free-form metadata. This mapping keeps existing prompts and
 * agent definitions working without re-prompting.
 */
export function legacyTypeToTier(t: string | undefined): Tier {
  switch (t) {
    case 'context':
      return 'short';
    case 'fact':
    case 'preference':
    case 'instruction':
      return 'long';
    case 'episode':
    default:
      return 'project';
  }
}
