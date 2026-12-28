import { replyText } from '../llm-providers/reply-text';
import { Inject, Injectable, Optional, forwardRef } from '@nestjs/common';
import { Between, FindOptionsWhere, In, Not } from 'typeorm';

import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { RunEventDraft } from './run-events';
import { RunChange, writeRun } from './run-event-writer';
import { StepOutcome, claimRun, heldBy, holdLease, runLeaseConfig } from './run-lease';
import { serveRunFromLog } from './run-log-source';
import { CallFinished, StepJournal } from './run-resume';
import { hidePersonalDataAlways } from './run-log-privacy';
import { HideValues, resultDetails, startedDetails } from './tool-event-details';
import { explorerCapReached, explorerToolCap, isReadOnlyRun, readOnlyAgent, readOnlyTools } from './read-only-run';
import { settleMachineWait, startMachineWait } from './machine-wait';
import { UnknownOutcomeCall, approvalReason, decisionForModel, needsCareOnResume, reattempt, rejectionForModel, settledByRetry, tellModel, tellModelSettled, unknownWriteSettings } from './unknown-writes';
import { Message, MessageRole, MessageType } from '../../entities/message.entity';
import { AgentRuntimeService } from './agent-runtime.service';
import { ChatRequest, ChatResponse } from '../llm-providers/llm-providers.service';
import { ToolExecutionOptions, ToolExecutionResult } from '../tools/tool-executor.service';
import { Agent } from '../../entities/agent.entity';
import { AgentVerifierHelper, CheckerConfig, VerifyPanelResult, checkerNotesOf, checkerOutputLimit, checkerVerdicts, evidenceBudget, runEvidence } from './agent-verifier.helper';
import { RunToolResult, toolResultsFromMessages } from './checker-evidence';
import { ALWAYS_ON_COMPACTION, AgentContextCompactor, actionPredicate, carriedContextSummary } from './agent-context-compactor.helper';
import { checkRunLimits, costCapOf, describeLimitTrip, formatToolError } from './run-limits';
import { AgentConstraintsService } from '../agent-constraints/agent-constraints.service';
import { findModelNotFound, isModelNotFoundError } from '../llm-providers/model-errors';
import type { RoutingPolicy } from '../model-catalog/routing/model-router';
import { decideEscalation, nextRoutingPolicy, planPosition } from '../model-catalog/routing/verify-escalation';
import { AgentMemoryKeeper, alreadyReportedBlock } from './agent-memory.keeper';
import { agentEnvironmentId, agentRunnerId, callsAgents, mayCallAgent } from './agent-capabilities';
import { loadAgentTools } from './agent-tool-scope';
import { Tool } from '../../entities/tool.entity';
import { emitStreamChunk } from './llm-stream-events';
import { answerCallMessages, composesFinalAnswer } from './final-answer';
import { markUnverifiedAnswer, topFailureKind, unverifiedLine, unverifiedReason } from './unverified-answer';
import { AgentRoleCall, ModelRoleCall, Team, TeamRole, stampOf, teamOf, teammateToolName } from './autonomous-team';
import { ANSWER_CHECK_ROLE, AutonomousStrategyRunner, CONTEXT_SUMMARY_ROLE, answeredBy, chargeRole, checkTokens, checkedBy, checkerOf, childBudget, keptText, teammateLabel } from './autonomous-strategy.runner';
import type { ResolvedRunLimits } from './run-limits';
import { hitDetail, type ApprovalGateHit } from '../tools/tool-approval-gate.service';
import { NamedTool, readableToolName } from '../tools/tool-readable-name';
import { RunAction, actionSteps, toolIdsOf } from './run-actions';
import { watchRunCancel } from './run-cancel-signal';
import { AbortedModelCallError } from '../llm-providers/aborted-call';


/**
 * `processStep` was the bulk of AgentRuntimeService — a single 500-line
 * method orchestrating the autonomous-agent inner loop. Splitting it
 * into its own class keeps the runtime service focused on
 * lifecycle / public API.
 *
 * The processor holds a `forwardRef` to AgentRuntimeService so it can
 * reach the same repos and helpers without re-injecting them. All
 * other state (run rows, conversations, messages) is read from the
 * database fresh on every step — there is no per-instance state on
 * this class.
 */

/**
 * Per-step input/output cap in the persisted json column. Shared with
 * the workflow engine's node results via `persist-cap`, so the two
 * execution shapes truncate at the same size and with the same marker.
 */
import { capPersistedPayload } from './persist-cap';
import { toolResultTextForModel } from './tool-result-for-model';
import { subAgentStep } from './sub-agent-steps';
import { canReference } from '../../common/authorization/private-visibility';
import { describePrincipal, principalOfRun } from '../../common/authorization/execution-access.service';
import { runWithRequestContext, updateRequestContext } from '../../common/request-context';
import { runClock } from './run-clock';
import { Costs, addCosts, addSpend, costsOf, spentCosts, subtractCosts } from '../../common/money';
import { addCostGate, capCurrencies, capOf, capTrip, describeCapTrip } from '../../common/cost-caps';
import { Model } from '../../entities/model.entity';
import { Api } from '../../entities/api.entity';
import { ToolDiscoveryService } from '../tool-discovery/tool-discovery.service';
import { CALL_TOOL, GET_TOOL, META_TOOL_DEFINITIONS, RUN_CODE, RUN_CODE_DEFINITION, SEARCH_TOOLS } from '../tool-discovery/meta-tools';
import { codeNames } from '../tool-discovery/tool-signature';
import { ToolModeDecision, decideToolMode } from './agent-tool-mode';
import { Organization } from '../../entities/organization.entity';
import { CodeModeService } from '../code-mode/code-mode.service';
import { codeModeLimits } from '../code-mode/code-mode.settings';
import { CodeModeConfig, grantsLeftFor } from '../code-mode/code-write-policy';
import { buildExtract } from '../code-mode/code-extract';
import { CodeResultForModel, changeSetOutcomeForModel, codeResultForModel } from '../code-mode/code-result';
import { AlwaysOnService } from './always-on/always-on.service';
import { MACHINE_FAILED, type MachineProblem, WORKSPACE_BUSY, WORKSPACE_WAKING, machineProblem } from '../runner/hosted-dispatch';
import { earlierReportedItems, forbidsRepeats, issueRuleOf, markAlreadyReported, markOutsideIssueRule, markRequestWindow, speaksOfEarlierReports } from './answer-checks';
import { requestWindow } from './date-arithmetic';
import { NO_ANSWER_CODES, NO_ANSWER_REASONS, type NoAnswerKind, noAnswerError, noAnswerNudge, noAnswerOf, noAnswerRetryCap, noAnswerStage } from './no-answer';
import { stoppedAtOutputLimit } from '../llm-providers/output-limit';
import { syncMachineSpend } from './machine-spend';
import { stepMachine } from './step-machine';
import { PendingClientToolCall, clientToolDefinitions, clientToolStep, isClientToolCall } from './client-tools';
import { toolNotFoundMessage } from './closest-tool-names';

/** How many of an agent's earlier answers a "skipped as already reported" claim is checked against, and from how many days back. */
export const EARLIER_ANSWERS_MAX = 50;
export const EARLIER_ANSWERS_DAYS = 90;
/** One line per namespace a script can use: `petstore (19 functions)`. */
function namespaceSummary(tools: Tool[]): string[] {
  const counts = new Map<string, number>();
  for (const { namespace } of codeNames(tools).values()) counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([ns, n]) => `${ns} (${n} function${n === 1 ? '' : 's'})`);
}
/**
 * A run in one of these is finished and no worker may write it back to
 * running — the same list `AgentRun.isDone()` answers with.
 */
const TERMINAL_STATUSES: AgentRunStatus[] = [
  AgentRunStatus.COMPLETED,
  AgentRunStatus.FAILED,
  AgentRunStatus.CANCELLED,
  AgentRunStatus.TIMEOUT,
];

/**
 * The agent columns an autonomous step actually reads.
 *
 * `relations: { agent: true }` pulled the whole agent row once per step of
 * every run, and the two heaviest columns on it — `pipeline` (workflow-only)
 * and `metadata` (which carries the inline version history) — are never read
 * on this path. Listing the rest narrows the join without costing a second
 * query. `agent-columns.spec.ts` fails if a new Agent column is added and
 * not classified here.
 */
export const AGENT_STEP_COLUMNS = {
  id: true,
  name: true,
  description: true,
  organizationId: true,
  visibility: true,
  teamId: true,
  status: true,
  version: true,
  variables: true,
  settings: true,
  mode: true,
  instructions: true,
  personality: true,
  alwaysOn: true,
  toolIds: true,
  modelConfig: true,
  memoryConfig: true,
  agentConfig: true,
  isTemporary: true,
  parentRunId: true,
  collaboration: true,
  models: true,
  webhookUrl: true,
  totalExecutions: true,
  successfulExecutions: true,
  checkedExecutions: true,
  passedCheckExecutions: true,
  totalCost: true,
  averageExecutionTime: true,
  lastExecutedAt: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Agent columns deliberately left out of AGENT_STEP_COLUMNS. Branding and
 * visitor rules face the public on the agent's channels; the limits a
 * visitor run is held to arrive on the run itself (maxCostCents, set by
 * the channel policy), so no step reads them.
 */
export const AGENT_STEP_COLUMNS_OMITTED = ['pipeline', 'metadata', 'branding', 'visitorRules', 'apiGatewayId', 'apiAccessScope', 'apiAccessTeamId'] as const;

/** The call a run's recorded final step describes. */
type FinalCall = {
  cost: number;
  /** The call's spend per currency (common/money.ts). */
  costs?: Costs;
  inputTokens: number;
  outputTokens: number;
  routing?: ChatResponse['routing'];
  /** The model that answered, as the provider named it. */
  model?: string;
  messageCount: number;
  toolCount: number;
  startedAt: number;
  /** Set when the answer call did not produce the answer and the draft stood in. */
  fallback?: 'error' | 'empty' | 'output_limit';
  error?: string;
};

/**
 * A tool call an approval policy's amount rule held, waiting on
 * `run.workingMemory.gatedToolCalls` for its approval.
 */
type GatedToolCall = {
  toolCallId: string;
  toolId: string;
  toolName: string;
  parameters: Record<string, any>;
  approvalId: string;
  /** The rule in plain words. */
  rule: string;
};

/**
 * A tool call that found its hosted machine still starting (or another job
 * in the person's workspace), waiting on `run.workingMemory.wakingToolCalls`
 * to run again once the run wakes (retryWakingCalls).
 */
type WakingToolCall = {
  toolCallId: string;
  toolId: string;
  toolName: string;
  parameters: Record<string, any>;
  /** When the machine first answered "starting" for this call: its cold start, on the step (step-machine.ts). */
  wakingSince?: number;
  /** The machine was up but another run held the workspace (`workspace_busy`), not starting. */
  busy?: boolean;
};

/** Why a run's hosted machine could not start: a sentence, and its raw error with secrets masked. */
type MachineFailure = MachineProblem;

/** A waking machine, or another job in the person's workspace: sleep and try the call again. */
function isWaking(result: ToolExecutionResult): boolean {
  return !result.success && (result.metadata?.runnerErrorCode === WORKSPACE_WAKING || result.metadata?.runnerErrorCode === WORKSPACE_BUSY);
}

/** The workspace is up but another run holds it: the call waits its turn, nothing is starting. */
function isBusy(result: ToolExecutionResult): boolean {
  return !result.success && result.metadata?.runnerErrorCode === WORKSPACE_BUSY;
}

/**
 * What a run that sleeps for its hosted workspace is waiting on, as the
 * step records it and the run page shows it. A workspace another run is
 * using is not starting: saying so sent people looking for a cold start
 * that was a queue.
 */
export const WORKSPACE_STARTING_REASON = 'the hosted workspace is starting';
export const WORKSPACE_BUSY_REASON = 'Waiting for the workspace (another run is using it)';

/** The sleep's step output: busy only when every waiting call found the workspace in use. */
export function workspaceWaitOutput(allBusy: boolean): { reason: string; waitingFor: 'workspace' | 'machine' } {
  return allBusy ? { reason: WORKSPACE_BUSY_REASON, waitingFor: 'workspace' } : { reason: WORKSPACE_STARTING_REASON, waitingFor: 'machine' };
}

/** The machine behind the call failed to start or wake within the budget (HostedDispatchError's `machine`). */
function machineFailureOf(result: ToolExecutionResult): MachineFailure | null {
  if (result.success || !result.metadata?.[MACHINE_FAILED]) return null;
  const raw: string | null = result.metadata?.machineError ?? null;
  return machineProblem(raw);
}

/**
 * A script's change set waiting for a person (code mode), on
 * `run.workingMemory.pendingChangeSets`: the run_code call it answers, its
 * trace, its approval, and what the model will read with the outcome.
 */
type PendingChangeSet = {
  toolCallId: string;
  codeExecutionId: string;
  approvalId: string;
  forModel: CodeResultForModel;
};

/** Where the run stood before a call of a step (durable runs step 4): what closeCall diffs against. */
type CallMark = {
  steps: number;
  cost: number;
  costs: Costs;
  tokens: number;
  toolCalls: number;
  workingMemory: any;
  metadata: any;
  /** The step's own bookkeeping: a list's length, or a value. */
  locals: Record<string, any>;
};

/** A call of a step on the log as started, not yet as finished. */
type OpenCall = {
  callIndex: number;
  tool: string;
  toolCall: { result?: any; error?: string; executionTime?: number; cached?: boolean };
  mark: CallMark;
};

@Injectable()
export class AgentStepProcessor {
  constructor(
    @Inject(forwardRef(() => AgentRuntimeService))
    private readonly s: AgentRuntimeService,
    private readonly verifier: AgentVerifierHelper,
    private readonly compactor: AgentContextCompactor,
    private readonly constraints: AgentConstraintsService,
    @Optional() discovery?: ToolDiscoveryService,
    // run_code (code mode); without it the code tool mode answers that it is not available.
    @Optional() private readonly codeMode?: CodeModeService,
    // Always on: wakes that arrive while a standing-thread run works are
    // handed to it before its next model call.
    @Optional() @Inject(forwardRef(() => AlwaysOnService)) private readonly alwaysOn?: AlwaysOnService,
  ) {
    this.discovery = discovery ?? new ToolDiscoveryService();
  }

  /** search_tools and get_tool for discover mode; keyword-only when embeddings are not wired. */
  private readonly discovery: ToolDiscoveryService;

  /**
   * Per-step-object memo of the capped payload written to Postgres.
   *
   * `commitStep` rewrites the whole `steps` array every step, so capping it
   * from scratch each time re-serialized every prior step's input and output:
   * step k paid for k payloads, Σk = N²/2 for an N-step run. The step objects
   * themselves are append-only, so each one only has to be capped once. A
   * WeakMap keyed on the step object means nothing has to be invalidated and
   * a finished run's entries are collectable.
   */
  private readonly cappedStepCache = new WeakMap<object, any>();

  /** Markers recorded during a step that leave no trace in the row (a compaction), written with its commit. */
  private readonly pendingNotes = new WeakMap<AgentRun, RunEventDraft[]>();

  private noteEvent(run: AgentRun, note: RunEventDraft): void {
    this.pendingNotes.set(run, [...(this.pendingNotes.get(run) ?? []), note]);
  }

  /**
   * Process one step of a run, holding its lease (durable runs step 3,
   * run-lease.ts). The run is claimed first: due, its lease free or lapsed
   * and, when `step` is given (a queued nudge's), still at that step. Not
   * claimed, nothing happens: 'done' for a run that is gone or finished
   * (as before), 'held' for one another worker holds, that is not due, or
   * that has moved past the nudge's step. The lease is renewed while the
   * step runs and let go when it returns or throws; the step's writes are
   * fenced on it. A step that leaves the run asleep queues its wake for
   * when it is due (the wake sweep catches one that is lost).
   */
  async processStep(runId: string, options: { step?: number } = {}): Promise<StepOutcome> {
    const config = runLeaseConfig();
    const claim = await claimRun(this.s.runRepository, runId, { leaseMs: config.leaseMs, step: options.step, maxTakeovers: config.maxTakeovers });
    if ('reason' in claim) {
      if (claim.reason === 'missing') {
        this.s.logger.warn(`Run ${runId} not found, skipping`);
        return 'done';
      }
      if (claim.reason === 'done') {
        this.s.logger.debug(`Run ${runId} already done, skipping`);
        return 'done';
      }
      if (claim.reason === 'stopped') {
        // The takeover cap: the claim failed the run (on its log) instead of starting the step again.
        this.s.logger.warn(`Run ${runId}: its step was taken over ${config.maxTakeovers} times in a row (attempt ${claim.attempt}); the run failed`);
        this.s.emitEvent(runId, 'run.failed', { error: claim.error, reasonCode: 'TAKEOVER_LIMIT' });
        return 'done';
      }
      this.s.logger.debug(`Run ${runId} not claimed (${claim.reason}), skipping`);
      return 'held';
    }
    if (claim.takenOver) {
      this.s.logger.warn(`Run ${runId}: took over a lapsed lease (attempt ${claim.attempt}); its step resumes from the log`);
    }
    const lease = holdLease(this.s.runRepository, runId, claim.owner, config, this.s.logger);
    let outcome: StepOutcome;
    try {
      // Every step in a scope of its own, whatever drives it (the queue, an
      // inline child, a resume after input or an approval): the gate on the
      // currencies its models may be priced in ends with it, and a child
      // run inline in its parent keeps the parent's gate as well.
      outcome = await runWithRequestContext({ runId }, () => this.processLeasedStep(runId, claim.owner));
    } finally {
      await lease.release().catch((err: any) =>
        this.s.logger.warn(`Could not let go of the lease on run ${runId} (it lapses by itself): ${err?.message ?? err}`),
      );
    }
    if (outcome === 'waiting') await this.queueWake(runId);
    return outcome;
  }

  /** A run left asleep by its step: queue the nudge for its wake time. */
  private async queueWake(runId: string): Promise<void> {
    const row = await this.s.runRepository.findOne({ where: { id: runId }, select: { id: true, status: true, currentStep: true, nextWakeAt: true } as any });
    if (!row || row.status !== AgentRunStatus.SLEEPING || !row.nextWakeAt) return;
    const at = new Date(row.nextWakeAt).getTime();
    try {
      await this.s.runtimeQueue.add('next-step', { runId, seq: at, step: row.currentStep }, {
        jobId: `step:${runId}:${at}`,
        delay: Math.max(0, at - Date.now()),
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 50,
      });
    } catch (err: any) {
      // The run is due at nextWakeAt whatever the queue does: the wake sweep nudges it.
      this.s.logger.warn(`Could not queue the wake of run ${runId}; the wake sweep will: ${err?.message ?? err}`);
    }
  }

  private async processLeasedStep(runId: string, leaseOwner: string): Promise<'continue' | 'done' | 'waiting'> {
    const row = await this.s.runRepository.findOne({
      where: { id: runId },
      relations: { agent: true },
      // Narrow the joined agent: `pipeline` and `metadata` are the two
      // biggest columns on the row and neither is read on the autonomous
      // path. Still one query.
      select: { agent: { ...AGENT_STEP_COLUMNS } } as any,
    });
    if (!row) {
      this.s.logger.warn(`Run ${runId} not found, skipping`);
      return 'done';
    }
    // The step works on the run as its log describes it, not the row's cache
    // of it (durable runs step 5, run-log-source.ts).
    const { run } = await serveRunFromLog(this.s.runRepository, row, 'step');
    // The claim's token: every write this step makes is fenced on it (heldBy).
    run.leaseOwner = leaseOwner;
    // Every model call of this step is told the date on the clock of whoever
    // the run is for (run-clock.ts), not the worker's UTC.
    updateRequestContext({ clock: runClock(run) });

    // Check if run is still active
    if (run.isDone()) {
      this.s.logger.debug(`Run ${runId} already done (${run.status}), skipping`);
      return 'done';
    }
    // Woken: a run claimed asleep was due, so it is running again, and this
    // step's commit says so (and makes it due again, not at the old wake).
    if (run.status === AgentRunStatus.SLEEPING) run.status = AgentRunStatus.RUNNING;

    // Optimistic-lock token: the step number we believe we're processing.
    // Every step-completing write is guarded on this via commitStep(), so a
    // duplicate/concurrent processing of the same step can't double-count
    // cost or steps — the loser's UPDATE matches 0 rows and it aborts.
    const expectedStep = run.currentStep;

    // The organization used to be loaded twice per step with the identical
    // query — once inside resolveLimits and again ~80 lines below to build
    // the system prompt. Load it once and hand it to both.
    const organization = await this.loadOrganization(run.organizationId);

    // Enforce limits. The trip carries both a machine-readable code and
    // an explanation, so a caller can decide whether to retry smaller,
    // raise the ceiling, or escalate, rather than seeing a bare stop.
    const resolvedLimits = await this.s.misc.resolveLimits(run, organization);
    // Fail closed on currency: from here on, a model priced in a currency
    // this run has no spending limit for is refused before it is called
    // (common/cost-caps.ts). A visitor run on a channel with spending limits
    // is held to the channel's currencies too, and says so when it is that.
    if (run.channelId && Array.isArray(run.limits?.costCurrencies)) {
      addCostGate({ currencies: run.limits!.costCurrencies!, owner: 'channel' });
    }
    addCostGate({ currencies: capCurrencies(costCapOf(resolvedLimits)), owner: 'agent' });
    const limitCheck = checkRunLimits(run, resolvedLimits);
    if (limitCheck) {
      run.status = AgentRunStatus.FAILED;
      run.error = `${limitCheck.code}: ${limitCheck.message}`;
      // With what it had already done: a run that posted its review and then
      // ran out of tokens is not a bare "Failed" (run bb646519).
      run.metadata = { ...(run.metadata || {}), limitTrip: limitCheck, actionsTaken: await this.actionsTakenBy(run) };
      // Guarded like every other terminal write (see commitStep): the
      // trip must not overwrite a status that is already final.
      if (!(await this.commitStep(run, expectedStep))) return 'done';
      this.s.emitEvent(runId, 'run.failed', {
        error: run.error,
        reasonCode: limitCheck.code,
        reason: limitCheck.message,
      });
      return 'done';
    }

    const stepStart = Date.now();
    // An explorer's run sees the agent without memory, agents or code mode (read-only-run.ts).
    const agent = isReadOnlyRun(run) ? readOnlyAgent(run.agent) : run.agent;

    // The run's scope, re-checked against its agent on every step, not only
    // when the run started: a run resumed after input, an approval or a
    // wait -- or one whose starter left the agent's team mid-run, or whose
    // agent moved to another team -- stops here with a reason instead of
    // carrying on in a scope it no longer has.
    const principal = principalOfRun(run);
    // An agent acting as itself is the actor of every audit row this step
    // writes (AuditLogService reads it from the scope).
    updateRequestContext({ actor: principal.kind === 'agent' ? { kind: 'agent', agentId: principal.agentId } : null });
    const agentAccess = await this.s.executionAccess.canExecute(principal, agent);
    if (!agentAccess.allowed) {
      run.status = AgentRunStatus.FAILED;
      run.error = `Run stopped: ${describePrincipal(principal)} can no longer run this agent (${agentAccess.reason}).`;
      if (!(await this.commitStep(run, expectedStep))) return 'done';
      this.s.emitEvent(runId, 'run.failed', { error: run.error, reasonCode: 'SCOPE_REVOKED' });
      return 'done';
    }

    // Enforce collaboration rules.maxTotalCost across sibling runs: whole
    // units of the organization's currency, held per currency, spend in
    // any other currency counting as over (common/cost-caps.ts).
    if (run.parentRunId && agent.collaboration?.rules?.maxTotalCost) {
      const siblingRuns = await this.s.runRepository.find({ where: { parentRunId: run.parentRunId } });
      const siblingCosts = siblingRuns.reduce<Costs>((sum, sr) => addCosts(sum, costsOf(sr)), {});
      const over = capTrip(siblingCosts, capOf(agent.collaboration.rules.maxTotalCost * 100, resolvedLimits.currency ?? 'USD'), { inclusive: true });
      if (over) {
        run.status = AgentRunStatus.FAILED;
        run.error = `Collaboration total cost limit exceeded (${describeCapTrip(over)})`;
        // Guarded like every other terminal write (see commitStep): a run
        // cancelled while this worker was starting up stays cancelled.
        if (!(await this.commitStep(run, expectedStep))) return 'done';
        this.s.emitEvent(runId, 'run.failed', { error: run.error });
        return 'done';
      }
    }

    // If this is a collaboration orchestrator (and NOT a child run), delegate to collaboration handler
    if (agent.collaboration?.strategy && agent.collaboration.participants?.length > 0 && !run.parentRunId) {
      return this.s.collaboration.processCollaborationStep(run, agent);
    }

    try {
      // Load the agent's tools, org-scoped. `agent.toolIds` is a plain
      // string array with no referential integrity, so an id from another
      // tenant survives in it — and these tool names, descriptions and
      // parameter schemas go straight into the model's prompt. Execution
      // fails closed in ToolExecutorService, so the scoping here is what
      // keeps the disclosure from happening in the first place.
      // The same goes for team and private tools outside the run's scope:
      // they are neither described to the model nor, in ToolExecutorService,
      // run for it.
      // (principal: the run's, resolved above)
      // An explorer's run holds only the tools that read (read-only-run.ts).
      const tools = await this.s.executionAccess.filterExecutable(principal, await this.resolveTools(agent)).then((executable) =>
        isReadOnlyRun(run) ? readOnlyTools(executable) : executable,
      );

      // What an earlier attempt of this step did before it stopped (its
      // worker died, or the job was retried): the model's answer and each
      // call's outcome, on the run's log. This attempt resumes from them
      // and does none of it again (durable runs step 4, run-resume.ts).
      const journal = await StepJournal.read(this.s.runRepository, run);
      if (journal.resuming) this.s.logger.log(`Run ${runId}: step ${expectedStep} resumes from its log`);

      // Calls that found their hosted machine starting run again first.
      if (Array.isArray(run.workingMemory?.wakingToolCalls) && run.workingMemory.wakingToolCalls.length > 0) {
        return await this.retryWakingCalls(run, agent, tools, resolvedLimits, expectedStep, stepStart, journal);
      }

      // Calls an approval policy held on an earlier step, scripts' change
      // sets and writes whose outcome was lost, now decided: the approved
      // ones run (a lost write's decision is told), as a step of their own,
      // before the model is asked anything (it needs their results).
      if (
        (Array.isArray(run.workingMemory?.gatedToolCalls) && run.workingMemory.gatedToolCalls.length > 0) ||
        (Array.isArray(run.workingMemory?.pendingChangeSets) && run.workingMemory.pendingChangeSets.length > 0) ||
        (Array.isArray(run.workingMemory?.unknownOutcomeCalls) && run.workingMemory.unknownOutcomeCalls.length > 0)
      ) {
        return await this.runApprovedCalls(run, agent, tools, resolvedLimits, expectedStep, stepStart, journal);
      }

      // The roles this step works with (autonomous-team.ts), read from the
      // agent on every step like its instructions are.
      const team = teamOf(agent, run);
      const runner = new AutonomousStrategyRunner(this.s, this.verifier);

      // Direct, discover or code (agent-tool-mode.ts), decided once per run.
      // In discover mode the model sees the three meta-tools plus the pinned
      // tools; every other tool is found with search_tools and run with
      // call_tool, and stays exactly as callable as in direct mode. Code mode
      // adds run_code.
      const toolMode = await this.toolModeFor(run, agent, team, tools);
      const discover = toolMode.mode !== 'direct';
      const pinned = new Set(Array.isArray(agent.agentConfig?.pinnedToolIds) ? agent.agentConfig.pinnedToolIds : []);
      const offeredTools = discover ? tools.filter((t) => pinned.has(t.id)) : tools;

      // Explore, extract, patch opens with its explorers and the brief, as
      // a step of its own, before the main role's first call.
      if (team.strategy === 'explore_extract_patch' && !run.workingMemory?.brief && !run.workingMemory?.explored) {
        return await this.explorePhase(run, agent, team, runner, resolvedLimits, expectedStep, stepStart);
      }

      // Memory on: the run looks up what it saved before, once, at its start,
      // and every step carries what it found (AgentMemoryKeeper.recallAtStart,
      // recorded as a memory_recall step). The model does not have to think
      // of calling recall_memory for it.
      const memory = new AgentMemoryKeeper(this.s, runner);
      let memoryContext = '';
      if (agent.memoryConfig?.enabled) {
        try {
          memoryContext = await memory.recallAtStart(agent, run, async () => {
            if (!run.conversationId) return '';
            const [last] = await this.s.messageRepository.find({ where: { conversationId: run.conversationId, role: MessageRole.USER as any }, order: { createdAt: 'DESC' }, take: 1 });
            if (!last) return '';
            return typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
          });
        } catch (err) {
          this.s.logger.warn(`Failed to recall memories for run ${runId}: ${err.message}`);
        }
      }

      // An agent told to leave out what it already reported is told what
      // that is: the items its earlier answers listed, from the same answers
      // and by the same rule the answer check holds it to. Read once, at the
      // start of the run; buildMessages puts it beside the instructions.
      if (forbidsRepeats(agent.instructions ?? '') && run.workingMemory?.alreadyReported === undefined) {
        await this.alreadyReportedFor(run);
      }
      // An agent whose instructions say which issues are problems ("labels
      // or titles indicate bugs, ...") has its rule kept on the run: each
      // tool result marks the issues the rule cannot let in (toolResultForModel).
      if (run.workingMemory?.issueRuleLabels === undefined) {
        const rule = issueRuleOf(agent.instructions ?? '');
        if (rule) run.workingMemory = { ...(run.workingMemory ?? {}), issueRuleLabels: [...rule.labels] };
      }

      // Explore, extract, patch: the main role works from the brief the
      // explorers and the summariser prepared (explorePhase).
      if (run.workingMemory?.brief) {
        memoryContext +=
          '\n\n## Brief from exploration\n' +
          'Other models explored this task with the tools, and a summariser condensed what they found. ' +
          'Work from it; check anything you rely on.\n' +
          JSON.stringify(run.workingMemory.brief, null, 2);
      } else if (run.workingMemory?.explored && team.strategy === 'explore_extract_patch') {
        memoryContext +=
          '\n\n## No brief from exploration\n' +
          'Other models were sent to explore this task first, but none came back with findings. ' +
          'Do the task yourself with the tools, from the start.';
      }
      // An explorer's own run: gather, do not solve.
      if (team.main.purpose === 'explorer') {
        memoryContext +=
          '\n\n## Your job on this run\n' +
          'You are exploring for another model. Use the tools to find what matters for the task: facts, ' +
          'records, files, results, dead ends. Report what you found, with specifics, rather than a finished answer. ' +
          'Change nothing: you hold only tools that read. Do not edit files, commit, push, open pull requests or send anything; ' +
          'the model that patches comes after you and works from your report.';
      }
      // At its tool-call cap: no tools left, and told so.
      if (explorerCapReached(run)) {
        memoryContext +=
          `\n\nYou have used all ${explorerToolCap(run)} of your tool calls, and you have no tools left. ` +
          'Write your report now, from what you found.';
      }

      // Always on: wakes that came in while this run of the standing thread
      // was working join it here, as one message, before the model is asked
      // anything (AlwaysOnService.drainInto). A no-op for any other run.
      if (this.alwaysOn && run.metadata?.triggerType === 'always_on') {
        try {
          await this.alwaysOn.drainInto(run);
        } catch (err: any) {
          this.s.logger.warn(`Could not hand queued wakes to run ${runId}: ${err?.message ?? err}`);
        }
      }

      // Build messages for the LLM, reusing the organization loaded above.
      // In code mode the prompt names the namespaces a script can call
      // (a line per API), never the functions: those are found as needed.
      const codeNamespaces = toolMode.mode === 'code' ? namespaceSummary(await this.withApiNames(tools)) : undefined;
      let messages = await this.s.builders.buildMessages(agent, run, offeredTools, memoryContext, organization, { discover, codeNamespaces });

      // Compact long-running context (off unless the agent opts in). Folds the
      // old prefix into a summary so per-step token cost doesn't grow unbounded.
      // An always-on standing thread lives for months, so it is always
      // compacted (ALWAYS_ON_COMPACTION), with the agent's own settings over
      // the defaults when it has them.
      const compaction = run.metadata?.triggerType === 'always_on'
        ? { ...ALWAYS_ON_COMPACTION, ...(agent.modelConfig?.compaction ?? {}), enabled: true }
        : agent.modelConfig?.compaction;
      // The model already answered an earlier attempt of this step: what
      // compaction folded before that call (and paid for) is put back as it
      // was, not done again.
      const answered = journal.answer;
      if (answered?.compaction) {
        const folded = answered.compaction;
        run.workingMemory = { ...(run.workingMemory || {}), contextSummary: folded.contextSummary };
        addSpend(run, folded);
        run.totalTokens += folded.tokens;
        chargeRole(run, CONTEXT_SUMMARY_ROLE, folded, folded.tokens, 1, folded.model);
        this.noteEvent(run, {
          type: 'compaction',
          step: null,
          payload: { folded: folded.folded, foldedTotal: folded.foldedTotal, cost: folded.cost, costs: spentCosts(folded), tokens: folded.tokens },
        });
      }
      // What compaction did this step, for the model's answer to carry on the log.
      let foldedThisStep: NonNullable<typeof answered>['compaction'] | undefined;
      // A resumed step whose answer called tools reads no messages again; one
      // whose answer is final may (its strategy's calls), from the summary
      // put back above, which the compactor reuses.
      if (compaction?.enabled && !answered?.response?.message?.toolCalls?.length) {
        // A new run of the thread starts from the summary the last one left,
        // instead of summarizing the whole history window again.
        try {
          const carried = await carriedContextSummary(this.s.runRepository, run);
          if (carried) run.workingMemory = { ...(run.workingMemory || {}), contextSummary: carried };
        } catch (err: any) {
          this.s.logger.warn(`Could not read the thread summary for run ${runId}: ${err?.message ?? err}`);
        }
        const compacting = await this.untilCancelled(run, (signal) =>
          this.compactor.compact(
            messages,
            run,
            { ...compaction, providerId: compaction.providerId ?? agent.modelConfig?.providerId, isAction: actionPredicate(tools) },
            run.organizationId,
            principalOfRun(run),
            signal,
          ),
        );
        // Cancelled while it summarized: the step goes no further.
        if ('spent' in compacting || compacting.aborted) {
          await this.abandonIfTerminal(run, expectedStep);
          return 'done';
        }
        const compacted = compacting.value;
        messages = compacted.messages;
        addSpend(run, compacted);
        run.totalTokens += compacted.tokens;
        // On a line of its own in "Cost by role", so the lines add up to the run's cost.
        if (compacted.cost || compacted.tokens || Object.keys(compacted.costs ?? {}).length) {
          chargeRole(run, CONTEXT_SUMMARY_ROLE, compacted, compacted.tokens, 1, compacted.model);
        }
        // More of the conversation was folded this step (reusing the cached
        // summary is not a compaction): the run's log says so, with the
        // run-wide count and what the summarizer cost. It is written by the
        // same commit as the step it belongs to (persistWithEvents).
        if (compacted.folded > 0) {
          const foldedTotal = Number(run.workingMemory?.contextSummary?.foldedTotal ?? compacted.folded);
          this.noteEvent(run, {
            type: 'compaction',
            step: null,
            payload: {
              folded: compacted.folded,
              foldedTotal,
              cost: compacted.cost,
              costs: spentCosts(compacted),
              tokens: compacted.tokens,
            },
          });
          foldedThisStep = {
            contextSummary: run.workingMemory?.contextSummary ?? null,
            cost: compacted.cost,
            costs: spentCosts(compacted),
            tokens: compacted.tokens,
            folded: compacted.folded,
            foldedTotal,
            ...(compacted.model ? { model: compacted.model } : {}),
          };
        }
      }
      // The messages the model was (or is now) asked with.
      const messageCount = answered?.messageCount ?? messages.length;

      // Build tool definitions for the LLM (user tools + built-in tools)
      const llmTools = [
        ...(discover ? META_TOOL_DEFINITIONS : []),
        ...(toolMode.mode === 'code' ? [RUN_CODE_DEFINITION] : []),
        ...this.s.builders.buildToolDefinitions(offeredTools, agent),
      ];

      // Resolve sub-agent tools: exactly the agents its Capabilities section
      // lets it call (agent-capabilities.ts), and of those only the ones
      // this run could start.
      let subAgentDefs: Array<{ name: string; description: string; parameters: Record<string, any> }> = [];
      const subAgentMap = new Map<string, string>();
      const subAgentNames = new Map<string, string>();
      // Callable workflow agents: run on the workflow engine, not as a child run.
      const workflowSubAgents = new Set<string>();
      if (callsAgents(agent)) {
        const otherAgents = await this.s.agentRepository.find({
          where: { organizationId: run.organizationId, status: 'active' as any, isTemporary: false },
          select: { id: true, name: true, description: true, organizationId: true, visibility: true, teamId: true, createdBy: true, mode: true },
        });
        // Another member's private agents are not callable (nor named) here,
        // and an agent that is not private cannot call even its owner's.
        // Nor is a team agent the run's principal is not a member for: the
        // model is only offered what this run could start (startRun checks
        // again, so a name it was never offered still refuses).
        const callable = await this.s.executionAccess.filterExecutable(
          principal,
          otherAgents.filter(a => mayCallAgent(agent, a.id) && canReference({ visibility: agent.visibility, ownerId: agent.createdBy }, a)),
        );
        subAgentDefs = callable
          .filter(a => a.id !== agent.id)
          .map(a => ({
            name: `call_agent_${a.name.replace(/[^a-zA-Z0-9_]/g, '_')}`,
            description: `Call sub-agent "${a.name}": ${a.description || 'No description'}`,
            parameters: {
              type: 'object',
              properties: {
                input: { type: 'string', description: 'The input/message to send to this agent' },
              },
              required: ['input'],
            },
          }));
        for (const a of callable.filter(a => a.id !== agent.id)) {
          subAgentMap.set(`call_agent_${a.name.replace(/[^a-zA-Z0-9_]/g, '_')}`, a.id);
          subAgentNames.set(a.id, a.name);
          if (a.mode === 'workflow') workflowSubAgents.add(a.id);
        }
      }

      // Teammates: every role of the agent's models whose purpose is
      // `teammate` is offered to the loop's model as a tool it can hand work
      // to. An agent teammate is offered only when this run's scope could
      // start it, the same rule sub-agents follow.
      const teammateMap = new Map<string, TeamRole>();
      const teammateDefs: Array<{ name: string; description: string; parameters: Record<string, any> }> = [];
      if (team.teammates.length > 0) {
        const agentIds = team.teammates.filter((t): t is AgentRoleCall => t.kind === 'agent').map((t) => t.agentId);
        const runnable = new Set<string>();
        if (agentIds.length > 0) {
          const rows = await this.s.agentRepository.find({
            where: { id: In(agentIds), organizationId: run.organizationId },
            select: { id: true, name: true, organizationId: true, visibility: true, teamId: true, createdBy: true },
          });
          const callable = await this.s.executionAccess.filterExecutable(
            principal,
            rows.filter((a) => canReference({ visibility: agent.visibility, ownerId: agent.createdBy }, a)),
          );
          for (const a of callable) runnable.add(a.id);
        }
        for (const t of team.teammates) {
          if (t.kind === 'agent' && !runnable.has(t.agentId)) continue;
          const name = teammateToolName(t);
          teammateMap.set(name, t);
          teammateDefs.push({
            name,
            description:
              `Hand a piece of work to ${t.name}, a teammate (${t.kind === 'agent' ? 'another agent' : 'another model'}), and get its answer back.` +
              (t.instructions ? ` ${t.name}: ${t.instructions}` : ''),
            parameters: {
              type: 'object',
              properties: { input: { type: 'string', description: `What to ask ${t.name}` } },
              required: ['input'],
            },
          });
        }
      }

      // The editor tools the run's caller declared (client-tools.ts), beside the agent's own.
      // An explorer at its tool-call cap is offered none: it writes its report.
      const allToolDefs = explorerCapReached(run) ? [] : [...llmTools, ...subAgentDefs, ...teammateDefs, ...clientToolDefinitions(run)];
      // What the step records as the tools it was given: the agent's own
      // (its tools, the agents it may call, its teammates). The built-ins
      // every agent gets (wait, ask_user, request_approval, the memory
      // tools, discovery and code-mode meta-tools) are not its tools, and a
      // run view read "5 tools available" of an agent that had none.
      const ownToolCount = tools.length + subAgentDefs.length + teammateDefs.length;

      // Which role makes this step's call. Cascade: the drafter, unless the
      // checker failed its last answer, in which case the main role redoes
      // the step. Every other strategy: the main role runs the loop.
      const escalated = team.strategy === 'cascade' && run.workingMemory?.cascadeEscalated === true;
      const acting: ModelRoleCall = team.strategy === 'cascade' && !escalated ? team.drafter! : team.main;

      // Determine the LLM provider, or the routing policy that picks one
      // per step. A revision after a verifier rejection may carry a policy
      // in working memory that skips the candidates already tried; that
      // policy is the main role's.
      const providerId = acting.providerId;
      const routing: RoutingPolicy | undefined =
        acting === team.main ? (run.workingMemory?.routing ?? acting.routing) : acting.routing;
      if (!providerId && !routing) {
        throw new Error(
          acting === team.main
            ? 'Agent has no LLM provider configured (modelConfig.providerId or modelConfig.routing is missing)'
            : `The ${acting.purpose} role "${acting.name}" has no provider or routing policy`,
        );
      }
      if (run.metadata?.strategy !== team.strategy) run.metadata = { ...(run.metadata || {}), strategy: team.strategy };

      // Build the chat request
      const chatRequest: ChatRequest = {
        messages: messages as any[],
        model: routing ? undefined : acting.model,
        temperature: acting.temperature,
        maxTokens: acting.maxTokens,
        tools: allToolDefs.length > 0 ? allToolDefs : undefined,
        skipToolExecution: true, // We handle tool execution ourselves
        ...(routing ? { routing } : {}),
        // The moment the model is told it is: fixed for the step, so the
        // step's answer call (composeAnswer) says exactly the same.
        currentTime: new Date(),
      };

      // Call the LLM
      this.s.logger.debug(`Run ${runId} step ${run.currentStep}: ${acting.name} calling LLM with ${messages.length} messages, ${allToolDefs.length} tools`);

      // A composing run (final-answer.ts) says up front which calls are the
      // visitor's answer: only one that offers no tools. Every other call
      // is working, and a visitor surface shows none of it.
      const composing = composesFinalAnswer(run, agent);
      const offersTools = !!chatRequest.tools;
      // A resumed step is not asked again: its answer is the one on the log.
      if (!answered) {
        this.s.emitEvent(runId, 'llm.started', {
          step: run.currentStep,
          role: stampOf(acting),
          ...(composing ? { answer: !offersTools } : {}),
        });
      }

      // The call stops when the run is cancelled (run-cancel-signal.ts); the
      // run then records what it cost as far as it got, and nothing more.
      let llmResponse: ChatResponse;
      if (answered) {
        llmResponse = answered.response as ChatResponse;
      } else {
        const called = await this.untilCancelled(run, (signal) =>
          this.s.llmProvidersService.chatStream(
            providerId,
            // Today's date and the organization's time zone (current-time.ts),
            // as of this step.
            { ...chatRequest, currentTime: chatRequest.currentTime ?? true, signal },
            run.organizationId,
            // As the run's principal, inherited: a gateway run reaches its
            // gateway team's providers and keys, never the run row's user's.
            principalOfRun(run),
            (chunk) => emitStreamChunk((type, data) => this.s.emitEvent(runId, type, data), run.currentStep, chunk),
          ),
        );
        if ('spent' in called) {
          addSpend(run, called.spent);
          run.totalTokens += called.spent.tokens;
          if (called.spent.tokens || called.spent.cost) chargeRole(run, acting, called.spent, called.spent.tokens);
          await this.abandonIfTerminal(run, expectedStep);
          return 'done';
        }
        llmResponse = (called as { value: ChatResponse }).value;
      }

      // Track cost and tokens. The answer's spend per currency (its
      // `costs`, stored with it on the log, so a resumed step adds the
      // same) goes into the run's totals, which this step's commit writes.
      const stepCost = llmResponse.cost || 0;
      const stepCosts = spentCosts(llmResponse);
      const stepInputTokens = llmResponse.usage?.inputTokens || 0;
      const stepOutputTokens = llmResponse.usage?.outputTokens || 0;
      const stepTotalTokens = llmResponse.usage?.totalTokens || (stepInputTokens + stepOutputTokens);

      addSpend(run, stepCosts);
      run.totalTokens += stepTotalTokens;
      chargeRole(run, acting, stepCosts, stepTotalTokens);

      // The answer goes on the log before anything acts on it, so a worker
      // that picks this step up does not ask (and pay) again. A write that
      // is refused means the step may not go on: the run was cancelled, or
      // this worker lost its lease.
      if (!answered) {
        const recorded = await journal.recordAnswer({
          response: llmResponse,
          messageCount,
          role: acting.key,
          ...(foldedThisStep ? { compaction: foldedThisStep } : {}),
        });
        if (!recorded) {
          await this.abandonIfTerminal(run, expectedStep);
          return 'done';
        }
      }

      // The user may have cancelled while the model was answering. Stop
      // here, before a single tool runs, rather than at the next commit.
      if (await this.abandonIfTerminal(run, expectedStep)) return 'done';

      const responseMessage = llmResponse.message;
      const calledTools = !!responseMessage.toolCalls?.length;

      // The tool work is done. In a composing run this reply is a draft,
      // and a no-tools call writes the answer as the next step -- unless
      // that step would take the run past a ceiling, in which case this
      // reply is the answer, as it would be on any other run. Tool calls
      // and nesting are not what the answer call spends, so those two
      // ledgers do not decide it.
      const composeAnswer =
        composing &&
        offersTools &&
        !calledTools &&
        !checkRunLimits(
          {
            currentStep: run.currentStep + 1,
            totalCost: run.totalCost,
            costs: run.costs,
            totalTokens: run.totalTokens,
            createdAt: run.createdAt,
            workingMemory: run.workingMemory,
          },
          resolvedLimits,
        );

      this.s.emitEvent(runId, 'llm.response', {
        step: run.currentStep,
        content: responseMessage.content,
        toolCalls: responseMessage.toolCalls?.map(tc => ({ id: tc.id, name: tc.name })),
        usage: { inputTokens: stepInputTokens, outputTokens: stepOutputTokens },
        cost: stepCost,
        costs: stepCosts,
        // The model that answered, routed or pinned: a client shows it
        // beside the cost (the CLI's attribution line and --json).
        ...(llmResponse.model ? { model: llmResponse.model } : {}),
        // Which card answered, on the live event and not only on the
        // persisted step. A client watching a run could show the cost as
        // it accrued but not the model it was accruing on, which is the
        // half that makes multi-model routing legible.
        ...(llmResponse.routing ? { routing: llmResponse.routing } : {}),
        // Which of the agent's roles made the call.
        role: stampOf(acting),
        // In a composing run, whether this reply is the visitor's answer.
        ...(composing ? { answer: !offersTools || (!calledTools && !composeAnswer) } : {}),
        // Read back from the run's log by a resumed step, not asked again.
        ...(answered ? { resumed: true } : {}),
      });

      // Check if the LLM returned tool calls
      if (responseMessage.toolCalls && responseMessage.toolCalls.length > 0) {
        // Persist assistant message with tool calls (once: a resumed step
        // finds the one its earlier attempt saved)
        if (run.conversationId && !(answered && (await this.toolCallMessageSaved(run, responseMessage.toolCalls)))) {
          const assistantMsg = Message.createToolCallMessage(run.conversationId, responseMessage.toolCalls);
          assistantMsg.content = responseMessage.content || '';
          assistantMsg.runId = run.id;
          // The turn as the vendor returned it, sent back with these calls
          // on the next step (anthropic-messages.ts): a model that thinks
          // needs the thinking that made them.
          if (responseMessage.providerContent) assistantMsg.metadata = { providerContent: responseMessage.providerContent };
          await this.s.messageRepository.save(assistantMsg);
        }

        // Calls an approval policy's amount rule held for a person.
        const gated: GatedToolCall[] = [];
        // Editor tool calls the run's caller makes (client-tools.ts).
        const clientCalls: PendingClientToolCall[] = [];
        // Scripts' change sets waiting for a person (code mode).
        const changeSets: PendingChangeSet[] = [];
        // A hosted workspace that was starting when a call needed it.
        let wakeRetryMs: number | null = null;
        // The calls that found it starting, made again on the next step.
        const waking: WakingToolCall[] = [];
        // A call whose machine failed to start or wake: the run fails.
        let machineFailure: MachineFailure | null = null;
        // Writes whose outcome a cut-off attempt lost, waiting for a person (unknown-writes.ts).
        const unknown: UnknownOutcomeCall[] = [];
        // The call under way: on the log as started, and as finished once the
        // next one begins or the loop ends (closeCall), with what it did.
        let open: OpenCall | null = null;
        const callLocals = () => ({ gated, changeSets, waking, unknown, wakeRetryMs, machineFailure, clientCalls });
        // Execute each tool call
        for (const toolCall of responseMessage.toolCalls) {
          if (open && !(await this.closeCall(journal, run, open, callLocals()))) {
            await this.abandonIfTerminal(run, expectedStep);
            return 'done';
          }
          open = null;
          const callIndex = responseMessage.toolCalls.indexOf(toolCall);
          // Made by an earlier attempt of this step: its outcome, from the
          // log, stands in for it, and it is not made again.
          const made = journal.outcomeOf(callIndex);
          if (made) {
            const local = this.replayCall(run, toolCall, made);
            gated.push(...(local.gated ?? []));
            changeSets.push(...(local.changeSets ?? []));
            waking.push(...(local.waking ?? []));
            unknown.push(...(local.unknown ?? []));
            if ('wakeRetryMs' in local) wakeRetryMs = local.wakeRetryMs;
            if ('machineFailure' in local) machineFailure = local.machineFailure;
            clientCalls.push(...(local.clientCalls ?? []));
            continue;
          }
          // An explorer at its own tool-call cap (read-only-run.ts
          // explorerToolCap): the call is not made, and the model is told
          // to report. Its next step offers no tools, so it answers with
          // what it found instead of the run failing at a limit.
          if (explorerCapReached(run)) {
            const refused = `Not run: you have used all ${explorerToolCap(run)} of your tool calls. Write your report now from what you found.`;
            toolCall.error = refused;
            toolCall.executionTime = 0;
            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: toolCall.name,
              success: false,
              executionTime: 0,
              capped: true,
              ...(await resultDetails({ error: refused }, this.toolEventHide(run))),
            });
            if (run.conversationId) {
              const toolMsg = Message.createToolResultMessage(run.conversationId, toolCall.id, refused, refused);
              toolMsg.runId = run.id;
              await this.s.messageRepository.save(toolMsg);
            }
            run.steps.push({
              type: 'tool_call',
              input: { tool: toolCall.name, parameters: toolCall.parameters },
              output: { status: 'tool_call_cap', cap: explorerToolCap(run) },
              duration: 0,
              timestamp: new Date().toISOString(),
              error: refused,
            });
            continue;
          }
          // The tool-call budget, spent per call rather than per step.
          // `maxToolCalls` was resolved on every step and compared against
          // `run.toolCallCount` -- a column no code ever incremented, so the
          // comparison was always against zero and TOOL_CALL_LIMIT_EXCEEDED
          // was unreachable. One step may carry any number of tool calls, so
          // the once-per-step check at the top of processStep is no ceiling
          // on its own even now that the ledger is real.
          if ((run.toolCallCount ?? 0) >= resolvedLimits.maxToolCalls) {
            const trip = describeLimitTrip('TOOL_CALL_LIMIT_EXCEEDED');
            run.status = AgentRunStatus.FAILED;
            run.error = `${trip.code}: ${trip.message}`;
            run.metadata = { ...(run.metadata || {}), limitTrip: trip, actionsTaken: await this.actionsTakenBy(run) };
            run.executionTime += Date.now() - stepStart;
            if (!(await this.commitStep(run, expectedStep))) return 'done';
            this.s.emitEvent(runId, 'run.failed', {
              error: run.error,
              reasonCode: trip.code,
              reason: trip.message,
            });
            return 'done';
          }
          // Started by an earlier attempt of this step whose outcome is lost
          // (on the log as started, not finished): the worker died in it.
          const cutOff = journal.wasStarted(callIndex);
          // On the log, with its key and arguments, before it is made: a
          // worker that picks this step up knows the call was started,
          // whatever came of it.
          open = { callIndex, tool: toolCall.name, toolCall, mark: this.markCall(run, callLocals()) };
          if (!(await journal.recordStarted(callIndex, toolCall.name, toolCall.parameters || {}))) {
            await this.abandonIfTerminal(run, expectedStep);
            return 'done';
          }
          run.toolCallCount = (run.toolCallCount ?? 0) + 1;

          const toolExecStart = Date.now();

          // Check for built-in tools first
          const askedTeammate = teammateMap.get(toolCall.name);
          this.s.emitEvent(runId, 'tool.started', { step: run.currentStep, toolCallId: toolCall.id, tool: toolCall.name, ...(askedTeammate ? { displayName: `Ask ${askedTeammate.name}` } : {}), ...(await startedDetails(toolCall.parameters, this.toolEventHide(run))) });

          // An editor tool (client-tools.ts): the run's caller makes it, once
          // this step has committed and the run waits for it.
          if (isClientToolCall(run, toolCall.name)) {
            clientCalls.push({ toolCallId: toolCall.id, toolName: toolCall.name, parameters: toolCall.parameters || {}, requestedAt: new Date().toISOString() });
            toolCall.executionTime = 0;
            continue;
          }

          // Memory tools go through the agent's memory settings (whose
          // memory, which account, the never-save rules); offered, and so
          // answered, only when its memory is on.
          const memoryTool =
            !!agent.memoryConfig?.enabled &&
            (toolCall.name === 'store_memory' || toolCall.name === 'recall_memory' || toolCall.name === 'forget_memory');
          const builtInResult: { result?: any; error?: string; status?: 'sleeping' | 'waiting_input' } | null = memoryTool
            ? toolCall.name === 'store_memory'
              ? await memory.store(agent, run, team, toolCall.parameters || {})
              : toolCall.name === 'forget_memory'
                ? await memory.forget(agent, run, toolCall.parameters || {})
                : await memory.recall(agent, run, toolCall.parameters || {})
            : await this.s.builtInTools.executeBuiltInTool(
                toolCall.name,
                // request_approval records its call id on the approval, so the
                // decision can be written back as this call's result.
                toolCall.name === 'request_approval'
                  ? { ...(toolCall.parameters || {}), _toolCallId: toolCall.id }
                  : toolCall.parameters || {},
                run,
                agent,
              );
          if (builtInResult) {
            // Built-in tool was handled
            toolCall.result = builtInResult.result;
            toolCall.error = builtInResult.error;
            toolCall.executionTime = Date.now() - toolExecStart;

            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: toolCall.name,
              success: !builtInResult.error,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ result: builtInResult.result, error: builtInResult.error }, this.toolEventHide(run))),
            });

            // Persist tool result message
            if (run.conversationId) {
              const toolResultContent = builtInResult.error || (typeof builtInResult.result === 'string' ? builtInResult.result : JSON.stringify(builtInResult.result));
              const toolMsg = Message.createToolResultMessage(run.conversationId, toolCall.id, toolResultContent, builtInResult.error);
              toolMsg.runId = run.id;
              await this.s.messageRepository.save(toolMsg);
            }

            // Record tool call step
            run.steps.push({
              type: 'tool_call',
              input: { tool: toolCall.name, parameters: toolCall.parameters },
              output: builtInResult.result,
              duration: Date.now() - toolExecStart,
              timestamp: new Date().toISOString(),
              error: builtInResult.error,
            });

            // Handle special statuses from built-in tools
            if (builtInResult.status === 'sleeping') {
              // wait tool: save and return waiting, the job is re-enqueued with delay
              const stepDuration = Date.now() - stepStart;
              run.steps.push({
                type: 'llm_call',
                role: stampOf(acting),
                input: { messageCount, toolCount: ownToolCount },
                output: { status: 'sleeping', reason: toolCall.parameters?.reason, ...answeredBy(llmResponse, acting) },
                cost: stepCost,
                costs: stepCosts,
                tokens: { input: stepInputTokens, output: stepOutputTokens },
                duration: stepDuration,
                timestamp: new Date().toISOString(),
              });
              run.currentStep++;
              run.executionTime += stepDuration;
              if (!(await this.commitStep(run, expectedStep))) return 'done';
              this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'sleeping' });
              return 'waiting';
            }

            if (builtInResult.status === 'waiting_input') {
              const stepDuration = Date.now() - stepStart;
              run.steps.push({
                type: 'llm_call',
                role: stampOf(acting),
                input: { messageCount, toolCount: ownToolCount },
                output: { status: 'waiting_input', question: toolCall.parameters?.question, ...answeredBy(llmResponse, acting) },
                cost: stepCost,
                costs: stepCosts,
                tokens: { input: stepInputTokens, output: stepOutputTokens },
                duration: stepDuration,
                timestamp: new Date().toISOString(),
              });
              run.currentStep++;
              run.executionTime += stepDuration;
              if (!(await this.commitStep(run, expectedStep))) return 'done';
              // request_approval answers waiting_input too, but the run waits
              // on a person's approval: say which, so a visitor's page shows it.
              const waitingOn = run.status === AgentRunStatus.WAITING_APPROVAL ? 'waiting_approval' : 'waiting_input';
              this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: waitingOn });
              return 'waiting';
            }

            continue;
          }

          // A teammate: another role of this agent's models, handed a
          // piece of work through its ask_<key> tool.
          const teammate = teammateMap.get(toolCall.name);
          if (teammate) {
            const asked = await runner.askTeammate(run, teammate, String(toolCall.parameters?.input ?? ''), resolvedLimits);
            toolCall.result = asked.result;
            toolCall.error = asked.error;
            toolCall.executionTime = Date.now() - toolExecStart;
            if (run.conversationId) {
              const content = asked.error || asked.result || '';
              const msg = Message.createToolResultMessage(run.conversationId, toolCall.id, content, asked.error);
              msg.runId = run.id;
              await this.s.messageRepository.save(msg);
            }
            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: toolCall.name,
              displayName: `Ask ${teammate.name}`,
              success: !asked.error,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ result: asked.result, error: asked.error }, this.toolEventHide(run))),
            });
            continue;
          }

          // Check for sub-agent calls
          const subAgentId = subAgentMap.get(toolCall.name);
          if (subAgentId) {
            // tool.started was already emitted above (before built-in check)
            let childRunId: string | undefined;
            let child: AgentRun | null = null;
            try {
              if (workflowSubAgents.has(subAgentId)) {
                // A workflow agent has no ReAct loop: its pipeline runs once,
                // in this run's scope, and answers this call.
                const execution = await this.s.runWorkflowSubAgent(
                  subAgentId,
                  run.organizationId,
                  run.userId,
                  String(toolCall.parameters?.input ?? ''),
                  { principal: principalOfRun(run), parentRunId: run.id },
                );
                child = execution as any;
                const failed = execution.status !== 'completed';
                toolCall.result = failed ? undefined : (execution.output ?? 'Sub-agent completed without output');
                toolCall.error = failed ? `Sub-agent execution ${execution.status}: ${execution.error ?? 'no answer'}` : undefined;
                toolCall.executionTime = Date.now() - toolExecStart;
                addSpend(run, costsOf(execution as any));
              } else {
                // The child may spend what is left of this run's cap, in the
                // currencies this run has a limit for (childBudget), and at
                // most 50 cents of the organization's currency as before.
                const allowed = childBudget(run, resolvedLimits);
                const subRun = await this.s.startRun(
                  subAgentId,
                  run.organizationId,
                  run.userId,
                  toolCall.parameters?.input || '',
                  {
                    parentRunId: run.id,
                    maxSteps: 20,
                    maxCostCents: Math.min(50, allowed.maxCostCents),
                    maxCostCentsByCurrency: allowed.maxCostCentsByCurrency,
                    costCurrencies: allowed.costCurrencies,
                    // The child runs in this run's scope, unchanged.
                    principal: principalOfRun(run),
                  },
                );
                // Wait for the sub-run to complete (poll with timeout)
                childRunId = subRun.id;
                const subResult = await this.s.misc.waitForRun(subRun.id, 120000);
                child = subResult;
                toolCall.result = subResult?.output || 'Sub-agent completed without output';
                toolCall.error = subResult?.error;
                toolCall.executionTime = Date.now() - toolExecStart;
                // What the child spent is this run's spend too, per currency,
                // added once by this step's commit (and by its log on resume).
                addSpend(run, costsOf(subResult));
              }
            } catch (err) {
              toolCall.error = `Sub-agent call failed: ${err.message}`;
              toolCall.executionTime = Date.now() - toolExecStart;
            }

            // Persist sub-agent tool result
            if (run.conversationId) {
              const subContent = toolCall.error || (typeof toolCall.result === 'string' ? toolCall.result : JSON.stringify(toolCall.result));
              const subMsg = Message.createToolResultMessage(run.conversationId, toolCall.id, subContent, toolCall.error);
              subMsg.runId = run.id;
              await this.s.messageRepository.save(subMsg);
            }

            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: toolCall.name,
              success: !toolCall.error,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ result: toolCall.result, error: toolCall.error }, this.toolEventHide(run))),
            });

            // Names the specialist and its run, with what it spent, so the
            // run view can link the child run and give it a cost line.
            run.steps.push(subAgentStep({
              agentId: subAgentId,
              agentName: subAgentNames.get(subAgentId),
              childRunId,
              input: toolCall.parameters?.input,
              output: toolCall.result,
              error: toolCall.error,
              child,
              startedAt: toolExecStart,
            }));

            continue;
          }

          // Code mode: run_code runs a script over this run's own tools
          // (code-mode/). Its result goes back as this call's result, unless
          // it staged changes: then a person decides the whole set first, and
          // the result comes with the outcome (runApprovedCalls).
          if (toolMode.mode === 'code' && toolCall.name === RUN_CODE) {
            const ran = await this.runCode(run, agent, toolCall, tools, resolvedLimits, organization ?? null);
            toolCall.result = ran.forModel;
            toolCall.error = ran.error;
            toolCall.executionTime = Date.now() - toolExecStart;
            run.steps.push({
              type: 'tool_call',
              input: { tool: RUN_CODE, parameters: { code: typeof toolCall.parameters?.code === 'string' ? toolCall.parameters.code : '' } },
              output: ran.stepOutput,
              duration: toolCall.executionTime,
              timestamp: new Date().toISOString(),
              error: ran.error,
            });
            if (ran.pending) {
              changeSets.push(ran.pending);
              continue;
            }
            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: RUN_CODE,
              success: !ran.error,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ result: ran.forModel, error: ran.error }, this.toolEventHide(run))),
            });
            if (run.conversationId) {
              const msg = Message.createToolResultMessage(run.conversationId, toolCall.id, JSON.stringify(ran.forModel), ran.error);
              msg.runId = run.id;
              await this.s.messageRepository.save(msg);
            }
            continue;
          }

          // Discover mode (agent-tool-mode.ts): search_tools and get_tool are
          // answered here, over this run's own tools (the set it could call
          // directly, after filterExecutable). call_tool names a tool of the
          // same set and runs exactly like a direct call below.
          let callName = toolCall.name;
          let callParams: Record<string, any> = toolCall.parameters || {};
          if (toolMode.mode !== 'direct' && (toolCall.name === SEARCH_TOOLS || toolCall.name === GET_TOOL)) {
            const answer = await this.answerDiscovery(toolCall.name, callParams, tools, run.organizationId);
            toolCall.result = answer.result;
            toolCall.error = answer.error;
            toolCall.executionTime = Date.now() - toolExecStart;
            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: toolCall.name,
              success: !answer.error,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ result: answer.result, error: answer.error }, this.toolEventHide(run))),
            });
            if (run.conversationId) {
              const content = answer.error ? `Error: ${answer.error}` : JSON.stringify(answer.result);
              const msg = Message.createToolResultMessage(run.conversationId, toolCall.id, content, answer.error);
              msg.runId = run.id;
              await this.s.messageRepository.save(msg);
            }
            run.steps.push({
              type: 'tool_call',
              input: { tool: toolCall.name, parameters: callParams },
              output: answer.result,
              duration: toolCall.executionTime,
              timestamp: new Date().toISOString(),
              error: answer.error,
            });
            continue;
          }
          if (toolMode.mode !== 'direct' && toolCall.name === CALL_TOOL) {
            callName = typeof callParams.name === 'string' ? callParams.name : '';
            const inner = callParams.arguments;
            callParams = inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : {};
          }

          // Regular tool execution via ToolExecutorService
          const matchingTool = tools.find(
            t => t.name.replace(/[^a-zA-Z0-9_-]/g, '_') === callName || t.name === callName,
          );

          if (!matchingTool) {
            // The closest real names in the error, so the model calls the right one next (closest-tool-names.ts).
            toolCall.error = toolNotFoundMessage(callName, tools.map((t) => t.name.replace(/[^a-zA-Z0-9_-]/g, '_')));
            toolCall.executionTime = Date.now() - toolExecStart;

            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: callName,
              success: false,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ error: toolCall.error }, this.toolEventHide(run))),
            });

            if (run.conversationId) {
              const errMsg = Message.createToolResultMessage(run.conversationId, toolCall.id, `Error: ${toolCall.error}`, toolCall.error);
              errMsg.runId = run.id;
              await this.s.messageRepository.save(errMsg);
            }

            run.steps.push({
              type: 'tool_call',
              input: { tool: callName, parameters: callParams },
              error: toolCall.error,
              duration: Date.now() - toolExecStart,
              timestamp: new Date().toISOString(),
            });

            continue;
          }

          try {
            const execOptions: ToolExecutionOptions = {
              // No user is no user: 'system' is not a users.id, and the
              // executor's membership lookup sent it to a uuid column,
              // which Postgres refuses -- every tool call of a userless
              // run (heartbeat, A2A) failed on that error.
              userId: run.userId ?? undefined,
              // The run's principal, inherited: the model cannot reach a
              // team or private tool its run's starter could not run.
              principal: principalOfRun(run),
              organizationId: run.organizationId,
              // Retries are an agent-level budget decision, not a
              // per-tool default: a run with a tight wall clock cannot
              // afford a tool quietly retrying three times with
              // exponential backoff. The tool's own `retries` still wins
              // when it sets one, so a genuinely flaky integration can
              // still override.
              retries: resolvedLimits.toolErrorRetries,
              // The machine this agent's runner-backed tools must run on.
              runnerLabels: agent.agentConfig?.runnerLabels,
              // The one runner they run on, when the agent is pinned to one.
              pinnedRunnerId: agentRunnerId(agent) ?? undefined,
              // Or the hosted environment they run on (agentConfig.environmentId).
              environmentId: agentEnvironmentId(agent) ?? undefined,
              // The run and agent a runner workspace made for this call
              // belongs to (RunWorkspaceService).
              runId: run.id,
              agentId: agent.id,
              // A team's approval rules hold only that team's agents' calls.
              agentTeamId: agent.teamId ?? null,
              // This run pauses and asks a person itself (holdForApproval).
              holdForApproval: 'caller',
              // The same on every attempt of this step (run-resume.ts).
              idempotencyKey: journal.key(callIndex),
              // An explorer's shell runs read commands only (read-only-shell.ts).
              ...(isReadOnlyRun(run) ? { readOnly: true } : {}),
            };

            // The one executor call site of a direct (or call_tool) call.
            const makeCall = () => this.s.toolExecutorService.executeTool(matchingTool.id, callParams, execOptions);

            // Started by an earlier attempt of this step that was cut off, its
            // outcome lost: a write or delete to a tool that takes no key is
            // not made again silently. It is tried again with care, the model
            // is told, and a person decides (unknown-writes.ts). Reads, and
            // tools that take a key, go out again below as before.
            if (cutOff && (await this.cutOffWriteNeedsCare(matchingTool))) {
              const settled = await this.settleUnknownWrite(run, agent, journal, callIndex, { toolCallId: toolCall.id, tool: matchingTool, parameters: callParams }, makeCall);
              if (!settled) {
                await this.abandonIfTerminal(run, expectedStep);
                return 'done';
              }
              if (settled !== 'carried_on') unknown.push(settled);
              toolCall.executionTime = Date.now() - toolExecStart;
              continue;
            }
            const toolResult: ToolExecutionResult = await makeCall();

            // Held by an approval policy's amount rule: the call did not
            // run. Ask a person, and run it once they approve.
            if (toolResult.approvalRequired) {
              const held = await this.holdForApproval(run, agent, matchingTool, { id: toolCall.id, parameters: callParams }, toolResult.approvalRequired);
              gated.push(held);
              toolCall.executionTime = Date.now() - toolExecStart;
              this.s.emitEvent(runId, 'tool.result', {
                step: run.currentStep,
                toolCallId: toolCall.id,
                tool: matchingTool.name,
                success: false,
                awaitingApproval: true,
                executionTime: toolCall.executionTime,
                ...(await resultDetails({ waiting: true }, this.toolEventHide(run))),
              });
              run.steps.push({
                type: 'tool_call',
                input: { tool: matchingTool.name, toolId: matchingTool.id, parameters: callParams },
                output: { status: 'waiting_approval', rule: held.rule, approvalId: held.approvalId },
                duration: toolCall.executionTime,
                timestamp: new Date().toISOString(),
              });
              continue;
            }

            toolCall.result = toolResult.data;
            // A waking machine, or another job in the person's workspace:
            // the run sleeps and the processor makes this very call again
            // (retryWakingCalls). The model gets no result for it until then,
            // so it cannot answer "the machine is starting" and stop.
            if (isWaking(toolResult)) {
              wakeRetryMs = Math.max(wakeRetryMs ?? 0, Number(toolResult.metadata?.retryAfterMs) || 0);
              const busy = isBusy(toolResult);
              waking.push({ toolCallId: toolCall.id, toolId: matchingTool.id, toolName: matchingTool.name, parameters: callParams, wakingSince: Date.now(), ...(busy ? { busy } : {}) });
              toolCall.executionTime = toolResult.executionTime;
              this.s.emitEvent(runId, 'tool.result', {
                step: run.currentStep,
                toolCallId: toolCall.id,
                tool: matchingTool.name,
                success: false,
                waking: !busy,
                ...(busy ? { busy: true } : {}),
                executionTime: toolResult.executionTime,
                ...(await resultDetails({ waiting: true }, this.toolEventHide(run))),
              });
              run.steps.push({
                type: 'tool_call',
                input: { tool: matchingTool.name, toolId: matchingTool.id, parameters: callParams },
                output: busy ? { status: 'waiting_for_workspace', reason: WORKSPACE_BUSY_REASON } : { status: 'waiting_for_machine' },
                duration: toolResult.executionTime,
                timestamp: new Date().toISOString(),
              });
              continue;
            }
            // The machine failed to start or wake: the run fails after this step.
            const failedMachine = machineFailureOf(toolResult);
            if (failedMachine) machineFailure ??= failedMachine;
            toolCall.error = toolResult.success ? undefined : toolResult.error;
            toolCall.executionTime = toolResult.executionTime;
            toolCall.cached = toolResult.cached;

            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: matchingTool.name,
              success: toolResult.success,
              executionTime: toolResult.executionTime,
              ...(await resultDetails({ result: toolResult.data, error: toolCall.error }, this.toolEventHide(run))),
            });

            if (run.conversationId) {
              // How much of a failure re-enters context is policy, not a
              // constant: some tools' errors echo the request payload
              // back, which is not always something the model should see.
              // For an agent told not to repeat itself, what it already reported is marked on the result (toolResultForModel).
              const toolContent = toolResult.success
                ? this.toolResultForModel(run, typeof toolResult.data === 'string' ? toolResult.data : JSON.stringify(toolResult.data))
                : formatToolError(toolResult.error, resolvedLimits.toolErrorFeedback);
              const toolMsg = Message.createToolResultMessage(run.conversationId, toolCall.id, toolContent, toolResult.success ? undefined : toolResult.error);
              toolMsg.runId = run.id;
              await this.s.messageRepository.save(toolMsg);
            }

            // A tool that called a model (an LLM tool) spent: the run's total too.
            addSpend(run, { cost: Number(toolResult.metadata?.cost) || 0, costs: toolResult.metadata?.costs ?? null });
            run.steps.push({
              type: 'tool_call',
              input: { tool: matchingTool.name, toolId: matchingTool.id, parameters: callParams },
              output: failedMachine ? { machineError: failedMachine } : toolResult.data,
              ...stepMachine(toolResult),
              cost: toolResult.metadata?.cost || 0,
              costs: spentCosts({ cost: toolResult.metadata?.cost, costs: toolResult.metadata?.costs }),
              duration: toolResult.executionTime,
              timestamp: new Date().toISOString(),
              error: toolResult.success ? undefined : toolResult.error,
            });
          } catch (err) {
            toolCall.error = err.message;
            toolCall.executionTime = Date.now() - toolExecStart;

            this.s.emitEvent(runId, 'tool.result', {
              step: run.currentStep,
              toolCallId: toolCall.id,
              tool: matchingTool.name,
              success: false,
              executionTime: toolCall.executionTime,
              ...(await resultDetails({ error: toolCall.error }, this.toolEventHide(run))),
            });

            if (run.conversationId) {
              const errMsg = Message.createToolResultMessage(run.conversationId, toolCall.id, `Error executing tool: ${err.message}`, err.message);
              errMsg.runId = run.id;
              await this.s.messageRepository.save(errMsg);
            }

            run.steps.push({
              type: 'tool_call',
              input: { tool: matchingTool.name, toolId: matchingTool.id, parameters: callParams },
              error: err.message,
              duration: Date.now() - toolExecStart,
              timestamp: new Date().toISOString(),
            });
          }
        }
        if (open && !(await this.closeCall(journal, run, open, callLocals()))) {
          await this.abandonIfTerminal(run, expectedStep);
          return 'done';
        }

        // Editor tool calls (client tools, client-tools.ts): the caller runs
        // them and posts their outcomes (ClientToolsService), and the run
        // waits for them. Beside a call that holds the run for something
        // else they are not made, and the model is told so.
        if (clientCalls.length > 0) {
          if (machineFailure || wakeRetryMs !== null || gated.length > 0 || changeSets.length > 0 || unknown.length > 0) {
            for (const call of clientCalls) {
              const error = 'Not run: the run had to wait on another call first. Call it again if it is still needed.';
              if (run.conversationId) {
                const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, error, error);
                msg.runId = run.id;
                await this.s.messageRepository.save(msg);
              }
              run.steps.push(clientToolStep(call, { error }));
            }
          } else {
            const stepDuration = Date.now() - stepStart;
            run.steps.push({
              type: 'llm_call',
              role: stampOf(acting),
              input: { messageCount, toolCount: ownToolCount },
              output: {
                status: 'waiting_client_tool',
                clientToolCalls: clientCalls.map((c) => ({ tool: c.toolName, toolCallId: c.toolCallId })),
                ...answeredBy(llmResponse, acting),
              },
              cost: stepCost,
              costs: stepCosts,
              tokens: { input: stepInputTokens, output: stepOutputTokens },
              duration: stepDuration,
              timestamp: new Date().toISOString(),
            });
            run.workingMemory = { ...(run.workingMemory || {}), pendingClientToolCalls: clientCalls };
            run.status = AgentRunStatus.WAITING_CLIENT_TOOL;
            run.currentStep++;
            run.executionTime += stepDuration;
            if (!(await this.commitStep(run, expectedStep))) return 'done';
            // After the commit: an outcome posted for a call is taken only
            // from a run that already waits on it.
            for (const call of clientCalls) {
              this.s.emitEvent(runId, 'client_tool.requested', {
                step: run.currentStep,
                toolCallId: call.toolCallId,
                tool: call.toolName,
                arguments: call.parameters,
              });
            }
            this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'waiting_client_tool' });
            return 'waiting';
          }
        }

        // A call's hosted machine failed to start or wake: nothing more can
        // run there, so the run ends failed instead of letting the model
        // answer as if its calls had run.
        if (machineFailure) {
          run.steps.push({
            type: 'llm_call',
            role: stampOf(acting),
            input: { messageCount, toolCount: ownToolCount },
            output: { toolCalls: responseMessage.toolCalls.map((tc) => ({ name: tc.name, ...teammateLabel(teammateMap, tc.name), hasResult: !!tc.result })), ...answeredBy(llmResponse, acting) },
            cost: stepCost,
            costs: stepCosts,
            tokens: { input: stepInputTokens, output: stepOutputTokens },
            duration: Date.now() - stepStart,
            timestamp: new Date().toISOString(),
          });
          return this.failForMachine(run, machineFailure, expectedStep, stepStart);
        }

        // A call an approval policy's amount rule held, a script's change
        // set, or a write whose outcome was lost: the run waits for a person.
        // The other calls of this reply have run; the held ones run, the
        // change sets are run or dropped, and the model is told the decision
        // on a lost write, on the step after they are decided (runApprovedCalls).
        if (gated.length > 0 || changeSets.length > 0 || unknown.length > 0) {
          const stepDuration = Date.now() - stepStart;
          run.steps.push({
            type: 'llm_call',
            role: stampOf(acting),
            input: { messageCount, toolCount: ownToolCount },
            output: {
              status: 'waiting_approval',
              ...(gated.length ? { heldToolCalls: gated.map((g) => ({ tool: g.toolName, rule: g.rule })) } : {}),
              ...(changeSets.length ? { heldChangeSets: changeSets.map((c) => ({ codeExecutionId: c.codeExecutionId, approvalId: c.approvalId })) } : {}),
              ...(unknown.length ? { unknownOutcomes: unknown.map((u) => ({ tool: u.toolName, approvalId: u.approvalId, attempts: u.attempts.length })) } : {}),
              ...answeredBy(llmResponse, acting),
            },
            cost: stepCost,
            costs: stepCosts,
            tokens: { input: stepInputTokens, output: stepOutputTokens },
            duration: stepDuration,
            timestamp: new Date().toISOString(),
          });
          run.workingMemory = {
            ...(run.workingMemory || {}),
            ...(gated.length ? { gatedToolCalls: gated } : {}),
            ...(waking.length ? { wakingToolCalls: waking } : {}),
            ...(changeSets.length ? { pendingChangeSets: changeSets } : {}),
            ...(unknown.length ? { unknownOutcomeCalls: unknown } : {}),
          };
          run.status = AgentRunStatus.WAITING_APPROVAL;
          run.currentStep++;
          run.executionTime += stepDuration;
          if (!(await this.commitStep(run, expectedStep))) return 'done';
          this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'waiting_approval' });
          return 'waiting';
        }

        // A hosted workspace was still starting: the run sleeps until the
        // machine should be up -- the wait tool's own sleep -- and its next
        // step makes the waking calls again before the model is asked
        // anything (retryWakingCalls). A machine that does not come up
        // within the wake budget fails that call for good
        // (HostedRunnersService.resolveTarget), and the run with it.
        if (wakeRetryMs !== null) {
          await this.s.builtInTools.executeBuiltInTool('wait', { seconds: Math.max(1, Math.ceil(wakeRetryMs / 1000)) }, run, agent);
          run.workingMemory = { ...(run.workingMemory || {}), wakingToolCalls: waking };
          const stepDuration = Date.now() - stepStart;
          const wait = workspaceWaitOutput(waking.every((c) => c.busy));
          run.steps.push({
            type: 'llm_call',
            role: stampOf(acting),
            input: { messageCount, toolCount: ownToolCount },
            output: { status: 'sleeping', ...wait, ...answeredBy(llmResponse, acting) },
            cost: stepCost,
            costs: stepCosts,
            tokens: { input: stepInputTokens, output: stepOutputTokens },
            duration: stepDuration,
            timestamp: new Date().toISOString(),
          });
          run.currentStep++;
          run.executionTime += stepDuration;
          // The sleep counts in the run's duration when it is picked up (machine-wait.ts).
          startMachineWait(run);
          if (!(await this.commitStep(run, expectedStep))) return 'done';
          this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'sleeping', reason: wait.waitingFor === 'workspace' ? 'workspace_busy' : 'machine' });
          return 'waiting';
        }

        // Record the LLM call step
        const stepDuration = Date.now() - stepStart;
        run.steps.push({
          type: 'llm_call',
          role: stampOf(acting),
          input: { messageCount, toolCount: ownToolCount },
          output: { toolCalls: responseMessage.toolCalls.map((tc) => ({ name: tc.name, ...teammateLabel(teammateMap, tc.name), hasResult: !!tc.result })), ...answeredBy(llmResponse, acting) },
          cost: stepCost,
          costs: stepCosts,
          tokens: { input: stepInputTokens, output: stepOutputTokens },
          duration: stepDuration,
          timestamp: new Date().toISOString(),
        });

        run.currentStep++;
        run.executionTime += stepDuration;
        // A cascade step the main role redid is done: the next step goes
        // back to the drafter.
        if (escalated) run.workingMemory = { ...(run.workingMemory || {}), cascadeEscalated: false };
        // The model made progress: a later empty reply starts a fresh count (no-answer.ts).
        if (run.workingMemory?.noAnswerRetries) run.workingMemory = { ...run.workingMemory, noAnswerRetries: 0 };

        // Advisory mid-run verification (every_n_steps / on_tool_result). May
        // append a course-correction message + verify step before we commit.
        await this.maybeMidLoopVerify(run, agent, responseMessage, runId);
        if (!(await this.commitStep(run, expectedStep))) return 'done';

        this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, total: run.maxSteps });
        return 'continue';

      } else {
        // No tool calls — the agent has a final response
        // Unless it holds no answer: empty, or cut off at its output limit.
        // That is never the run's answer, nor checked as one: the model is
        // asked again within limits, and the run fails with the reason when
        // it still has none (no-answer.ts).
        const noAnswer = noAnswerOf(responseMessage);
        if (noAnswer) {
          return this.retryOrFailNoAnswer(run, agent, runId, expectedStep, stepStart, noAnswer, {
            acting,
            llmResponse,
            messageCount,
            toolCount: ownToolCount,
            resolvedLimits,
          });
        }
        let finalContent = responseMessage.content || '';
        // The failures of a check that did not pass, for the note on the answer (unverified-answer.ts).
        let failedCheck: Array<{ rule?: unknown; evidence?: unknown }> | null = null;
        // The final-answer check's verdict, for the agent's "Checks passed"; unset when nothing was checked.
        let answerCheck: 'pass' | 'fail' | undefined;
        // What the recorded final step says about the call that wrote it.
        let finalCall: FinalCall = {
          cost: stepCost,
          costs: stepCosts,
          inputTokens: stepInputTokens,
          outputTokens: stepOutputTokens,
          routing: llmResponse.routing,
          messageCount,
          toolCount: ownToolCount,
          startedAt: stepStart,
        };
        finalCall.model = llmResponse.model;

        // The strategy's say on this answer (docs/autonomous-models.md).
        // Single has none: the loop's answer is the answer.
        if (team.strategy === 'cascade' && !escalated) {
          // The drafter answered. The checker reviews it, refute-only; only
          // a failed check sends the step to the main role, which redoes it
          // as the next step. An unreadable verdict is a fail, so "we could
          // not tell" escalates rather than passing an unchecked draft.
          const check = await runner.check(
            run,
            team.checker!,
            finalContent,
            agent.agentConfig?.verify?.spec,
            await this.prepareCheck(run, agent, [checkerOf(team.checker!)], finalContent, agent.agentConfig?.verify?.spec),
          );
          if (await this.abandonIfTerminal(run, expectedStep)) return 'done';
          const checkDuration = Date.now() - stepStart;
          if (!check.passed) {
            run.steps.push({
              type: 'llm_call',
              role: stampOf(acting),
              input: { messageCount, toolCount: ownToolCount },
              output: { status: 'escalated', content: finalContent.substring(0, 200), ...answeredBy(llmResponse, acting) },
              cost: stepCost,
              costs: stepCosts,
              tokens: { input: stepInputTokens, output: stepOutputTokens },
              duration: checkDuration,
              timestamp: new Date().toISOString(),
            });
            run.steps.push({
              type: 'verify',
              role: stampOf(team.checker!),
              input: { mode: 'cascade', policy: check.policy, checkers: check.checkers.length },
              output: { verdict: 'fail', escalateTo: team.main.key, failures: check.failures, ...checkedBy(check) },
              cost: check.cost,
              costs: spentCosts(check),
              tokens: checkTokens(check),
              duration: checkDuration,
              timestamp: new Date().toISOString(),
            });
            run.workingMemory = { ...(run.workingMemory || {}), cascadeEscalated: true };
            run.currentStep++;
            run.executionTime += checkDuration;
            if (!(await this.commitStep(run, expectedStep))) return 'done';
            this.s.emitEvent(runId, 'cascade.escalated', {
              step: run.currentStep,
              from: acting.key,
              to: team.main.key,
              failures: check.failures,
            });
            this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'escalated' });
            return 'continue';
          }
          run.steps.push({
            type: 'verify',
            role: stampOf(team.checker!),
            input: { mode: 'cascade', policy: check.policy, checkers: check.checkers.length },
            output: { verdict: 'pass', failures: [], ...checkedBy(check) },
            cost: check.cost,
            costs: spentCosts(check),
            tokens: checkTokens(check),
            duration: checkDuration,
            timestamp: new Date().toISOString(),
          });
        } else if (team.strategy === 'best_of_n') {
          const chosen = await runner.bestOfN({
            run,
            main: team.main,
            judge: team.checker!,
            loopRequest: chatRequest,
            first: finalContent,
            n: team.candidates,
            limits: resolvedLimits,
          });
          finalContent = chosen.content;
          if (await this.abandonIfTerminal(run, expectedStep)) return 'done';
        } else if (team.strategy === 'panel') {
          const agreed = await runner.panel({
            run,
            main: team.main,
            panelists: team.panelists,
            // The judge role writes the agreed answer; without one, the main role does.
            judge: team.judge ?? team.main,
            loopRequest: chatRequest,
            first: finalContent,
            firstModel: llmResponse.model,
            limits: resolvedLimits,
          });
          finalContent = agreed.content;
          if (await this.abandonIfTerminal(run, expectedStep)) return 'done';
        } else if (team.strategy === 'explore_extract_patch') {
          // The main role acted on the brief; the checker verifies. A
          // failure goes back to the main role to revise, within the same
          // revision budget the verify gate uses.
          const check = await runner.check(
            run,
            team.checker!,
            finalContent,
            agent.agentConfig?.verify?.spec,
            await this.prepareCheck(run, agent, [checkerOf(team.checker!)], finalContent, agent.agentConfig?.verify?.spec),
          );
          if (await this.abandonIfTerminal(run, expectedStep)) return 'done';
          const maxLoops = agent.agentConfig?.verify?.maxReviseLoops ?? 2;
          const revisions = run.workingMemory?.patchRevisions ?? 0;
          const checkDuration = Date.now() - stepStart;
          // A check no checker could give a verdict on is not sent back for revision.
          if (!check.passed && !check.unavailable && revisions < maxLoops) {
            run.workingMemory = { ...(run.workingMemory || {}), patchRevisions: revisions + 1 };
            if (run.conversationId) {
              const candidate = Message.createAssistantMessage(run.conversationId, finalContent);
              candidate.runId = run.id;
              candidate.metadata = { internal: true, internalPurpose: 'verification_candidate' };
              await this.s.messageRepository.save(candidate);
              const critique = Message.createUserMessage(
                run.conversationId,
                this.verifier.formatFailuresForRevision(check.failures, revisions + 1, maxLoops),
              );
              critique.runId = run.id;
              critique.metadata = { internal: true, internalPurpose: 'verification_revision' };
              await this.s.messageRepository.save(critique);
            }
            run.steps.push({
              type: 'llm_call',
              role: stampOf(acting),
              input: { messageCount, toolCount: ownToolCount },
              output: { status: 'revising', content: finalContent.substring(0, 200), ...answeredBy(llmResponse, acting) },
              cost: stepCost,
              costs: stepCosts,
              tokens: { input: stepInputTokens, output: stepOutputTokens },
              duration: checkDuration,
              timestamp: new Date().toISOString(),
            });
            run.steps.push({
              type: 'verify',
              role: stampOf(team.checker!),
              input: { mode: 'patch', policy: check.policy, checkers: check.checkers.length },
              output: { verdict: 'fail', revision: revisions + 1, failures: check.failures, checkers: checkerVerdicts(check), ...checkerNotesOf(check), ...checkedBy(check) },
              cost: check.cost,
              costs: spentCosts(check),
              tokens: checkTokens(check),
              duration: checkDuration,
              timestamp: new Date().toISOString(),
            });
            run.currentStep++;
            run.executionTime += checkDuration;
            if (!(await this.commitStep(run, expectedStep))) return 'done';
            this.s.emitEvent(runId, 'verify.failed', { step: run.currentStep, revision: revisions + 1, failures: check.failures });
            this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'revising' });
            return 'continue';
          }
          const unavailable = !check.passed && check.unavailable === true;
          run.steps.push({
            type: 'verify',
            role: stampOf(team.checker!),
            input: { mode: 'patch', policy: check.policy, checkers: check.checkers.length },
            output: {
              verdict: check.verdict,
              exhausted: !check.passed && !unavailable,
              ...(unavailable ? { unavailable: true } : {}),
              failures: check.failures,
              checkers: checkerVerdicts(check),
              ...checkerNotesOf(check),
              ...checkedBy(check),
            },
            cost: check.cost,
            costs: spentCosts(check),
            tokens: checkTokens(check),
            duration: checkDuration,
            timestamp: new Date().toISOString(),
          });
          if (!check.passed) {
            failedCheck = check.failures ?? [];
            run.metadata = {
              ...(run.metadata || {}),
              verify: {
                verdict: check.verdict,
                revisions,
                exhausted: !unavailable,
                ...(unavailable ? { unavailable: true } : {}),
                reason: unverifiedReason(check.failures),
              },
            };
          }
        }
        if (escalated) run.workingMemory = { ...(run.workingMemory || {}), cascadeEscalated: false };

        // A composing run sets this reply aside as a draft and has the
        // answer written by a call that offers no tools (final-answer.ts).
        if (composeAnswer) {
          const composed = await this.composeAnswer(run, runId, acting, chatRequest, finalContent, finalCall);
          finalCall = composed;
          finalContent = composed.content;
          if (await this.abandonIfTerminal(run, expectedStep)) return 'done';
        }

        // Prepare the candidate, but do not expose it until verification ends.
        let finalMsg: Message | null = null;
        if (run.conversationId) {
          finalMsg = Message.createAssistantMessage(run.conversationId, finalContent);
          finalMsg.runId = run.id;
        }

        // Autonomous verify gate: a refute-only checker panel reviews the
        // final answer and gives its verdict and reasons. By default that is
        // all: the answer goes out as written, and the run says when its check
        // did not pass. Revisions changed correct answers in real runs, so sending
        // the answer back (the failures fed back as synthetic user feedback,
        // the agent looping again) happens only when the agent turns
        // `verify.revise` on, within its revision budget.
        const verifyPanel = await this.runAutonomousVerify(run, agent, finalContent);
        if (verifyPanel) {
          const cfg = agent.agentConfig?.verify;
          const revise = cfg?.revise === true;
          const maxLoops = cfg?.maxReviseLoops ?? 2;
          const revisions = run.workingMemory?.verifyRevisions ?? 0;
          const verifyStepDuration = Date.now() - stepStart;

          if (revise && !verifyPanel.passed && !verifyPanel.unavailable && revisions < maxLoops) {
            // Send the answer back for revision.
            run.workingMemory = { ...(run.workingMemory || {}), verifyRevisions: revisions + 1 };
            this.escalateRouteOnVerifyFail(run, agent, verifyPanel, llmResponse);
            const critique = this.verifier.formatFailuresForRevision(
              verifyPanel.failures,
              revisions + 1,
              maxLoops,
            );
            if (finalMsg) {
              finalMsg.metadata = {
                internal: true,
                internalPurpose: 'verification_candidate',
              };
              await this.s.messageRepository.save(finalMsg);
            }
            if (run.conversationId) {
              const critiqueMsg = Message.createUserMessage(run.conversationId, critique);
              critiqueMsg.runId = run.id;
              critiqueMsg.metadata = {
                internal: true,
                internalPurpose: 'verification_revision',
              };
              await this.s.messageRepository.save(critiqueMsg);
            }
            run.steps.push({
              type: 'llm_call',
              role: stampOf(acting),
              input: { messageCount, toolCount: ownToolCount },
              output: { status: 'revising', content: finalContent.substring(0, 200), ...answeredBy(llmResponse, acting) },
              cost: stepCost,
              costs: stepCosts,
              tokens: { input: stepInputTokens, output: stepOutputTokens },
              duration: verifyStepDuration,
              timestamp: new Date().toISOString(),
            });
            run.steps.push({
              type: 'verify',
              role: ANSWER_CHECK_ROLE,
              input: { policy: verifyPanel.policy, checkers: verifyPanel.checkers.length },
              output: { verdict: 'fail', revision: revisions + 1, failures: verifyPanel.failures, checkers: checkerVerdicts(verifyPanel), ...checkerNotesOf(verifyPanel) },
              cost: verifyPanel.cost,
              costs: spentCosts(verifyPanel),
              tokens: checkTokens(verifyPanel),
              duration: verifyStepDuration,
              timestamp: new Date().toISOString(),
            });
            run.currentStep++;
            run.executionTime += verifyStepDuration;
            if (!(await this.commitStep(run, expectedStep))) return 'done';
            this.s.emitEvent(runId, 'verify.failed', {
              step: run.currentStep,
              revision: revisions + 1,
              failures: verifyPanel.failures,
            });
            this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'revising' });
            return 'continue';
          }

          // Passed, report-only (the default), the revision budget is
          // exhausted, or no checker could give a verdict: record it and let
          // the run complete with this answer. A check that could not be
          // done is not a failure to fix: revising on it paid for new drafts
          // nobody could judge (run b9803830), so it is never sent back.
          const unavailable = !verifyPanel.passed && verifyPanel.unavailable === true;
          const exhausted = revise && !verifyPanel.passed && !unavailable && revisions >= maxLoops;
          const reportOnly = !revise ? { reportOnly: true } : {};
          run.steps.push({
            type: 'verify',
            role: ANSWER_CHECK_ROLE,
            input: { policy: verifyPanel.policy, checkers: verifyPanel.checkers.length },
            output: {
              verdict: verifyPanel.verdict,
              exhausted,
              ...reportOnly,
              ...(unavailable ? { unavailable: true } : {}),
              failures: verifyPanel.failures,
              checkers: checkerVerdicts(verifyPanel),
              ...checkerNotesOf(verifyPanel),
            },
            cost: verifyPanel.cost,
            costs: spentCosts(verifyPanel),
            tokens: checkTokens(verifyPanel),
            duration: verifyStepDuration,
            timestamp: new Date().toISOString(),
          });
          run.metadata = {
            ...(run.metadata || {}),
            verify: {
              verdict: verifyPanel.verdict,
              revisions,
              exhausted,
              ...reportOnly,
              ...(unavailable ? { unavailable: true } : {}),
              ...(!verifyPanel.passed ? { reason: unverifiedReason(verifyPanel.failures) } : {}),
            },
          };
          failedCheck = verifyPanel.passed ? null : (verifyPanel.failures ?? []);
          // What "Checks passed" counts: a check no checker gave a verdict on was not a check.
          if (!unavailable) answerCheck = verifyPanel.passed ? 'pass' : 'fail';
        }

        // The answer's check did not pass (report-only, or the revisions ran
        // out): it is delivered as the agent wrote it. run.output and the
        // saved message are what callers and channels receive, so the check's
        // note goes on the run (metadata.verify.note, shown by the run view),
        // not on the answer. Only an agent that turns `verify.markAnswer` on
        // has the note put above the answer itself (unverified-answer.ts).
        if (failedCheck) {
          run.metadata = {
            ...(run.metadata || {}),
            verify: { ...(run.metadata?.verify || {}), note: unverifiedLine(failedCheck), top: topFailureKind(failedCheck) },
          };
          if (agent.agentConfig?.verify?.markAnswer === true) {
            finalContent = markUnverifiedAnswer(finalContent, failedCheck);
            if (finalMsg) finalMsg.content = finalContent;
          }
        }

        // Verification candidates are only committed to customer-visible
        // history once the check is done (passed, reported, or the
        // configured revision budget exhausted).
        if (finalMsg) await this.s.messageRepository.save(finalMsg);

        run.status = AgentRunStatus.COMPLETED;
        run.output = finalContent;

        const stepDuration = Date.now() - finalCall.startedAt;
        run.steps.push({
          type: 'llm_call',
          role: stampOf(acting),
          input: { messageCount: finalCall.messageCount, toolCount: finalCall.toolCount },
          // Routing attribution belongs on this step too. The
          // tool-calling branch stamps it; this one did not, so the
          // commonest shape of all — a one-step answer with no tool
          // calls — recorded a cost with no model behind it, and the
          // documented invariant that a routed call stamps attribution
          // on the response, the node result and the audit log was
          // false for exactly the case people look at most.
          output: {
            status: 'completed',
            // Whole (keptText), as the run's Output shows it: a 200-character
            // preview here read as a different answer from the Output's.
            content: keptText(finalContent),
            ...answeredBy({ model: finalCall.model, routing: finalCall.routing }, acting),
            ...(finalCall.fallback ? { answerFallback: finalCall.fallback } : {}),
          },
          cost: finalCall.cost,
          costs: spentCosts(finalCall),
          tokens: { input: finalCall.inputTokens, output: finalCall.outputTokens },
          duration: stepDuration,
          timestamp: new Date().toISOString(),
          ...(finalCall.error ? { error: finalCall.error } : {}),
        });

        run.currentStep++;
        run.executionTime += stepDuration;

        // What the run leaves in memory (facts, or the exchange) is decided
        // by a model call, which is the run's cost like any other. It is made
        // before the completion is committed, so the totals the completion
        // reports (run.completed, the run row a client reads then, the
        // agent's stats) are the totals persisted and billed. Made after,
        // its tokens landed on the row once clients had read it and reported
        // less than the run cost. Only the writes wait for the commit.
        const preparedSave = await memory.prepareSave(agent, run, team);

        // Commit the completion with a CAS first: if another worker already
        // advanced this step, abort without double-counting stats/cost.
        if (!(await this.commitStep(run, expectedStep))) return 'done';

        // Update agent stats atomically (see bumpAgentStats rationale).
        await this.s.misc.bumpAgentStats(agent.id, true, run.executionTime, run.totalCost, answerCheck);
        // Funnel event (once per user, own agents only); never awaited.
        this.s.misc.reportRunSucceeded?.(agent.id, run.userId);

        this.s.emitEvent(runId, 'run.completed', { output: run.output });

        // The saves themselves, once the run is committed: a worker that
        // lost the step race writes nothing.
        const stepsBefore = run.steps.length;
        await memory.afterRun(agent, run, team, preparedSave);
        if (run.steps.length !== stepsBefore) {
          // Logged like a commit: the memory_save step and its cost are
          // events too. The run is done, so nothing but its id (and this
          // worker's lease) guards it.
          const saved = await this.persistWithEvents(
            run,
            { id: run.id, ...heldBy(run) },
            {
              steps: await this.stepsForPersist(run),
              totalCost: run.totalCost,
              costs: costsOf(run),
              totalTokens: run.totalTokens,
              metadata: run.metadata,
              // The saves held during the run are written now (commitPending).
              workingMemory: run.workingMemory,
            },
          );
          if (!saved) this.s.logger.warn(`Run ${run.id}: the memory step after completion was not recorded (the run is gone)`);
        }
        return 'done';
      }
    } catch (error) {
      this.s.logger.error(`Step failed for run ${runId}: ${error.message}`, error.stack);

      // Leave a note on the agent when its model has been retired, so the
      // dashboard can say "pick a new model" instead of showing one more
      // failed run. Best effort: never let bookkeeping mask the real error.
      if (isModelNotFoundError(error)) {
        await this.flagModelIssue(agent, error);
      }


      const stepDuration = Date.now() - stepStart;
      run.steps.push({
        type: 'error',
        error: error.message,
        timestamp: new Date().toISOString(),
        duration: stepDuration,
      });
      run.status = AgentRunStatus.FAILED;
      run.error = error.message;
      run.executionTime += stepDuration;

      // Commit the failure with a CAS first: a worker that lost the step
      // race must not also bump stats or clobber a concurrent success.
      if (!(await this.commitStep(run, expectedStep))) return 'done';

      // bumpAgentStats swallows DB errors internally; no outer try/catch.
      await this.s.misc.bumpAgentStats(agent.id, false, run.executionTime, run.totalCost);

      // Learn a failure-memory constraint from this failed run (opt-in).
      if (agent.agentConfig?.constraints?.autoLearn) {
        await this.constraints.recordFromRun(run, { distill: agent.agentConfig.constraints.distill });
      }
      this.s.emitEvent(runId, 'run.failed', { error: error.message });
      return 'done';
    }
  }

  /**
   * Persist the current run state with an optimistic compare-and-swap on
   * currentStep. If another worker already advanced this step (duplicate
   * enqueue or concurrent processing), the guarded UPDATE matches 0 rows
   * and we return false so the caller aborts without re-counting cost or
   * steps. Returns true when this worker won the step.
   */
  /**
   * Record on the agent that its model is no longer served by the vendor.
   * Best effort: a failure here must not hide the run failure itself.
   */
  private async flagModelIssue(agent: Agent, error: unknown): Promise<void> {
    try {
      const cause = findModelNotFound(error);
      const settings = {
        ...(agent.settings || {}),
        modelIssue: {
          code: 'MODEL_NOT_FOUND',
          model: cause?.model ?? agent.modelConfig?.model ?? 'unknown',
          providerId: cause?.providerId ?? agent.modelConfig?.providerId,
          message: cause?.message ?? (error as Error)?.message ?? 'Model not available',
          detectedAt: new Date().toISOString(),
        },
      };
      await this.s.agentRepository.update({ id: agent.id }, { settings: settings as Record<string, any> });
      agent.settings = settings;
    } catch (flagError: any) {
      this.s.logger.warn(`Could not record model issue on agent ${agent.id}: ${flagError.message}`);
    }
  }

  /**
   * Bound what a step contributes to the persisted row.
   *
   * `steps` is a json column that is rewritten whole on every commit, so
   * a run that grows it linearly writes O(n^2) bytes of TOAST and WAL --
   * and the pushes carry untruncated tool results, where the HTTP
   * executor allows 10MB responses and the default ceiling is 100 tool
   * calls. The in-memory array the current tick reasons over is left
   * alone; this only bounds what goes to Postgres, the same trade the
   * request logger already makes with its bodies.
   *
   * Capping used to re-run on every prior step at every commit, so step k
   * re-serialized k payloads -- Σk = N²/2 JSON.stringify passes per run, on
   * the event loop. Step objects are append-only once pushed, so each one is
   * capped once and the result is memoized against the step object itself.
   */
  /**
   * The steps as the run row stores them: capped, and with personal data
   * hidden under the organization's PII filter. `update()` passes no entity
   * to subscribers, so the trace privacy pass is asked here.
   */
  private async stepsForPersist(run: AgentRun): Promise<AgentRun['steps']> {
    const bounded = this.boundStepsForPersist(run.steps);
    return this.s.tracePrivacy ? this.s.tracePrivacy.hideSteps(bounded, run.organizationId, run.userId) : bounded;
  }

  private boundStepsForPersist(steps: AgentRun['steps']): AgentRun['steps'] {
    if (!Array.isArray(steps)) return steps;

    return steps.map((step) => {
      if (!step || typeof step !== 'object') return step;
      const memo = this.cappedStepCache.get(step as object);
      if (memo !== undefined) return memo;
      const capped = {
        ...step,
        input: capPersistedPayload((step as any).input),
        output: capPersistedPayload((step as any).output),
      };
      this.cappedStepCache.set(step as object, capped);
      return capped;
    }) as AgentRun['steps'];
  }

  /**
   * The run's organization, once per step.
   *
   * A ceiling we cannot read must not become a ceiling we ignore, so a
   * failure here is warned and returns null — resolveRunLimits still clamps
   * to the operator env floor. Same contract resolveLimits had when it did
   * this load itself.
   */
  private async loadOrganization(organizationId: string) {
    try {
      return await this.s.organizationRepository.findOne({ where: { id: organizationId } });
    } catch (err: any) {
      this.s.logger.warn(
        `Could not load organization ${organizationId} for this step: ${err.message}`,
      );
      return null;
    }
  }

  /**
   * The agent's tools for this step, read fresh every step: the single
   * tools it was given and every tool of each API it was given
   * (agentConfig.apiIds), including tools added to the API after the agent
   * was saved -- active ones only, either way (agent-tool-scope.ts). The
   * run's scope is applied to the result by the caller (filterExecutable).
   *
   * They were held per process for a minute, keyed by the tool ids, and
   * nothing invalidated the entry: a tool renamed, re-described, given a new
   * schema, deactivated or deleted was still put in front of the model as
   * it was, on every replica that had resolved it in that minute. Saving
   * one indexed query a step, next to a model call, is not worth that.
   */
  private async resolveTools(agent: Agent) {
    return loadAgentTools(this.s.toolRepository, agent);
  }

  /**
   * Make a model call that stops when the run is cancelled: its AbortSignal
   * fires as soon as the run's status is final (run-cancel-signal.ts). A
   * call it stopped comes back `ok: false` with what it cost as far as it
   * got (AbortedModelCallError's `spent`, nothing for a call that throws no
   * such error). A call that swallows the abort itself (the compactor falls
   * back to a note) comes back `ok: true, aborted: true`.
   */
  private async untilCancelled<T>(
    run: AgentRun,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T; aborted: boolean } | { ok: false; spent: AbortedModelCallError['spent'] }> {
    const watch = watchRunCancel(run.id, async () => {
      const live = await this.s.runRepository.findOne({ where: { id: run.id }, select: { id: true, status: true } });
      return !!live && TERMINAL_STATUSES.includes(live.status);
    });
    try {
      const value = await call(watch.signal);
      return { ok: true, value, aborted: watch.signal.aborted };
    } catch (err) {
      if (!watch.signal.aborted) throw err;
      return {
        ok: false,
        spent: err instanceof AbortedModelCallError ? err.spent : { cost: 0, costs: {}, tokens: 0, inputTokens: 0, outputTokens: 0 },
      };
    } finally {
      watch.stop();
    }
  }

  /**
   * What a run that stops on a limit had already done: its calls that
   * changed something and ran, each with the tool's name for people. Kept on
   * the run (`metadata.actionsTaken`) so the run view says "Stopped: token
   * limit" and lists them. Best effort: nothing on a failure.
   */
  private async actionsTakenBy(run: AgentRun): Promise<Array<RunAction & { title?: string }>> {
    try {
      const ids = toolIdsOf(run);
      if (!ids.length) return [];
      const tools = await this.s.toolRepository.find({ where: { id: In(ids), organizationId: run.organizationId } as any });
      const byId = new Map(tools.map((t) => [t.id, t]));
      return actionSteps(run, (id) => {
        const tool = id ? byId.get(id) : undefined;
        return !!tool && (tool as any).sideEffect !== 'read';
      }).map((a) => {
        const tool = a.toolId ? byId.get(a.toolId) : undefined;
        return tool ? { ...a, title: readableToolName(tool as NamedTool) } : a;
      });
    } catch {
      return [];
    }
  }

  /**
   * Cancellation is a row, not a signal.
   *
   * The model call runs for seconds to minutes and nothing looked at the
   * run again in that window, so a user who cancelled watched the UI go
   * to cancelled while this worker carried on: it ran the tool calls and
   * then committed the step -- cancel leaves `currentStep` alone, so the
   * CAS matched -- writing `running` back over CANCELLED. Look before
   * spending anything more, and bank the cost of the call already paid
   * for without touching status or currentStep.
   */
  private async abandonIfTerminal(run: AgentRun, expectedStep: number): Promise<AgentRunStatus | null> {
    const live = await this.s.runRepository.findOne({
      where: { id: run.id },
      select: { id: true, status: true },
    });
    if (!live || !TERMINAL_STATUSES.includes(live.status)) return null;
    // Logged like any write: the cost goes on the run's log with the status
    // the canceller left (the row as locked), not this worker's `running`.
    await writeRun(
      this.s.runRepository,
      { id: run.id, currentStep: expectedStep, ...heldBy(run) },
      { totalCost: run.totalCost, costs: costsOf(run), totalTokens: run.totalTokens },
    );
    this.s.logger.log(`Run ${run.id} is ${live.status}; abandoning step ${expectedStep} instead of finishing it`);
    return live.status;
  }

  /**
   * A final reply with no answer (no-answer.ts): empty, or cut off at its
   * output limit. Within its retry cap (noAnswerRetryCap) and the run's limits the model is
   * asked again: the step is recorded with the reason, and a note in the
   * conversation tells the model its reply reached nobody. Past that the
   * run fails with the reason, which the run view shows; it never completes
   * with an empty answer, and nothing it did not say is checked or kept.
   */
  private async retryOrFailNoAnswer(
    run: AgentRun,
    agent: Agent,
    runId: string,
    expectedStep: number,
    stepStart: number,
    kind: NoAnswerKind,
    call: {
      acting: ModelRoleCall;
      llmResponse: ChatResponse;
      messageCount: number;
      toolCount: number;
      resolvedLimits: ResolvedRunLimits;
    },
  ): Promise<'continue' | 'done'> {
    const { acting, llmResponse } = call;
    const retries = Number(run.workingMemory?.noAnswerRetries ?? 0);
    const reason = NO_ANSWER_REASONS[kind];
    // An empty reply while the model is still calling tools is retried as a
    // plain continue, tools allowed; only one at the answer stage is told to
    // write its final answer (no-answer.ts).
    const stage = noAnswerStage(run.steps);
    const outOfRoom = !!checkRunLimits(
      { currentStep: run.currentStep + 1, totalCost: run.totalCost, costs: run.costs, totalTokens: run.totalTokens, createdAt: run.createdAt, workingMemory: run.workingMemory },
      call.resolvedLimits,
    );
    const retry = retries < noAnswerRetryCap(kind, stage) && !outOfRoom;
    const stepDuration = Date.now() - stepStart;
    run.steps.push({
      type: 'llm_call',
      role: stampOf(acting),
      input: { messageCount: call.messageCount, toolCount: call.toolCount },
      output: {
        status: 'no_answer',
        reason,
        code: NO_ANSWER_CODES[kind],
        finishReason: llmResponse.message?.finishReason ?? null,
        retried: retry,
        stage,
        ...(llmResponse.message?.content ? { content: replyText(llmResponse.message.content).substring(0, 200) } : {}),
        ...answeredBy(llmResponse, acting),
      },
      cost: llmResponse.cost || 0,
      costs: spentCosts(llmResponse),
      tokens: { input: llmResponse.usage?.inputTokens || 0, output: llmResponse.usage?.outputTokens || 0 },
      duration: stepDuration,
      timestamp: new Date().toISOString(),
    });
    run.currentStep++;
    run.executionTime += stepDuration;

    if (retry) {
      run.workingMemory = { ...(run.workingMemory || {}), noAnswerRetries: retries + 1 };
      if (run.conversationId) {
        const nudge = Message.createUserMessage(run.conversationId, noAnswerNudge(kind, stage));
        nudge.runId = run.id;
        nudge.metadata = { internal: true, internalPurpose: 'no_answer_retry' };
        await this.s.messageRepository.save(nudge);
      }
      if (!(await this.commitStep(run, expectedStep))) return 'done';
      this.s.emitEvent(runId, 'step.completed', { step: run.currentStep, status: 'no_answer', reason });
      return 'continue';
    }

    run.status = AgentRunStatus.FAILED;
    run.error = noAnswerError(kind);
    run.metadata = { ...(run.metadata || {}), noAnswer: { code: NO_ANSWER_CODES[kind], reason, retries } };
    if (!(await this.commitStep(run, expectedStep))) return 'done';
    await this.s.misc.bumpAgentStats(agent.id, false, run.executionTime, run.totalCost);
    this.s.emitEvent(runId, 'run.failed', { error: run.error, reasonCode: NO_ANSWER_CODES[kind], reason });
    return 'done';
  }

  /**
   * The answer call of a composing run (final-answer.ts).
   *
   * The draft is recorded as a step of its own, with its cost, and the
   * same model is asked again with the same request minus its tools: same
   * provider or routing policy, model, sampling, system prompt, memory and
   * conversation, the tool turns written out as text. That reply streams
   * as the next step, marked as the answer, and is what the run returns.
   * Its cost and tokens go on the run like any step's, and it counts as a
   * step against maxSteps. Should the call fail or come back empty, the
   * draft is the answer after all, sent whole.
   */
  private async composeAnswer(
    run: AgentRun,
    runId: string,
    acting: ModelRoleCall,
    chatRequest: ChatRequest,
    draft: string,
    draftCall: FinalCall,
  ): Promise<FinalCall & { content: string }> {
    const providerId = acting.providerId;
    const draftDuration = Date.now() - draftCall.startedAt;
    run.steps.push({
      type: 'llm_call',
      role: stampOf(acting),
      input: { messageCount: draftCall.messageCount, toolCount: draftCall.toolCount },
      output: {
        status: 'drafted',
        // Whole (keptText): a draft that fails the check is redone, and this is the only place it stays.
        content: keptText(draft),
        ...answeredBy({ model: draftCall.model, routing: draftCall.routing }, acting),
      },
      cost: draftCall.cost,
      costs: spentCosts(draftCall),
      tokens: { input: draftCall.inputTokens, output: draftCall.outputTokens },
      duration: draftDuration,
      timestamp: new Date().toISOString(),
    });
    run.currentStep++;
    run.executionTime += draftDuration;

    const step = run.currentStep;
    const startedAt = Date.now();
    const answerRequest: ChatRequest = {
      ...chatRequest,
      messages: answerCallMessages(chatRequest.messages as any[]) as ChatRequest['messages'],
      tools: undefined,
    };
    const answered = {
      messageCount: answerRequest.messages.length,
      toolCount: 0,
      startedAt,
    };
    const standIn = (fallback: 'error' | 'empty' | 'output_limit', error?: string, spent?: Partial<FinalCall>) => {
      this.s.emitEvent(runId, 'llm.response', { step, content: draft, answer: true, fallback });
      return {
        cost: 0,
        inputTokens: 0,
        outputTokens: 0,
        ...spent,
        ...answered,
        fallback,
        ...(error ? { error } : {}),
        content: draft,
      };
    };

    this.s.emitEvent(runId, 'llm.started', { step, answer: true });
    let response: ChatResponse;
    try {
      response = await this.s.llmProvidersService.chatStream(
        providerId,
        // The draft's moment: the answer call stands for the same step, so
        // it sends the same system prompt, date included.
        { ...answerRequest, currentTime: chatRequest.currentTime ?? true },
        run.organizationId,
        principalOfRun(run),
        (chunk) => emitStreamChunk((type, data) => this.s.emitEvent(runId, type, data), step, chunk),
      );
    } catch (err: any) {
      this.s.logger.warn(`Run ${runId}: the answer call failed, answering with the draft: ${err?.message}`);
      return standIn('error', `Answer call failed: ${err?.message}`);
    }

    const spent = {
      cost: response.cost || 0,
      costs: spentCosts(response),
      inputTokens: response.usage?.inputTokens || 0,
      outputTokens: response.usage?.outputTokens || 0,
      routing: response.routing,
      model: response.model,
    };
    const spentTokens = response.usage?.totalTokens || spent.inputTokens + spent.outputTokens;
    addSpend(run, spent);
    run.totalTokens += spentTokens;
    chargeRole(run, acting, spent, spentTokens);

    const content = replyText(response.message?.content);
    if (!content.trim() && draft.trim()) return standIn('empty', undefined, spent);
    // Cut off at its output limit: not an answer; the whole draft stands in.
    if (stoppedAtOutputLimit(response.message?.finishReason) && draft.trim()) return standIn('output_limit', undefined, spent);

    this.s.emitEvent(runId, 'llm.response', {
      step,
      content,
      usage: { inputTokens: spent.inputTokens, outputTokens: spent.outputTokens },
      cost: spent.cost,
      ...(spent.model ? { model: spent.model } : {}),
      ...(spent.routing ? { routing: spent.routing } : {}),
      answer: true,
    });
    return { ...spent, ...answered, content };
  }

  /**
   * The first step of an explore-extract-patch run: every explorer as its
   * own run of this agent on the explorer's model, in parallel, then the
   * summariser's brief. The brief goes into working memory, where every
   * later step of the main role reads it. It counts as one step against
   * maxSteps; its cost is the explorers' runs and the summariser's call,
   * each charged to its role. No explorer with findings (every one timed
   * out, say) is no brief: the run notes it and the main role goes on
   * alone. A brief that does not validate fails the run from
   * processStep's catch, with the steps that did happen kept.
   */
  private async explorePhase(
    run: AgentRun,
    agent: Agent,
    team: Team,
    runner: AutonomousStrategyRunner,
    limits: ResolvedRunLimits,
    expectedStep: number,
    stepStart: number,
  ): Promise<'continue' | 'done'> {
    const latest = run.conversationId
      ? await this.s.messageRepository.find({
          where: { conversationId: run.conversationId, role: MessageRole.USER as any },
          order: { createdAt: 'DESC' },
          take: 1,
        })
      : [];
    const said = latest[0]?.content;
    const task =
      typeof said === 'string' && said.trim()
        ? said
        : said !== undefined && said !== null
          ? JSON.stringify(said)
          : typeof run.input === 'string'
            ? run.input
            : JSON.stringify(run.input ?? '');

    this.s.emitEvent(run.id, 'explore.started', { step: run.currentStep, explorers: team.explorers.map(stampOf) });
    const { brief, note } = await runner.exploreAndExtract({
      run,
      agentId: agent.id,
      explorers: team.explorers,
      summariser: team.summariser!,
      task,
      limits,
      ...(team.explorerToolCalls ? { toolCallCap: team.explorerToolCalls } : {}),
    });
    if (await this.abandonIfTerminal(run, expectedStep)) return 'done';

    const duration = Date.now() - stepStart;
    // `explored` marks the phase done whatever came of it: with no brief
    // (no explorer found anything) the main role goes on without one, and
    // the phase is not run again.
    run.workingMemory = { ...(run.workingMemory || {}), explored: true, ...(brief ? { brief } : { exploreNote: note }) };
    run.metadata = { ...(run.metadata || {}), strategy: team.strategy };
    run.currentStep++;
    run.executionTime += duration;
    if (!(await this.commitStep(run, expectedStep))) return 'done';
    this.s.emitEvent(run.id, 'explore.completed', { step: run.currentStep, ...(brief ? { brief } : { skipped: true, note }) });
    this.s.emitEvent(run.id, 'step.completed', { step: run.currentStep, status: 'explored' });
    return 'continue';
  }

  /**
   * How this run shows the model its tools (agent-tool-mode.ts), decided on
   * the first step and kept in working memory: the tools array then stays
   * the same for the whole run, so a provider's prefix cache holds. `auto`
   * compares the definitions' size with a share of the main model's context
   * window (its model card), or with the agent's own threshold.
   */
  private async toolModeFor(run: AgentRun, agent: Agent, team: Team, tools: Tool[]): Promise<ToolModeDecision> {
    const kept = run.workingMemory?.toolMode;
    if (kept && (kept.mode === 'direct' || kept.mode === 'discover' || kept.mode === 'code')) return kept as ToolModeDecision;
    const definitions = this.s.builders.buildToolDefinitions(tools, agent).slice(0, tools.length);
    let contextLength: number | null = null;
    const main = team.main;
    if (main.kind === 'model' && main.providerId && main.model && !main.routing) {
      try {
        const card = await this.s.toolRepository.manager.getRepository(Model).findOne({
          where: { organizationId: run.organizationId, providerId: main.providerId, vendorModelId: main.model },
          select: { id: true, contextLength: true },
        });
        contextLength = card?.contextLength ?? null;
      } catch (err) {
        this.s.logger.warn(`No model card for the tool-mode threshold on run ${run.id}: ${err.message}`);
      }
    }
    const decision = decideToolMode({
      configured: agent.agentConfig?.toolMode,
      definitions,
      contextLength,
      overrideTokens: agent.agentConfig?.toolModeThresholdTokens,
    });
    run.workingMemory = { ...(run.workingMemory || {}), toolMode: decision };
    return decision;
  }

  /**
   * search_tools and get_tool for an agent in discover mode, over the tools
   * this run may call. Names are the ones the model calls (sanitised, as in
   * the tools array), so call_tool takes what search_tools returned.
   */
  private async answerDiscovery(
    name: string,
    params: Record<string, any>,
    tools: Tool[],
    organizationId: string,
  ): Promise<{ result?: unknown; error?: string }> {
    const nameOf = (t: Tool) => t.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (name === SEARCH_TOOLS) {
      const query = typeof params.query === 'string' ? params.query.trim() : '';
      if (!query) return { error: 'search_tools needs a query' };
      const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : undefined;
      const { results, total } = await this.discovery.search(tools, query, { organizationId, limit, nameOf });
      return { result: { tools: results, total } };
    }
    const toolName = typeof params.name === 'string' ? params.name : '';
    const tool = toolName ? this.discovery.resolve(tools, toolName, nameOf) : null;
    if (!tool) return { error: toolNotFoundMessage(toolName, tools.map(nameOf), 'Use search_tools to find it.') };
    const detail = params.detail === 'name' || params.detail === 'description' ? params.detail : 'full';
    return { result: this.discovery.describe(await this.withApiNames(tools), tool, detail, nameOf) };
  }

  /** The tools with their API's name attached (the code namespace), without loading the APIs' schemas. */
  private async withApiNames(tools: Tool[]): Promise<Tool[]> {
    const ids = [...new Set(tools.filter((t) => t.apiId && !t.api).map((t) => t.apiId as string))];
    if (!ids.length) return tools;
    const apis = await this.s.toolRepository.manager.getRepository(Api).find({ where: { id: In(ids) }, select: { id: true, name: true } });
    const byId = new Map(apis.map((a) => [a.id, a]));
    return tools.map((t) => (t.apiId && !t.api && byId.has(t.apiId) ? ({ ...t, api: byId.get(t.apiId) } as Tool) : t));
  }

  /**
   * One run_code call (code mode, docs/design/code-mode.md parts C and D):
   * the script runs over exactly this run's executable tools, every call it
   * makes goes through the executor as this run, and what it staged becomes
   * one approval request for the whole set. Extract calls, the CPU it used
   * and the calls it made are charged to the run.
   */
  private async runCode(
    run: AgentRun,
    agent: Agent,
    toolCall: { id: string; parameters?: Record<string, any> },
    tools: Tool[],
    resolvedLimits: ResolvedRunLimits,
    organization: Organization | null,
  ): Promise<{ forModel: CodeResultForModel | { error: string }; error?: string; stepOutput: Record<string, unknown>; pending?: PendingChangeSet }> {
    if (!this.codeMode) {
      const error = 'Code mode is not available on this server.';
      return { forModel: { error }, error, stepOutput: { error } };
    }
    const params = toolCall.parameters || {};
    const config: CodeModeConfig | undefined = agent.agentConfig?.codeMode;
    // A script's calls come out of the run's tool-call budget too, so it may
    // make at most what is left of it (run_code itself was counted above).
    const orgLimits = codeModeLimits((organization?.settings as any)?.codeMode);
    const limits = { ...orgLimits, maxCalls: Math.min(orgLimits.maxCalls, Math.max(0, resolvedLimits.maxToolCalls - (run.toolCallCount ?? 0))) };
    const principal = principalOfRun(run);
    const outcome = await this.codeMode.run({
      code: params.code,
      timeoutMs: params.timeoutMs,
      scope: await this.withApiNames(tools),
      context: {
        organizationId: run.organizationId,
        userId: run.userId ?? null,
        principal,
        runId: run.id,
        agentId: agent.id,
        agentTeamId: agent.teamId ?? null,
        runnerLabels: agent.agentConfig?.runnerLabels,
        pinnedRunnerId: agentRunnerId(agent) ?? undefined,
        environmentId: agentEnvironmentId(agent) ?? undefined,
        retries: resolvedLimits.toolErrorRetries,
      },
      policy: config,
      grantsLeft: grantsLeftFor(config, run.workingMemory?.codeGrantsUsed),
      limits,
      extract: buildExtract({
        chat: (providerId, request) =>
          this.s.llmProvidersService.chat(providerId, { ...(request as any), currentTime: true }, run.organizationId, principal),
        extractor: config?.extractor ?? null,
        routing: organization?.settings?.defaultRouting ?? null,
      }),
    });

    // Charged to the run like any other step: extract()'s model calls, and
    // every tool call the script made against the run's tool-call budget.
    addSpend(run, outcome.extractCosts ?? { USD: outcome.extractCost });
    run.totalTokens += outcome.extractTokens;
    run.toolCallCount = (run.toolCallCount ?? 0) + outcome.calls.filter((c) => c.op === 'tool' || c.op === 'call').length;
    if (Object.keys(outcome.grantsUsed).length) {
      const used: Record<string, number> = { ...(run.workingMemory?.codeGrantsUsed ?? {}) };
      for (const [toolId, n] of Object.entries(outcome.grantsUsed)) used[toolId] = (used[toolId] ?? 0) + n;
      run.workingMemory = { ...(run.workingMemory || {}), codeGrantsUsed: used };
    }

    const forModel = codeResultForModel(outcome, limits.resultCapChars + limits.logCapChars + 8_192);
    const stepOutput = {
      codeExecutionId: outcome.codeExecutionId,
      status: outcome.status,
      calls: forModel.calls,
      cpuMs: outcome.cpuMs,
      ...(outcome.staged.length ? { staged: outcome.staged.length } : {}),
    };
    if (outcome.status !== 'waiting_approval') {
      return { forModel, error: outcome.error?.message, stepOutput };
    }
    const n = outcome.staged.length;
    const approval = await this.s.approvals.create({
      organizationId: run.organizationId,
      teamId: agent.teamId ?? null,
      runId: run.id,
      agentId: agent.id,
      toolCallId: toolCall.id,
      reason: `A script wants to make ${n} change${n === 1 ? '' : 's'}. Approve to make all of them, or reject to make none.`,
      payload: {
        kind: 'change_set',
        tool: 'run_code',
        codeExecutionId: outcome.codeExecutionId,
        changeSet: outcome.staged,
      },
      principal,
    });
    await this.codeMode.attachApproval(outcome.codeExecutionId, approval.id);
    return {
      forModel,
      stepOutput: { ...stepOutput, approvalId: approval.id },
      pending: { toolCallId: toolCall.id, codeExecutionId: outcome.codeExecutionId, approvalId: approval.id, forModel },
    };
  }

  /**
   * Make a call the model asked for on an earlier step, exactly as it asked:
   * a held call once approved (with its approval), or a call that found its
   * hosted machine starting. The one executor call site for both.
   */
  private async runHeldCall(
    run: AgentRun,
    agent: Agent,
    tools: Tool[],
    resolvedLimits: ResolvedRunLimits,
    call: { toolId: string; toolName: string; parameters: Record<string, any> },
    approvedGate?: { approvalId: string },
    idempotencyKey?: string,
  ): Promise<ToolExecutionResult> {
    const tool = tools.find((t) => t.id === call.toolId);
    if (!tool) {
      return {
        success: false,
        error: `Tool '${call.toolName}' is no longer available to this run`,
        executionTime: 0,
        cached: false,
        rateLimited: false,
        retryCount: 0,
      };
    }
    return this.s.toolExecutorService.executeTool(tool.id, call.parameters, {
      userId: run.userId ?? undefined,
      principal: principalOfRun(run),
      organizationId: run.organizationId,
      retries: resolvedLimits.toolErrorRetries,
      runnerLabels: agent.agentConfig?.runnerLabels,
      pinnedRunnerId: agentRunnerId(agent) ?? undefined,
      environmentId: agentEnvironmentId(agent) ?? undefined,
      runId: run.id,
      agentId: agent.id,
      agentTeamId: agent.teamId ?? null,
      ...(approvedGate ? { approvedGate } : {}),
      holdForApproval: 'caller',
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(isReadOnlyRun(run) ? { readOnly: true } : {}),
    });
  }

  /**
   * Calls that found their hosted machine still starting run again here,
   * as the very calls the model made, before the model is asked anything
   * (docs/design/hosted-runners-and-always-on.md, "Waking": a retryable
   * `workspace_waking` result, the run sleeps and resumes within the wake
   * budget). The model never reads a "try again shortly" it could answer
   * instead of retrying. Still starting: the run sleeps again. The machine
   * failed, or did not come up within the budget: the run fails, naming
   * the machine's problem.
   */
  private async retryWakingCalls(
    run: AgentRun,
    agent: Agent,
    tools: Tool[],
    resolvedLimits: ResolvedRunLimits,
    expectedStep: number,
    stepStart: number,
    journal: StepJournal,
  ): Promise<'continue' | 'done' | 'waiting'> {
    const runId = run.id;
    const pending: WakingToolCall[] = run.workingMemory?.wakingToolCalls ?? [];
    // The time the run slept for its machine counts in its duration (machine-wait.ts).
    settleMachineWait(run);
    const still: WakingToolCall[] = [];
    const gated: GatedToolCall[] = [];
    // Calls cut off on an earlier attempt of this step, their outcome lost (unknown-writes.ts).
    const unknown: UnknownOutcomeCall[] = [];
    let retryMs = 0;
    let failure: MachineFailure | null = null;
    const locals = () => ({ still, gated, unknown, retryMs, failure });
    for (const [callIndex, call] of pending.entries()) {
      if (failure) break;
      const went = await this.journaledCall(journal, run, callIndex, call.toolName, locals, async (cutOff) => {
        const started = Date.now();
        const tool = tools.find((t) => t.id === call.toolId);
        if (cutOff && tool && (await this.cutOffWriteNeedsCare(tool))) {
          const settled = await this.settleUnknownWrite(run, agent, journal, callIndex, { toolCallId: call.toolCallId, tool, parameters: call.parameters }, () =>
            this.runHeldCall(run, agent, tools, resolvedLimits, call, undefined, journal.key(callIndex)),
          );
          if (!settled) return false;
          if (settled !== 'carried_on') unknown.push(settled);
          return;
        }
        const result: ToolExecutionResult = await this.runHeldCall(run, agent, tools, resolvedLimits, call, undefined, journal.key(callIndex));
        if (result.approvalRequired && tool) {
          gated.push(await this.holdForApproval(run, agent, tool, { id: call.toolCallId, parameters: call.parameters }, result.approvalRequired));
          return;
        }
        if (isWaking(result)) {
          still.push({ ...call, busy: isBusy(result) });
          retryMs = Math.max(retryMs, Number(result.metadata?.retryAfterMs) || 0);
          return;
        }
        failure = machineFailureOf(result);
        this.s.emitEvent(runId, 'tool.result', {
          step: run.currentStep,
          toolCallId: call.toolCallId,
          tool: call.toolName,
          success: result.success,
          executionTime: result.executionTime,
          ...(await resultDetails({ result: result.data, error: result.success ? undefined : result.error }, this.toolEventHide(run))),
        });
        if (run.conversationId) {
          const content = result.success
            ? this.toolResultForModel(run, typeof result.data === 'string' ? result.data : JSON.stringify(result.data))
            : formatToolError(result.error, resolvedLimits.toolErrorFeedback);
          const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, content, result.success ? undefined : result.error);
          msg.runId = run.id;
          await this.s.messageRepository.save(msg);
        }
        // A tool that called a model (an LLM tool) spent: the run's total too.
        addSpend(run, { cost: Number(result.metadata?.cost) || 0, costs: result.metadata?.costs ?? null });
        run.steps.push({
          type: 'tool_call',
          input: { tool: call.toolName, toolId: call.toolId, parameters: call.parameters },
          output: failure ? { machineError: failure } : result.data,
          ...stepMachine(result, call.wakingSince),
          cost: result.metadata?.cost || 0,
          costs: spentCosts({ cost: result.metadata?.cost, costs: result.metadata?.costs }),
          duration: Date.now() - started,
          timestamp: new Date().toISOString(),
          error: result.success ? undefined : result.error,
        });
      }, (local) => {
        still.push(...(local.still ?? []));
        gated.push(...(local.gated ?? []));
        unknown.push(...(local.unknown ?? []));
        if ('retryMs' in local) retryMs = local.retryMs;
        if ('failure' in local) failure = local.failure;
      }, call.parameters);
      if (!went) {
        await this.abandonIfTerminal(run, expectedStep);
        return 'done';
      }
    }
    const { wakingToolCalls: _retried, ...rest } = run.workingMemory || {};
    run.workingMemory = {
      ...rest,
      ...(still.length && !failure ? { wakingToolCalls: still } : {}),
      ...(gated.length ? { gatedToolCalls: [...(rest.gatedToolCalls ?? []), ...gated] } : {}),
      ...(unknown.length ? { unknownOutcomeCalls: [...(rest.unknownOutcomeCalls ?? []), ...unknown] } : {}),
    };
    if (failure) return this.failForMachine(run, failure, expectedStep, stepStart);
    if (still.length) {
      await this.s.builtInTools.executeBuiltInTool('wait', { seconds: Math.max(1, Math.ceil(retryMs / 1000)) }, run, agent);
      const wait = workspaceWaitOutput(still.every((c) => c.busy));
      // One entry on the step list for the whole wake, however many times
      // the calls are tried: a retry every few seconds listed a "sleeping"
      // step each time, and a 30 s wake read as ten steps on the run page.
      // A wait that changes from a start to a busy workspace (or back) is a new entry.
      const last = run.steps[run.steps.length - 1] as any;
      if (last?.type === 'tool_call' && last.output?.status === 'sleeping' && last.output?.machine === true && last.output?.reason === wait.reason) {
        last.output = { ...last.output, tries: (Number(last.output.tries) || 1) + 1 };
        last.duration = (Number(last.duration) || 0) + (Date.now() - stepStart);
      } else {
        run.steps.push({
          type: 'tool_call',
          input: { tools: still.map((c) => c.toolName) },
          output: { status: 'sleeping', ...wait, machine: true, tries: 1 },
          duration: Date.now() - stepStart,
          timestamp: new Date().toISOString(),
        });
      }
      // A step that only slept for the machine is not spent against
      // maxSteps (run-limits.ts stepsSpent); the wake budget bounds it.
      if (still.length === pending.length && !gated.length && !unknown.length) {
        run.workingMemory.machineWaitSteps = (Number(run.workingMemory.machineWaitSteps) || 0) + 1;
      }
      startMachineWait(run);
    }
    const askingPerson = gated.length > 0 || unknown.length > 0;
    if (askingPerson) run.status = AgentRunStatus.WAITING_APPROVAL;
    run.currentStep++;
    run.executionTime += Date.now() - stepStart;
    if (!(await this.commitStep(run, expectedStep))) return 'done';
    const status = askingPerson ? 'waiting_approval' : still.length ? 'sleeping' : undefined;
    this.s.emitEvent(runId, 'step.completed', {
      step: run.currentStep,
      ...(status ? { status } : { total: run.maxSteps }),
      ...(status === 'sleeping' ? { reason: still.every((c) => c.busy) ? 'workspace_busy' : 'machine' } : {}),
    });
    return status ? 'waiting' : 'continue';
  }

  /**
   * The run's calls could not run because its hosted machine failed to
   * start or wake: the run ends failed, not completed, with the machine's
   * problem in a sentence and its raw error (redacted) in the metadata.
   */
  private async failForMachine(run: AgentRun, failure: MachineFailure, expectedStep: number, stepStart: number): Promise<'done'> {
    run.status = AgentRunStatus.FAILED;
    run.error = `The hosted machine for this run couldn't start: ${failure.sentence}.`;
    run.metadata = { ...(run.metadata || {}), machineFailure: failure };
    run.currentStep++;
    run.executionTime += Date.now() - stepStart;
    if (!(await this.commitStep(run, expectedStep))) return 'done';
    this.s.emitEvent(run.id, 'run.failed', { error: run.error, reasonCode: 'MACHINE_UNAVAILABLE', reason: failure.sentence });
    return 'done';
  }

  /**
   * Ask a person about a call an approval policy's amount rule held. The
   * approval request carries the tool, the arguments and the rule, so the
   * approver sees exactly what would run; `_gate` is how the executor
   * later recognises the approval as covering this call and no other.
   */
  private async holdForApproval(
    run: AgentRun,
    agent: Agent,
    tool: { id: string; name: string },
    toolCall: { id: string; parameters?: Record<string, any> },
    hit: ApprovalGateHit,
  ): Promise<GatedToolCall> {
    const parameters = toolCall.parameters || {};
    const approval = await this.s.approvals.create({
      organizationId: run.organizationId,
      teamId: agent.teamId ?? null,
      runId: run.id,
      agentId: agent.id,
      toolCallId: toolCall.id,
      reason: hit.kind === 'tool_call' ? `${hit.summary}.` : `${hit.summary}. On this call ${hitDetail(hit)}.`,
      payload: {
        tool: readableToolName(tool as NamedTool),
        parameters,
        _gate: {
          kind: hit.kind ?? 'tool_amount',
          policyId: hit.policyId,
          toolId: hit.toolId,
          argument: hit.argument,
          value: hit.value,
          op: hit.op,
          amount: hit.amount,
          paramsHash: hit.paramsHash,
          rule: hit.summary,
        },
      },
      principal: principalOfRun(run),
    });
    return {
      toolCallId: toolCall.id,
      toolId: tool.id,
      toolName: tool.name,
      parameters,
      approvalId: approval.id,
      rule: hit.summary,
    };
  }

  /**
   * Whether a call cut off with its outcome lost must not simply be made
   * again: a write or delete to a tool that takes no idempotency key
   * (unknown-writes.ts). The tool set is loaded without the generating
   * operation, so an operation-backed tool is read again with it, to see
   * the headers it declares. If that read fails, the call is treated with
   * care: it is never made again silently on a guess.
   */
  private async cutOffWriteNeedsCare(tool: Tool): Promise<boolean> {
    let full: Tool = tool;
    if (tool.operationId && tool.operation === undefined) {
      try {
        full = (await this.s.toolRepository.findOne({ where: { id: tool.id, organizationId: tool.organizationId }, relations: { operation: true } })) ?? tool;
      } catch (err: any) {
        this.s.logger.warn(`Could not read the operation of tool ${tool.id}: ${err?.message ?? err}`);
        return true;
      }
    }
    return needsCareOnResume(full);
  }

  /**
   * A write whose outcome a cut-off attempt lost, on a tool that takes no
   * idempotency key (unknown-writes.ts): try it again with backoff until an
   * attempt has a definite outcome, each attempt on the log. An attempt
   * this worker made that got a definite answer settles it: the model gets
   * the answer (told the cut-off attempt may have gone through too) and the
   * run carries on ('carried_on'). Still unknown: tell the model plainly
   * that an earlier attempt may already have happened, and what each
   * attempt came to; and ask a person, with the call, its arguments with
   * personal data hidden, and the attempts. The run waits for them
   * (`unknownOutcomeCalls`); runApprovedCalls tells the model the decision.
   * Null when a write was refused: the run finished, or the lease was lost.
   */
  private async settleUnknownWrite(
    run: AgentRun,
    agent: Agent,
    journal: StepJournal,
    callIndex: number,
    call: { toolCallId: string; tool: Tool; parameters: Record<string, any> },
    attempt: () => Promise<ToolExecutionResult>,
  ): Promise<UnknownOutcomeCall | 'carried_on' | null> {
    const started = Date.now();
    const name = readableToolName(call.tool as NamedTool);
    const { attempts, last, refused } = await reattempt({
      settings: unknownWriteSettings(),
      before: journal.attemptsOf(callIndex),
      call: attempt,
      begin: (n) => journal.recordAttemptStarted(callIndex, call.tool.name, n),
      // On the log as the stored steps are: error and result capped, personal data hidden.
      record: async (made, result) => {
        const [seen] = await this.hideForLog(run, [{ type: 'tool_result', output: result?.data, error: made.error }]);
        if (seen?.error !== undefined) made.error = seen.error;
        return journal.recordAttempt(callIndex, call.tool.name, made, seen?.output !== undefined ? { result: seen.output } : undefined);
      },
      pause: (ms) => this.pause(ms),
    });
    if (refused) return null;

    // Trying again got a definite answer, and this worker has it: the run
    // carries on with it, nobody is asked (unknown-writes.ts settledByRetry).
    if (settledByRetry(attempts, last)) {
      if (run.conversationId) {
        const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, tellModelSettled(call.tool.name, attempts, last), last.success ? undefined : last.error);
        msg.runId = run.id;
        await this.s.messageRepository.save(msg);
      }
      this.s.emitEvent(run.id, 'tool.result', {
        step: run.currentStep,
        toolCallId: call.toolCallId,
        tool: call.tool.name,
        success: last.success,
        attempts: attempts.length,
        executionTime: Date.now() - started,
        ...(await resultDetails({ result: last.data, error: last.success ? undefined : last.error }, this.toolEventHide(run))),
      });
      addSpend(run, { cost: Number(last.metadata?.cost) || 0, costs: last.metadata?.costs ?? null });
      run.steps.push({
        type: 'tool_call',
        input: { tool: call.tool.name, toolId: call.tool.id, parameters: call.parameters },
        output: last.data,
        resumedAfterCutOff: { attempts },
        cost: last.metadata?.cost || 0,
        costs: spentCosts({ cost: last.metadata?.cost, costs: last.metadata?.costs }),
        duration: Date.now() - started,
        timestamp: new Date().toISOString(),
        error: last.success ? undefined : last.error,
      } as any);
      return 'carried_on';
    }
    // What the model reads as the call's result.
    if (run.conversationId) {
      const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, tellModel(call.tool.name, attempts, last));
      msg.runId = run.id;
      await this.s.messageRepository.save(msg);
    }

    // The approval shows the arguments with personal data hidden, always:
    // the organization's filter, then the built-in detector (run-log-privacy.ts).
    const shown = await hidePersonalDataAlways(
      await this.s.toolExecutorService.hidePersonalData(call.parameters, { organizationId: run.organizationId, userId: run.userId ?? undefined }, call.tool.id),
    ).catch(() => '[hidden]');
    const approval = await this.s.approvals.create({
      organizationId: run.organizationId,
      teamId: agent.teamId ?? null,
      runId: run.id,
      agentId: agent.id,
      toolId: call.tool.id,
      toolCallId: call.toolCallId,
      reason: approvalReason(name, attempts),
      payload: { kind: 'unknown_outcome', tool: name, parameters: shown, attempts },
      principal: principalOfRun(run),
    });

    const executionTime = Date.now() - started;
    this.s.emitEvent(run.id, 'tool.result', {
      step: run.currentStep,
      toolCallId: call.toolCallId,
      tool: call.tool.name,
      success: false,
      awaitingApproval: true,
      unknownOutcome: true,
      attempts: attempts.length,
      executionTime,
      ...(await resultDetails({ waiting: true }, this.toolEventHide(run))),
    });
    run.steps.push({
      type: 'tool_call',
      input: { tool: call.tool.name, toolId: call.tool.id, parameters: call.parameters },
      output: { status: 'waiting_approval', unknownOutcome: true, approvalId: approval.id, attempts },
      duration: executionTime,
      timestamp: new Date().toISOString(),
    });
    return {
      toolCallId: call.toolCallId,
      toolId: call.tool.id,
      toolName: call.tool.name,
      approvalId: approval.id,
      attempts: attempts.map((a) => ({ attempt: a.attempt, outcome: a.outcome, ...(a.httpStatus ? { httpStatus: a.httpStatus } : {}), ...(a.cutOff ? { cutOff: true } : {}) })),
    };
  }

  /**
   * A person decided on a write whose outcome was lost: the decision is
   * added to what the model reads as the call's result (once, whichever
   * attempt of this step writes it), and nothing is made. Approved, the
   * model carries on with what it was told; rejected or expired, it is told
   * to carry on without the action.
   */
  private async tellUnknownWriteDecision(
    run: AgentRun,
    call: UnknownOutcomeCall,
    approval: { status: string; decisionReason?: string | null },
  ): Promise<void> {
    const decision = approval.status === 'approved' ? 'approved' : approval.status === 'expired' ? 'expired' : 'rejected';
    const words = decisionForModel(decision, null, approval.decisionReason ?? null);
    if (run.conversationId) {
      const told: Message | null = await this.s.messageRepository.findOne({
        where: { conversationId: run.conversationId, toolCallId: call.toolCallId } as any,
      });
      if (!told) {
        const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, words);
        msg.runId = run.id;
        await this.s.messageRepository.save(msg);
      } else if (!String(told.content ?? '').includes(words)) {
        await this.s.messageRepository.update({ id: told.id } as any, { content: `${told.content ?? ''}\n\n${words}` } as any);
      }
    }
    this.s.emitEvent(run.id, 'tool.result', {
      step: run.currentStep,
      toolCallId: call.toolCallId,
      tool: call.toolName,
      success: decision === 'approved',
      unknownOutcome: true,
      decision,
    });
    run.steps.push({
      type: 'tool_call',
      input: { tool: call.toolName, toolId: call.toolId, approvalId: call.approvalId },
      output: { status: decision, unknownOutcome: true },
      duration: 0,
      timestamp: new Date().toISOString(),
    });
  }

  /** Wait before trying a lost write again (the backoff of unknown-writes.ts). */
  private pause(ms: number): Promise<void> {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  /**
   * A held call a person rejected (or nobody decided in time): not made. The
   * model reads who rejected it and their note as the call's result, the
   * run's steps show it as rejected, and the run carries on.
   */
  private async tellHeldCallRefused(
    run: AgentRun,
    call: GatedToolCall,
    approval: { status: string; decidedBy?: string | null; decisionReason?: string | null },
  ): Promise<void> {
    const rejected = approval.status === 'rejected';
    const decidedBy = rejected ? await this.s.deciderName(approval.decidedBy ?? null) : null;
    const note = approval.decisionReason ?? null;
    const words = rejected ? rejectionForModel(decidedBy, note) : decisionForModel('expired', null, null);
    if (run.conversationId) {
      const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, words);
      msg.runId = run.id;
      await this.s.messageRepository.save(msg);
    }
    this.s.emitEvent(run.id, 'tool.result', {
      step: run.currentStep,
      toolCallId: call.toolCallId,
      tool: call.toolName,
      success: false,
      decision: rejected ? 'rejected' : 'expired',
    });
    run.steps.push({
      type: 'tool_call',
      input: { tool: call.toolName, toolId: call.toolId, approvalId: call.approvalId },
      output: { status: rejected ? 'rejected' : 'expired', decidedBy, note, message: words },
      duration: 0,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * The step after a held call or a script's change set is decided: run
   * each approved call with its approval, exactly as it was asked for, run
   * or drop each decided change set, and hand the model the results.
   * Anything still waiting keeps the run waiting. A rejected held call is
   * not made: the model is told who rejected it and their note, and carries
   * on. A rejected change set: the model is told nothing in it ran, and
   * carries on. So does a write whose outcome was lost (unknown-writes.ts):
   * approved or not, the model is told the decision and carries on.
   */
  private async runApprovedCalls(
    run: AgentRun,
    agent: Agent,
    tools: Tool[],
    resolvedLimits: ResolvedRunLimits,
    expectedStep: number,
    stepStart: number,
    journal: StepJournal,
  ): Promise<'continue' | 'done' | 'waiting'> {
    const runId = run.id;
    // Writes whose outcome was lost, now decided by a person: the model is
    // told the decision, and nothing is made. Still pending: the run waits.
    const unknownWaiting: UnknownOutcomeCall[] = [];
    for (const call of (run.workingMemory?.unknownOutcomeCalls ?? []) as UnknownOutcomeCall[]) {
      const approval = await this.s.approvals.findInOrganization(call.approvalId, run.organizationId);
      if (!approval || approval.status === 'pending') unknownWaiting.push(call);
      else await this.tellUnknownWriteDecision(run, call, approval);
    }
    // Held calls cut off again on this step, their outcome lost.
    const unknown: UnknownOutcomeCall[] = [];
    // Scripts' change sets a person has now decided (code mode, part D):
    // an approved set runs in order through the executor with the approval,
    // under its script; a rejected or expired one runs nothing. Either way
    // the model gets one result for its run_code call.
    const sets: PendingChangeSet[] = run.workingMemory?.pendingChangeSets ?? [];
    const setsWaiting: PendingChangeSet[] = [];
    const held: GatedToolCall[] = run.workingMemory?.gatedToolCalls ?? [];
    const waiting: GatedToolCall[] = [];
    // Each set, then each held call, is one call of this step: the sets
    // first (0..), the held calls after them.
    const locals = () => ({ setsWaiting, waiting, unknown });
    const restore = (local: Record<string, any>) => {
      setsWaiting.push(...(local.setsWaiting ?? []));
      waiting.push(...(local.waiting ?? []));
      unknown.push(...(local.unknown ?? []));
    };
    for (const [setIndex, set] of sets.entries()) {
      const went = await this.journaledCall(journal, run, setIndex, RUN_CODE, locals, async () => {
        const started = Date.now();
        const approval = await this.s.approvals.findInOrganization(set.approvalId, run.organizationId);
        if (!approval || approval.status === 'pending' || !this.codeMode) {
          setsWaiting.push(set);
          return;
        }
        const decision = approval.status === 'approved' ? 'approved' : approval.status === 'expired' ? 'expired' : 'rejected';
        const entries =
          decision === 'approved'
            ? await this.codeMode.applyChangeSet(set.codeExecutionId, set.approvalId, tools, {
                organizationId: run.organizationId,
                userId: run.userId ?? null,
                principal: principalOfRun(run),
                runId: run.id,
                agentId: agent.id,
                agentTeamId: agent.teamId ?? null,
                runnerLabels: agent.agentConfig?.runnerLabels,
                pinnedRunnerId: agentRunnerId(agent) ?? undefined,
                environmentId: agentEnvironmentId(agent) ?? undefined,
              })
            : await this.codeMode.rejectChangeSet(set.codeExecutionId, run.organizationId);
        const answer = changeSetOutcomeForModel(set.forModel, decision, entries, approval.decisionReason);
        const failed = entries.find((e) => e.outcome === 'failed');
        this.s.emitEvent(runId, 'tool.result', {
          step: run.currentStep,
          toolCallId: set.toolCallId,
          tool: RUN_CODE,
          success: decision === 'approved' && !failed,
          executionTime: Date.now() - started,
          ...(await resultDetails({ result: answer, error: failed?.error }, this.toolEventHide(run))),
        });
        if (run.conversationId) {
          const msg = Message.createToolResultMessage(run.conversationId, set.toolCallId, JSON.stringify(answer), failed?.error);
          msg.runId = run.id;
          await this.s.messageRepository.save(msg);
        }
        run.steps.push({
          type: 'tool_call',
          input: { tool: RUN_CODE, codeExecutionId: set.codeExecutionId, approvalId: set.approvalId },
          output: answer.changeSet,
          duration: Date.now() - started,
          timestamp: new Date().toISOString(),
          ...(failed ? { error: failed.error } : {}),
        });
      }, restore);
      if (!went) {
        await this.abandonIfTerminal(run, expectedStep);
        return 'done';
      }
    }

    for (const [heldIndex, call] of held.entries()) {
      const callIndex = sets.length + heldIndex;
      const went = await this.journaledCall(journal, run, callIndex, call.toolName, locals, async (cutOff) => {
        const started = Date.now();
        // Rejected (or expired): the call is not made, and the model is told
        // who rejected it and their note, as the call's result. The run
        // carries on; only "Reject and stop run" ends it, and that never
        // resumes the run to get here.
        // (Read best effort: unread, the executor's own check still refuses an unapproved call.)
        const decided = await Promise.resolve(this.s.approvals?.findInOrganization?.(call.approvalId, run.organizationId)).catch(() => null);
        if (decided && (decided.status === 'rejected' || decided.status === 'expired')) {
          await this.tellHeldCallRefused(run, call, decided);
          return;
        }
        // Made before by an attempt that was cut off, its outcome lost: a
        // keyless write is not made again silently (unknown-writes.ts).
        const tool = cutOff ? tools.find((t) => t.id === call.toolId) : undefined;
        if (tool && (await this.cutOffWriteNeedsCare(tool))) {
          const settled = await this.settleUnknownWrite(run, agent, journal, callIndex, { toolCallId: call.toolCallId, tool, parameters: call.parameters }, () =>
            this.runHeldCall(run, agent, tools, resolvedLimits, call, { approvalId: call.approvalId }, journal.key(callIndex)),
          );
          if (!settled) return false;
          if (settled !== 'carried_on') unknown.push(settled);
          return;
        }
        const result: ToolExecutionResult = await this.runHeldCall(run, agent, tools, resolvedLimits, call, { approvalId: call.approvalId }, journal.key(callIndex));
        if (result.approvalRequired) {
          waiting.push(call);
          return;
        }
        this.s.emitEvent(runId, 'tool.result', {
          step: run.currentStep,
          toolCallId: call.toolCallId,
          tool: call.toolName,
          success: result.success,
          executionTime: result.executionTime,
          ...(await resultDetails({ result: result.data, error: result.success ? undefined : result.error }, this.toolEventHide(run))),
        });
        if (run.conversationId) {
          const content = result.success
            ? this.toolResultForModel(run, typeof result.data === 'string' ? result.data : JSON.stringify(result.data))
            : formatToolError(result.error, resolvedLimits.toolErrorFeedback);
          const msg = Message.createToolResultMessage(run.conversationId, call.toolCallId, content, result.success ? undefined : result.error);
          msg.runId = run.id;
          await this.s.messageRepository.save(msg);
        }
        // A tool that called a model (an LLM tool) spent: the run's total too.
        addSpend(run, { cost: Number(result.metadata?.cost) || 0, costs: result.metadata?.costs ?? null });
        run.steps.push({
          type: 'tool_call',
          input: { tool: call.toolName, toolId: call.toolId, parameters: call.parameters, approvalId: call.approvalId },
          output: result.data,
          cost: result.metadata?.cost || 0,
          costs: spentCosts({ cost: result.metadata?.cost, costs: result.metadata?.costs }),
          duration: Date.now() - started,
          timestamp: new Date().toISOString(),
          error: result.success ? undefined : result.error,
        });
      }, restore, call.parameters);
      if (!went) {
        await this.abandonIfTerminal(run, expectedStep);
        return 'done';
      }
    }
    const { gatedToolCalls: _done, pendingChangeSets: _sets, unknownOutcomeCalls: _unknown, ...rest } = run.workingMemory || {};
    const unknownStill = [...unknownWaiting, ...unknown];
    run.workingMemory = {
      ...rest,
      ...(waiting.length ? { gatedToolCalls: waiting } : {}),
      ...(setsWaiting.length ? { pendingChangeSets: setsWaiting } : {}),
      ...(unknownStill.length ? { unknownOutcomeCalls: unknownStill } : {}),
    };
    const stillWaiting = waiting.length > 0 || setsWaiting.length > 0 || unknownStill.length > 0;
    if (stillWaiting) run.status = AgentRunStatus.WAITING_APPROVAL;
    run.currentStep++;
    run.executionTime += Date.now() - stepStart;
    if (!(await this.commitStep(run, expectedStep))) return 'done';
    this.s.emitEvent(runId, 'step.completed', {
      step: run.currentStep,
      ...(stillWaiting ? { status: 'waiting_approval' } : { total: run.maxSteps }),
    });
    return stillWaiting ? 'waiting' : 'continue';
  }

  private async commitStep(run: AgentRun, expectedStep: number): Promise<boolean> {
    // What the CLIs this run launched on a hosted machine spent so far,
    // into the totals this commit writes (machine-spend.ts).
    await syncMachineSpend(run, this.s.hostedModelCalls);
    return this.persistWithEvents(
      run,
      // The step number alone was not enough. Cancelling a run sets the
      // status and leaves `currentStep` where it was, so this CAS still
      // matched: `status` was written back to running, the step
      // advanced, and the next one was enqueued -- while the UI said
      // cancelled and the SSE consumer had already detached. A terminal
      // status is final, whoever gets there first.
      // And the lease: a worker whose lease lapsed and was taken over
      // writes nothing (run-lease.ts).
      { id: run.id, currentStep: expectedStep, status: Not(In(TERMINAL_STATUSES)), ...heldBy(run) },
      {
        status: run.status,
        currentStep: run.currentStep,
        totalCost: run.totalCost,
        // The run's spend per currency, behind the same fence as totalCost:
        // a step processed twice lands it once (common/money.ts).
        costs: costsOf(run),
        totalTokens: run.totalTokens,
        // The tool-call ledger, persisted with everything else the step
        // advanced. Held only in memory it would reset to the row's value
        // on the next step, and a per-step counter is no run budget.
        toolCallCount: run.toolCallCount ?? 0,
        executionTime: run.executionTime,
        steps: await this.stepsForPersist(run),
        output: run.output,
        error: run.error,
        workingMemory: run.workingMemory,
        metadata: run.metadata,
        // A sleep is due at the wake time its wait set; any other status
        // sets its own (writeRun's withWake).
        ...(run.status === AgentRunStatus.SLEEPING ? { nextWakeAt: run.nextWakeAt ?? new Date() } : {}),
        // A step that commits did not take its worker down: the takeover cap counts again from 0 (run-lease.ts).
        takeovers: 0,
      },
    );
  }

  /**
   * Write the run row and append the events describing the write, in one
   * transaction (durable runs step 1, run-event-writer.ts), together with
   * the markers this step noted (a compaction). The events are diffed
   * against the row as locked in that transaction, so a write another
   * writer made during the step (a held call pausing the run, a wake's
   * reply address) is already in the log and in the diff's starting point.
   */
  private async persistWithEvents(run: AgentRun, guard: FindOptionsWhere<AgentRun> & { id: any }, patch: RunChange): Promise<boolean> {
    const notes = this.pendingNotes.get(run) ?? [];
    const written = await writeRun(this.s.runRepository, guard, patch, notes);
    if (!written) return false;
    run.headSeq = written.headSeq;
    this.pendingNotes.delete(run);
    return true;
  }

  /**
   * One call of a step, at most once over all its attempts (durable runs
   * step 4): replayed from the log when an earlier attempt finished it,
   * else put on the log as started, made (`body`), and put on the log as
   * finished. `locals` is the step's own bookkeeping the call may add to,
   * and `restore` puts a replayed call's share of it back. `body` is told
   * whether an earlier attempt started the call and its outcome was lost
   * (`cutOff`: a keyless write then goes through settleUnknownWrite), and
   * returns false when a write it made was refused. False when a write was
   * refused: the run finished, or this worker lost its lease.
   */
  private async journaledCall(
    journal: StepJournal,
    run: AgentRun,
    callIndex: number,
    tool: string,
    locals: () => Record<string, any>,
    body: (cutOff: boolean) => Promise<void | boolean>,
    restore: (local: Record<string, any>) => void,
    parameters?: Record<string, any>,
  ): Promise<boolean> {
    const made = journal.outcomeOf(callIndex);
    if (made) {
      restore(this.replayCall(run, {}, made));
      return true;
    }
    const cutOff = journal.wasStarted(callIndex);
    const open: OpenCall = { callIndex, tool, toolCall: {}, mark: this.markCall(run, locals()) };
    if (!(await journal.recordStarted(callIndex, tool, parameters))) return false;
    if ((await body(cutOff)) === false) return false;
    return this.closeCall(journal, run, open, locals());
  }

  /**
   * Where the run stood before a call of this step: enough to tell, once
   * the call is done, what it did (closeCall).
   */
  private markCall(run: AgentRun, locals: Record<string, any>): CallMark {
    return {
      steps: run.steps.length,
      cost: run.totalCost ?? 0,
      costs: costsOf(run),
      tokens: run.totalTokens ?? 0,
      toolCalls: run.toolCallCount ?? 0,
      workingMemory: run.workingMemory,
      metadata: run.metadata,
      locals: Object.fromEntries(Object.entries(locals).map(([name, value]) => [name, Array.isArray(value) ? value.length : value])),
    };
  }

  /**
   * Put a call that has finished on the run's log (`tool_finished`), with
   * what it did: the steps it recorded and its result, as they are stored
   * (capped, personal data hidden), what it added to the run's totals,
   * working memory or metadata when it changed them, and what it left for
   * the rest of the step (`locals`: lists it added to, values it set). A
   * resumed step replays exactly that (replayCall). False when the write
   * was refused: the run finished, or this worker lost its lease.
   */
  private async closeCall(journal: StepJournal, run: AgentRun, open: OpenCall, locals: Record<string, any>): Promise<boolean> {
    const { mark, toolCall } = open;
    const steps = run.steps.slice(mark.steps);
    const [seen, ...stored] = await this.hideForLog(run, [{ type: 'tool_result', output: toolCall.result, error: toolCall.error }, ...steps]);
    const local: Record<string, any> = {};
    for (const [name, value] of Object.entries(locals)) {
      const before = mark.locals[name];
      if (Array.isArray(value)) {
        const added = value.slice(before as number);
        if (added.length) local[name] = added;
      } else if (value !== before) {
        local[name] = value ?? null;
      }
    }
    return journal.recordFinished({
      callIndex: open.callIndex,
      tool: open.tool,
      call: {
        ...(seen?.output !== undefined ? { result: seen.output } : {}),
        ...(seen?.error !== undefined ? { error: seen.error } : {}),
        ...(toolCall.executionTime !== undefined ? { executionTime: toolCall.executionTime } : {}),
        ...(toolCall.cached !== undefined ? { cached: toolCall.cached } : {}),
      },
      steps: stored,
      cost: (run.totalCost ?? 0) - mark.cost,
      costs: subtractCosts(costsOf(run), mark.costs),
      tokens: (run.totalTokens ?? 0) - mark.tokens,
      toolCalls: (run.toolCallCount ?? 0) - mark.toolCalls,
      ...(run.workingMemory !== mark.workingMemory ? { workingMemory: run.workingMemory ?? null } : {}),
      ...(run.metadata !== mark.metadata ? { metadata: run.metadata ?? null } : {}),
      local,
    });
  }

  /**
   * A call an earlier attempt of this step made, played back from its
   * `tool_finished` instead of being made again: its result on the call,
   * its steps on the run, its totals added, working memory and metadata as
   * it left them. Returns what it left for the rest of the step.
   */
  private replayCall(run: AgentRun, toolCall: { result?: any; error?: string; executionTime?: number; cached?: boolean }, made: CallFinished): Record<string, any> {
    toolCall.result = made.call?.result;
    toolCall.error = made.call?.error;
    toolCall.executionTime = made.call?.executionTime;
    toolCall.cached = made.call?.cached;
    if (Array.isArray(made.steps)) run.steps.push(...made.steps);
    // What the call spent, per currency, as the log has it (an older entry carries only its USD figure).
    addSpend(run, { cost: Number(made.cost) || 0, costs: made.costs ?? null });
    run.totalTokens = (run.totalTokens ?? 0) + (Number(made.tokens) || 0);
    run.toolCallCount = (run.toolCallCount ?? 0) + (Number(made.toolCalls) || 0);
    if ('workingMemory' in made) run.workingMemory = made.workingMemory;
    if ('metadata' in made) run.metadata = made.metadata;
    return made.local ?? {};
  }

  /** Steps as the log may hold them: capped, personal data hidden (as stepsForPersist stores them). */
  /**
   * Personal data hidden under the run's organization's filter, for the
   * arguments and result previews tool events carry (tool-event-details.ts).
   */
  private toolEventHide(run: AgentRun): HideValues {
    return async (values) => {
      const executor = this.s.toolExecutorService;
      if (!executor?.hidePersonalData) return values;
      return executor.hidePersonalData(values, { organizationId: run.organizationId, userId: run.userId ?? undefined });
    };
  }

  private async hideForLog(run: AgentRun, steps: any[]): Promise<any[]> {
    const bounded = this.boundStepsForPersist(steps as AgentRun['steps']);
    return this.s.tracePrivacy ? this.s.tracePrivacy.hideSteps(bounded, run.organizationId, run.userId) : bounded;
  }

  /**
   * Whether the assistant message carrying these tool calls is already in
   * the conversation: a resumed step saved before its worker stopped.
   */
  private async toolCallMessageSaved(run: AgentRun, toolCalls: Array<{ id: string }>): Promise<boolean> {
    const first = toolCalls[0]?.id;
    if (!first || !run.conversationId) return false;
    const saved = await this.s.messageRepository.find({
      where: { conversationId: run.conversationId, runId: run.id, type: MessageType.TOOL_CALL } as any,
      order: { createdAt: 'DESC' } as any,
      take: 5,
    });
    return saved.some((m: Message) => Array.isArray(m.toolCalls) && m.toolCalls.some((c: any) => c?.id === first));
  }

  /**
   * Run the autonomous verify panel against a candidate final answer. Returns
   * the merged panel result, or null when verify is not configured/enabled or
   * has no checkers (so the caller completes normally). Aggregate checker
   * cost/tokens are added to the run here so the caller doesn't double-count.
   */
  /**
   * Tier 2 routing: after a verifier rejection, move the revision to the
   * next candidate of the route when the policy allows it. Working memory
   * carries the adjusted policy and the escalation count; the next step
   * reads it in place of the agent's own policy. No policy, flag off, or
   * budget spent means the revision stays on the same model.
   */
  escalateRouteOnVerifyFail(run: AgentRun, agent: Agent, verifyPanel: { passed: boolean; failures?: any[] }, llmResponse: { routing?: { attempt?: number } } | undefined): void {
    const activePolicy: RoutingPolicy | undefined = run.workingMemory?.routing ?? agent.modelConfig?.routing;
    const escalation = decideEscalation(activePolicy, verifyPanel, {
      attempt: planPosition(llmResponse?.routing?.attempt, activePolicy),
      escalations: run.workingMemory?.routeEscalations ?? 0,
    });
    if (escalation.action !== 'escalate' || !activePolicy) return;
    run.workingMemory = {
      ...(run.workingMemory || {}),
      routing: nextRoutingPolicy(activePolicy, escalation),
      routeEscalations: (run.workingMemory?.routeEscalations ?? 0) + 1,
    };
    this.s.emitEvent(run.id, 'route.escalated', { step: run.currentStep, reason: escalation.reason, nextAttempt: escalation.nextAttempt });
  }

  private async runAutonomousVerify(
    run: AgentRun,
    agent: Agent,
    finalContent: string,
  ): Promise<VerifyPanelResult | null> {
    if (!this.hasFinalOutputVerification(agent, finalContent)) return null;
    const cfg = agent.agentConfig!.verify!;
    // The checker judges the answer against what the run was asked, what
    // its tools returned and the agent's own rules.
    const check = await this.prepareCheck(run, agent, cfg.checkers!, finalContent, cfg.spec);
    const panel = await this.verifier.runPanel(
      {
        target: finalContent, spec: cfg.spec, checkers: check.checkers, policy: cfg.policy, evidence: check.evidence, rules: check.rules,
        // What the code checks read besides: the tool results whole, and for a skip claim the agent's earlier answers.
        ...(check.earlier ? { earlier: check.earlier } : {}),
        ...(check.toolResults ? { toolResults: check.toolResults } : {}),
      },
      run.organizationId,
      principalOfRun(run),
    );
    addSpend(run, panel);
    run.totalTokens += panel.tokens;
    // The check's spend is a line of "Cost by role", like a strategy's checker.
    chargeRole(run, ANSWER_CHECK_ROLE, panel, panel.tokens);
    return panel;
  }

  /**
   * What a checker panel is given to judge this run's answer:
   * - the evidence (runEvidence): the request and the tool results the
   *   model that wrote the answer read, whole, from the run's conversation
   *   (the stored steps for a run without one), shortened only when it
   *   would not fit the smallest context window among the checkers (a
   *   model card's context length, or the minimum a routed checker's
   *   policy demands; unknown windows get the default budget);
   * - the agent's own instructions, the standard the answer is held to;
   * - each checker with the output budget its model card allows
   *   (checkerOutputLimit), unless the checker sets its own;
   * - when the answer says it skipped items as already reported, what this
   *   agent's earlier runs answered (earlierAnswersOf), to check that claim.
   */
  async prepareCheck(
    run: AgentRun,
    agent: Pick<Agent, 'instructions'> | null | undefined,
    checkers: CheckerConfig[],
    target: string,
    spec?: string,
  ): Promise<{ evidence: string; rules: string; checkers: CheckerConfig[]; earlier?: string[]; toolResults?: RunToolResult[] }> {
    const rules = (agent?.instructions ?? '').trim();
    const cards = await this.checkerCards(run, checkers ?? []);
    const windows: number[] = [];
    (checkers ?? []).forEach((checker, i) => {
      if (checker?.routing) {
        if (typeof checker.routing.minContextLength === 'number' && checker.routing.minContextLength > 0) windows.push(checker.routing.minContextLength);
        return;
      }
      const contextLength = cards[i]?.contextLength;
      if (contextLength && contextLength > 0) windows.push(contextLength);
    });
    const window = windows.length ? Math.min(...windows) : null;
    const toolResults = await this.toolResultsOfRun(run);
    const evidence = runEvidence(run as any, {
      budgetChars: evidenceBudget(window, (target?.length ?? 0) + (spec?.length ?? 0) + rules.length),
      toolResults,
    });
    const sized = (checkers ?? []).map((checker, i) =>
      checker && !(checker.maxTokens && checker.maxTokens > 0) ? { ...checker, maxTokens: checkerOutputLimit(cards[i]?.maxOutputTokens, cards[i]?.contextLength) } : checker,
    );
    // Read only where the agent's instructions forbid repeating earlier reports, or the answer says it skipped some.
    const earlier = speaksOfEarlierReports(target ?? '', rules) ? await this.earlierAnswersOf(run) : undefined;
    return { evidence, rules, checkers: sized, ...(earlier ? { earlier } : {}), ...(toolResults ? { toolResults } : {}) };
  }

  /**
   * What this agent's earlier completed runs answered, newest first: the
   * last EARLIER_ANSWERS_MAX of them, from the last EARLIER_ANSWERS_DAYS
   * days, outputs only; for a visitor's run, only that visitor's. The one
   * source of both the answer check's "reported before" and the list a run
   * is told to leave out (alreadyReportedFor). Undefined when they cannot
   * be read, so nothing is then checked against nothing.
   */
  async earlierAnswersOf(run: AgentRun): Promise<string[] | undefined> {
    if (!run.agentId || !this.s.runRepository) return undefined;
    try {
      const before = run.createdAt instanceof Date ? run.createdAt : new Date();
      const since = new Date(before.getTime() - EARLIER_ANSWERS_DAYS * 86_400_000);
      const rows = await this.s.runRepository.find({
        where: {
          agentId: run.agentId,
          organizationId: run.organizationId,
          status: AgentRunStatus.COMPLETED,
          createdAt: Between(since, before),
          id: Not(run.id),
          ...(run.endUserId ? { endUserId: run.endUserId } : {}),
        } as FindOptionsWhere<AgentRun>,
        select: { id: true, output: true, createdAt: true } as any,
        order: { createdAt: 'DESC' } as any,
        take: EARLIER_ANSWERS_MAX,
      });
      return rows
        .map((r: AgentRun) => (typeof r.output === 'string' ? r.output : r.output == null ? '' : JSON.stringify(r.output)))
        .filter((text: string) => text.trim().length > 0);
    } catch (err) {
      this.s.logger.warn(`Could not read the earlier answers of agent ${run.agentId} for the check of run ${run.id}: ${(err as Error)?.message}`);
      return undefined;
    }
  }

  /**
   * The "[ALREADY REPORTED — DO NOT LIST AGAIN]" section of this run's
   * prompt, kept on the run (`workingMemory.alreadyReported`) so every step
   * reads the same: the items the agent's earlier answers listed
   * (earlierReportedItems over earlierAnswersOf), exactly what the answer
   * check will hold this answer to. '' when there are none. The items
   * themselves are kept too (`alreadyReportedList`): each tool result is
   * marked with them before the model reads it (toolResultForModel).
   */
  async alreadyReportedFor(run: AgentRun): Promise<string> {
    const earlier = await this.earlierAnswersOf(run);
    const items = earlier ? earlierReportedItems(earlier) : [];
    const block = alreadyReportedBlock(items);
    run.workingMemory = { ...(run.workingMemory ?? {}), alreadyReported: block, alreadyReportedItems: items.length, alreadyReportedList: items };
    return block;
  }

  /**
   * A tool result as the run's model reads it: made readable and bounded
   * first (toolResultTextForModel: an encoded mail body as its text, no
   * larger than the step log keeps), then marked where the platform
   * can say what the answer check will hold the answer to: for an agent
   * told to leave out what it already reported, the items its earlier
   * answers listed (markAlreadyReported); for an agent with a rule for
   * which issues are problems, each issue's labels as a closed list and
   * whether the rule lets it in (markOutsideIssueRule); for a request that
   * names a window, whether each dated item is inside it
   * (markRequestWindow). The step keeps the result as the tool returned it.
   */
  toolResultForModel(run: AgentRun, content: string, now: Date = new Date()): string {
    let out = toolResultTextForModel(content);
    const items = run.workingMemory?.alreadyReportedList;
    if (Array.isArray(items) && items.length) out = markAlreadyReported(out, items).content;
    const labels = run.workingMemory?.issueRuleLabels;
    if (Array.isArray(labels)) out = markOutsideIssueRule(out, { labels: new Set<string>(labels) }).content;
    const input = run.input as unknown;
    const request = input && typeof input === 'object' && 'message' in (input as Record<string, unknown>) ? (input as Record<string, unknown>).message : input;
    if (typeof request === 'string' && request.trim()) out = markRequestWindow(out, requestWindow([request], now)).content;
    return out;
  }

  /** Each checker's model card (its context window and most output), or null when it has none. */
  private async checkerCards(run: AgentRun, checkers: CheckerConfig[]): Promise<Array<{ contextLength: number | null; maxOutputTokens: number | null } | null>> {
    return Promise.all(
      checkers.map(async (checker) => {
        if (checker?.routing || !checker?.providerId || !checker.model) return null;
        try {
          const card = await this.s.toolRepository.manager.getRepository(Model).findOne({
            where: { organizationId: run.organizationId, providerId: checker.providerId, vendorModelId: checker.model },
            select: { id: true, contextLength: true, maxOutputTokens: true },
          });
          return card ? { contextLength: card.contextLength ?? null, maxOutputTokens: card.maxOutputTokens ?? null } : null;
        } catch (err) {
          this.s.logger.warn(`No model card for the checker on run ${run.id}: ${(err as Error)?.message}`);
          return null;
        }
      }),
    );
  }

  /**
   * The run's tool results as its conversation holds them: whole, as the
   * model that wrote the answer read them (toolResultsFromMessages). Read
   * from the database, so a step resumed on another worker reads the same.
   * Undefined when the run has no conversation or no tool results in it.
   */
  private async toolResultsOfRun(run: AgentRun): Promise<RunToolResult[] | undefined> {
    if (!run.conversationId || !this.s.messageRepository) return undefined;
    try {
      const messages = await this.s.messageRepository.find({
        where: { conversationId: run.conversationId, runId: run.id } as any,
        order: { createdAt: 'ASC' } as any,
      });
      const results = toolResultsFromMessages(messages as any[]);
      return results.length ? results : undefined;
    } catch (err) {
      this.s.logger.warn(`Could not read the tool results of run ${run.id} for its checker: ${(err as Error)?.message}`);
      return undefined;
    }
  }

  private hasFinalOutputVerification(agent: Agent, finalContent: string): boolean {
    const cfg = agent.agentConfig?.verify;
    return !!(
      cfg?.enabled &&
      Array.isArray(cfg.checkers) &&
      cfg.checkers.length > 0 &&
      (cfg.triggers ?? ['on_final_output']).includes('on_final_output') &&
      finalContent.trim()
    );
  }

  /**
   * Advisory mid-run verification. Unlike the final-output gate (which can send
   * the answer back for revision), this reviews in-progress work on the
   * configured triggers (`every_n_steps`, `on_tool_result`) and, on failure,
   * injects a synthetic user note so the agent can course-correct on the next
   * step — it never ends or revises the run. Runs inside the current step,
   * before commitStep, so its cost and the synthetic message persist together.
   */
  private async maybeMidLoopVerify(
    run: AgentRun,
    agent: Agent,
    responseMessage: any,
    runId: string,
  ): Promise<void> {
    const cfg = agent.agentConfig?.verify;
    if (!cfg?.enabled || !Array.isArray(cfg.checkers) || cfg.checkers.length === 0) return;
    const triggers = cfg.triggers ?? ['on_final_output'];
    const everyN = cfg.everyNSteps ?? 5;

    const hadToolResults =
      Array.isArray(responseMessage?.toolCalls) &&
      responseMessage.toolCalls.some((tc: any) => tc.result !== undefined || tc.error);
    const fires =
      (triggers.includes('every_n_steps') && everyN > 0 && run.currentStep % everyN === 0) ||
      (triggers.includes('on_tool_result') && hadToolResults);
    if (!fires) return;

    // Target = this step's assistant content plus the tool results it produced.
    const toolSummary = (responseMessage?.toolCalls || [])
      .map((tc: any) => `${tc.name}: ${tc.error ? `ERROR ${tc.error}` : this.stringifyResult(tc.result)}`)
      .join('\n');
    const target = `Assistant: ${responseMessage?.content || ''}\n\nTool results:\n${toolSummary}`.trim();

    const panel = await this.verifier.runPanel(
      { target, spec: cfg.spec, checkers: cfg.checkers, policy: cfg.policy },
      run.organizationId,
      principalOfRun(run),
    );
    addSpend(run, panel);
    run.totalTokens += panel.tokens;
    chargeRole(run, ANSWER_CHECK_ROLE, panel, panel.tokens);

    run.steps.push({
      type: 'verify',
      role: ANSWER_CHECK_ROLE,
      input: { mode: 'mid_loop', policy: panel.policy, checkers: panel.checkers.length },
      output: { verdict: panel.verdict, advisory: true, failures: panel.failures, checkers: checkerVerdicts(panel), ...checkerNotesOf(panel) },
      cost: panel.cost,
      costs: spentCosts(panel),
      tokens: checkTokens(panel),
      timestamp: new Date().toISOString(),
    });

    if (!panel.passed) {
      const note =
        `Mid-run verification flagged issues with your progress so far:\n\n` +
        panel.failures
          .map((f, i) => `${i + 1}. ${f.rule}${f.evidence ? ` — ${f.evidence}` : ''}`)
          .join('\n') +
        `\n\nAccount for these as you continue; do not repeat them.`;
      if (run.conversationId) {
        const msg = Message.createUserMessage(run.conversationId, note);
        msg.runId = run.id;
        msg.metadata = {
          internal: true,
          internalPurpose: 'verification_advisory',
        };
        await this.s.messageRepository.save(msg);
      }
      this.s.emitEvent(runId, 'verify.advisory', { step: run.currentStep, failures: panel.failures });
    }
  }

  private stringifyResult(r: any): string {
    if (r === undefined || r === null) return '';
    const s = typeof r === 'string' ? r : JSON.stringify(r);
    return s.length > 500 ? `${s.slice(0, 500)}…` : s;
  }
}
