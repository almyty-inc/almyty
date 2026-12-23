import { Injectable, Logger, NotFoundException, BadRequestException, ServiceUnavailableException, Optional, Inject, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan, In } from 'typeorm';
import { EventEmitter } from 'events';

import { ApprovalRequest, ApprovalStatus } from '../../entities/approval-request.entity';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { writeRun } from '../agents/run-event-writer';
import { Agent } from '../../entities/agent.entity';
import { Tool } from '../../entities/tool.entity';
import { ApprovalPolicyApprovalRecord } from '../../entities/approval-policy-approval.entity';
import { AccessPolicyService } from '../../common/authorization/access-policy.service';
import { isUniqueViolation } from '../../common/utils/unique-violation';
import { OrganizationRole } from '../../entities/user-organization.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuditAction, AuditResource } from '../../entities/audit-log.entity';
import { assertManageable } from '../../common/authorization/read-rule';
import type { ExecutionPrincipal } from '../../common/authorization/execution-access.service';
import {
  ADVANCED_RBAC_HOOK,
  AdvancedRbacHook,
  APPROVAL_POLICY_HOOK,
  ApprovalPolicyApproval,
  ApprovalPolicyHook,
  ApprovalPolicyProgress,
  ApprovalPolicyRef,
} from '../../common/ee-hooks/ee-hooks';

export interface CreateApprovalInput {
  organizationId: string;
  teamId: string | null;
  /** The run that paused; null for a held tool call from a caller that cannot pause. */
  runId: string | null;
  /** The agent that asked; null for a held tool call no agent made. */
  agentId: string | null;
  /** A held tool call: the tool, and a fingerprint of the call's parameters. */
  toolId?: string | null;
  fingerprint?: string | null;
  toolCallId?: string | null;
  reason: string;
  payload?: Record<string, any> | null;
  ttlSeconds?: number;
  /** The principal of the run that asked; a gateway run narrows the request's scope. */
  principal?: ExecutionPrincipal | null;
}

export interface ApprovalDecision {
  decidedBy: string;
  decisionReason?: string;
  /**
   * A rejection that also stops the run that asked. Without it a rejection
   * goes back to the agent as the call's result ("rejected by ...") and the
   * run carries on; only a person who means to end the run ends it.
   * Kept on the request as `payload._stopRun`.
   */
  stopRun?: boolean;
}

const DEFAULT_TTL_SECONDS = 24 * 60 * 60; // 24h
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60; // 7d
/** Why the requests of a cancelled run were closed, as reviewers read it. */
export const RUN_CANCELLED_REASON = 'run cancelled';

/**
 * HITL approval gate.
 *
 *   1. Agent calls built-in `request_approval(reason, payload?)` tool.
 *   2. Runtime calls ApprovalsService.create — this writes a row,
 *      flips the run to WAITING_APPROVAL, and emits 'approval.requested'.
 *   3. UI polls / subscribes to pending approvals; an authorized user
 *      calls approve(id, decision) or reject(id, decision).
 *   4. ApprovalsService emits 'approval.decided' with the row. The
 *      runtime listens and resumes the run with the decision as the
 *      call's result -- approved, or rejected with the reviewer's note, so
 *      the agent carries on without it. Only a rejection that asks to stop
 *      the run (`stopRun`) marks it CANCELLED.
 *
 * Cancelling a run closes its pending requests as 'cancelled' (closeForRun),
 * without a decision event: they leave the queue and nothing runs.
 *
 * Auto-expiry: a sweep flips pending rows past expiresAt to 'expired'
 * and treats them as rejections, on an interval started here.
 *
 * The sweep existed as a method with no caller at all, which made
 * `expiresAt` decorative: nobody approves, nothing flips the row,
 * 'approval.decided' never fires, and the run waits in WAITING_APPROVAL
 * forever -- the stuck-run reaper only looks at RUNNING, so nothing else
 * caught it either. An interval here rather than a BullMQ job because
 * that is the shape the sibling sweeps already use
 * (AgentRunReaperService, the workspace TTL sweep).
 */
/** How often pending approvals are checked against their expiresAt. */
const EXPIRY_SWEEP_INTERVAL_MS = 60_000;

@Injectable()
export class ApprovalsService extends EventEmitter implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ApprovalsService.name);
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    @InjectRepository(ApprovalRequest)
    private readonly approvals: Repository<ApprovalRequest>,
    @InjectRepository(AgentRun)
    private readonly runs: Repository<AgentRun>,
    // One row per collected approval, unique on (requestId, approverId) —
    // the authoritative record of who has approved a policy-governed
    // request, in place of an accumulator in the request's payload that
    // two concurrent reviewers wrote over each other.
    @InjectRepository(ApprovalPolicyApprovalRecord)
    private readonly policyApprovals: Repository<ApprovalPolicyApprovalRecord>,
    private readonly accessPolicy: AccessPolicyService,
    // EE hook (approval_policy): multi-step / quorum policies. Absent in
    // the community build — @Optional() resolves to undefined and the
    // single-gate flow below is untouched.
    @Optional()
    @Inject(APPROVAL_POLICY_HOOK)
    private readonly approvalPolicyHook?: ApprovalPolicyHook,
    // Notification pipeline (NotificationsModule is @Global). @Optional()
    // so community/unit-test instantiations without the module keep
    // working — emission is skipped when absent. This deliberately adds
    // no module import edge (the cycle-safe pattern used for EE hooks).
    @Optional()
    private readonly notifications?: NotificationsService,
    // EE hook (advanced_rbac): custom role names, so a policy step whose
    // approver role is a custom role ("finance") matches its holders.
    @Optional()
    @Inject(ADVANCED_RBAC_HOOK)
    private readonly rbacHook?: AdvancedRbacHook,
    // The organization's audit trail (AuditLogModule is @Global):
    // decisions were missing from it.
    @Optional()
    private readonly auditLog?: AuditLogService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      this.sweepExpired().catch((err) => {
        this.logger.warn(`Approval expiry sweep failed: ${err.message}`);
      });
    }, EXPIRY_SWEEP_INTERVAL_MS);
    // Don't hold the event loop open for it, matching the other sweeps.
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  /**
   * Create an approval gate. Idempotent on (runId, toolCallId): a
   * second call with the same pair returns the existing row rather
   * than creating a duplicate.
   *
   * EE (approval_policy): when the optional policy hook resolves a
   * governing policy for this request, its reference is recorded under
   * the reserved `payload._policy` key so the decide path can enforce
   * the policy's steps/quorum. No policy (or no hook) → OSS single gate.
   */
  async create(input: CreateApprovalInput): Promise<ApprovalRequest> {
    if (input.toolCallId && input.runId) {
      const existing = await this.approvals.findOne({
        where: { runId: input.runId, toolCallId: input.toolCallId },
      });
      if (existing) return existing;
    }

    const scope = await this.scopeOfRequestingAgent(input);
    const policy = await this.resolveGoverningPolicy(input, scope.teamId ?? null);
    // The policy's steps as they stand before anyone approved, so the
    // Approvals page can say "Step 1 of 2: waiting for finance" from the
    // start, not only after the first approval.
    const initialProgress = policy ? await this.initialPolicyProgress(input.organizationId, policy.id) : null;

    const ttl = Math.min(input.ttlSeconds ?? DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS);
    const expiresAt = new Date(Date.now() + ttl * 1000);
    const row = this.approvals.create({
      organizationId: input.organizationId,
      ...scope,
      runId: input.runId ?? null,
      agentId: input.agentId ?? null,
      toolId: input.toolId ?? null,
      fingerprint: input.fingerprint ?? null,
      toolCallId: input.toolCallId ?? null,
      reason: input.reason,
      payload: policy
        ? {
            ...(input.payload ?? {}),
            _policy: {
              policyId: policy.id,
              policyName: policy.name,
              approvals: [],
              ...(initialProgress ? { progress: initialProgress } : {}),
            },
          }
        : input.payload ?? null,
      status: 'pending' as ApprovalStatus,
      expiresAt,
    } as Partial<ApprovalRequest>);
    // `approval_requests_run_toolcall_uq` is the guard that makes this
    // idempotent: a stalled `next-step` job redelivered alongside the
    // original used to produce two gates for one tool call and two
    // approval notifications. Losing the insert race is an answer, not a
    // failure — the winner already paused the run, emitted and notified
    // — so return their row rather than surfacing a 500 on a request the
    // caller is entitled to make.
    let saved: ApprovalRequest;
    try {
      saved = await this.approvals.save(row);
    } catch (err: any) {
      if (!isUniqueViolation(err) || !input.toolCallId) throw err;
      const raced = await this.approvals.findOne({
        where: { runId: input.runId, toolCallId: input.toolCallId },
      });
      if (!raced) throw err;
      return raced;
    }

    // Pause the run; a held tool call has none to pause. On the run's log:
    // the pause, and for request_approval (whose request is the run itself)
    // the request by id. A held call, a change set or a write whose outcome
    // was lost is announced by the step that holds it, from its working
    // memory, with the call's detail.
    if (input.runId) {
      const payload = (saved.payload ?? {}) as Record<string, any>;
      const ownRequest = !payload._gate && payload.kind !== 'change_set' && payload.kind !== 'unknown_outcome';
      await writeRun(
        this.runs,
        { id: input.runId },
        { status: AgentRunStatus.WAITING_APPROVAL },
        ownRequest
          ? [{ type: 'approval_requested', step: null, payload: { approvalId: saved.id, kind: 'run', toolCallId: saved.toolCallId ?? null } }]
          : [],
      );
    }

    this.emit('approval.requested', saved);
    this.notifyPending(saved).catch(() => {});
    return saved;
  }

  async approve(
    id: string,
    decision: ApprovalDecision,
    caller: { id: string },
    organizationId: string,
  ): Promise<ApprovalRequest> {
    return this.decide(id, 'approved', decision, caller, organizationId);
  }

  async reject(
    id: string,
    decision: ApprovalDecision,
    caller: { id: string },
    organizationId: string,
  ): Promise<ApprovalRequest> {
    return this.decide(id, 'rejected', decision, caller, organizationId);
  }

  private async decide(
    id: string,
    next: ApprovalStatus,
    decision: ApprovalDecision,
    caller: { id: string },
    organizationId: string,
  ): Promise<ApprovalRequest> {
    // Scoped, like findOne() below. The controller resolved the caller's
    // organization and then dropped it here, so the row was fetched by id
    // alone: AccessPolicyService refused the decision itself, but the
    // 'approval already <status>' branch ran BEFORE that check and
    // answered for another tenant's request -- an existence-and-outcome
    // oracle on any approval id in the install.
    const row = await this.approvals.findOne({ where: { id, organizationId } });
    if (!row) throw new NotFoundException('approval request not found');

    // One the caller may not even see (another member's private request,
    // another team's) is not found; one they see but may not decide, 403.
    await assertManageable(this.accessPolicy, caller.id, row, 'approval request');

    if (row.status !== 'pending') {
      throw new BadRequestException(`approval already ${row.status}`);
    }

    // EE (approval_policy): a policy-governed request only flips to
    // approved once its steps/quorum are satisfied. A rejection is always
    // immediate (a single rejection kills the request, as in OSS).
    if (next === 'approved') {
      const stillPending = await this.applyPolicyProgress(row, caller);
      if (stillPending) {
        // One step of a multi-step sign-off: on the trail too.
        this.auditDecision(stillPending, 'step_approved', caller.id, decision.decisionReason);
        return stillPending;
      }
    }

    // The flip IS the guard.
    //
    // The pending check above happens several awaits before this write
    // (canAccess, and applyPolicyProgress which writes), and a
    // multi-reviewer queue is the designed use case -- so two reviewers
    // acting at once both read 'pending'. One approved, saved, and
    // emitted, which resumed the run and executed the gated tool call;
    // the other then wrote 'rejected' over it. The row ended up
    // rejected on a request whose action had already run, the initiator
    // got two contradictory notifications, and the human-in-the-loop
    // gate was defeated. Only the writer who actually moved the row off
    // 'pending' emits.
    const decidedAt = new Date();
    // A rejection that stops the run says so on the request itself, so
    // whoever reads it later (the runtime, the run's log) knows.
    const stopRun = next === 'rejected' && decision.stopRun === true;
    const payload = stopRun ? { ...(row.payload ?? {}), _stopRun: true } : row.payload;
    const claim = await this.approvals
      .createQueryBuilder()
      .update()
      .set({
        status: next,
        decidedBy: decision.decidedBy,
        decidedAt,
        decisionReason: decision.decisionReason ?? null,
        ...(stopRun ? { payload: payload as any } : {}),
      })
      .where('id = :id', { id: row.id })
      .andWhere('status = :pending', { pending: 'pending' })
      .execute();

    if (!claim.affected) {
      const current = await this.approvals.findOne({ where: { id: row.id } });
      throw new BadRequestException(`approval already ${current?.status ?? 'decided'}`);
    }

    row.status = next;
    row.decidedBy = decision.decidedBy;
    row.decidedAt = decidedAt;
    row.decisionReason = decision.decisionReason ?? null;
    row.payload = payload;
    const saved = row;

    this.emit('approval.decided', saved);
    this.notifyDecided(saved).catch(() => {});
    this.auditDecision(saved, next, caller.id, decision.decisionReason);
    return saved;
  }

  /**
   * An approval decision on the organization's audit trail (and its SIEM
   * streams): who decided, what, on which request, with their note.
   * Fire and forget: AuditLogService.log never throws.
   */
  private auditDecision(row: ApprovalRequest, status: string, userId: string | null, note?: string | null): void {
    void this.auditLog?.log({
      organizationId: row.organizationId,
      userId: userId ?? undefined,
      action: AuditAction.APPROVAL_DECIDED,
      resourceType: AuditResource.APPROVAL,
      resourceId: row.id,
      resourceName: row.reason?.slice(0, 200),
      status,
      details: {
        decision: status,
        note: note ?? null,
        runId: row.runId ?? null,
        agentId: row.agentId ?? null,
        toolId: row.toolId ?? null,
        policy: (row.payload as Record<string, any> | null)?._policy?.policyName ?? null,
        ...((row.payload as Record<string, any> | null)?._stopRun ? { stoppedRun: true } : {}),
      },
    });
  }

  /**
   * The request's scope, read from the agent that asked rather than taken
   * from the caller: a private agent's request is its owner's alone
   * (it carries what the agent is about to do, with the arguments), a team
   * agent's is its team's, anything else org-wide. The agent is read in
   * the request's organization; a private agent with no recorded owner
   * cannot ask on nobody's behalf.
   *
   * A run through a gateway narrows it to the gateway's scope: the run is
   * the gateway's publication, and its arguments are its callers'. An org
   * agent asking from a run through a team gateway is that team's to see
   * and decide (org owners and admins included, as for any team request);
   * from a gateway private to its owner, that owner's. Nobody decides for
   * a null user either way: deciding needs a caller who may manage the row.
   */
  private async scopeOfRequestingAgent(
    input: CreateApprovalInput,
  ): Promise<Pick<ApprovalRequest, 'visibility' | 'teamId' | 'ownerUserId'>> {
    // A held tool call no agent made: the scope of the gateway it came
    // through, else the organization's (owners and admins decide).
    if (!input.agentId) {
      const gateway = input.principal?.kind === 'gateway' ? input.principal : null;
      if (gateway?.visibility === 'private' && gateway.ownerUserId) {
        return { visibility: 'private', teamId: null, ownerUserId: gateway.ownerUserId };
      }
      if (gateway?.visibility === 'team' && gateway.teamId) return { visibility: 'team', teamId: gateway.teamId, ownerUserId: null };
      return { visibility: input.teamId ? 'team' : 'org', teamId: input.teamId, ownerUserId: null };
    }
    const agent = await this.approvals.manager.getRepository(Agent).findOne({
      where: { id: input.agentId, organizationId: input.organizationId },
      select: { id: true, visibility: true, createdBy: true },
    });
    if (agent?.visibility === 'private') {
      if (!agent.createdBy) throw new BadRequestException('a private agent with no owner cannot request approval');
      return { visibility: 'private', teamId: null, ownerUserId: agent.createdBy };
    }
    const gateway = input.principal?.kind === 'gateway' ? input.principal : null;
    if (gateway?.visibility === 'private' && gateway.ownerUserId) {
      return { visibility: 'private', teamId: null, ownerUserId: gateway.ownerUserId };
    }
    if (gateway?.visibility === 'team' && gateway.teamId) {
      return { visibility: 'team', teamId: gateway.teamId, ownerUserId: null };
    }
    return { visibility: input.teamId ? 'team' : 'org', teamId: input.teamId, ownerUserId: null };
  }

  /**
   * EE (approval_policy): resolve the policy governing a new request via
   * the optional hook. Best-effort — any hook failure degrades to the OSS
   * single-gate flow rather than blocking the run.
   */
  private async resolveGoverningPolicy(
    input: CreateApprovalInput,
    // The team the request is scoped to (scopeOfRequestingAgent), which a
    // gateway run may have narrowed from the agent's.
    teamId: string | null,
  ): Promise<ApprovalPolicyRef | null> {
    if (!this.approvalPolicyHook) return null;
    try {
      return await this.approvalPolicyHook.resolveForContext(input.organizationId, {
        reason: input.reason,
        agentId: input.agentId,
        runId: input.runId,
        toolCallId: input.toolCallId ?? null,
        // A held tool call names its tool, so a policy can match on
        // `toolName` as the docs describe.
        toolName: await this.toolNameOf(input),
        teamId,
        payload: input.payload ?? {},
        // Raised by an approval policy's amount rule at the tool call: that
        // policy governs it (ToolApprovalGateService).
        policyId: (input.payload as any)?._gate?.policyId ?? null,
      });
    } catch (err: any) {
      this.logger.warn(`approval policy resolution failed: ${err?.message ?? err}`);
      return null;
    }
  }

  /** The policy's progress with no approvals yet; null when it cannot be scored now. */
  private async initialPolicyProgress(organizationId: string, policyId: string): Promise<ApprovalPolicyProgress | null> {
    try {
      return (await this.approvalPolicyHook?.scoreProgress(organizationId, policyId, [])) ?? null;
    } catch (err: any) {
      this.logger.warn(`approval policy initial scoring failed: ${err?.message ?? err}`);
      return null;
    }
  }

  /** The held tool call's tool name, else what the payload says, else null. */
  private async toolNameOf(input: CreateApprovalInput): Promise<string | null> {
    if (input.toolId) {
      try {
        const tool = await this.approvals.manager.getRepository(Tool).findOne({
          where: { id: input.toolId, organizationId: input.organizationId },
          select: { id: true, name: true },
        });
        if (tool?.name) return tool.name;
      } catch {
        // Falls through to the payload.
      }
    }
    const fromPayload = (input.payload as Record<string, unknown> | null | undefined)?.toolName;
    return typeof fromPayload === 'string' ? fromPayload : null;
  }

  /**
   * EE (approval_policy): record the caller's approval against the
   * governing policy and score progress. Returns the saved (still
   * pending) row when the policy's steps/quorum are not yet satisfied —
   * the caller then skips the status flip. Returns null when the OSS
   * single-gate flip should proceed: no hook, no recorded policy, policy
   * gone / unlicensed (hook scores null), or the policy is satisfied.
   *
   * The collected approvals are rows in `approval_policy_approvals`, one
   * per approver, unique on (requestId, approverId) — not a list in the
   * request's payload. A list meant every reviewer read it, appended
   * itself and wrote the whole thing back, and two reviewers acting at
   * once (the designed use case for a quorum) each wrote over the
   * other: on a 3-of-N gate holding [A], B wrote [A,B] and C, loaded
   * before B committed, wrote [A,C]. B's approval was gone, so either
   * the quorum never completed and a properly approved request expired
   * denied, or the erased approver dropped out of the repeat-approver
   * guard and one human satisfied a 3-of-3 twice over. An INSERT per
   * approval cannot overwrite anyone, and the index — not a list
   * lookup — is what refuses a second approval from the same person.
   */
  private async applyPolicyProgress(
    row: ApprovalRequest,
    caller: { id: string },
  ): Promise<ApprovalRequest | null> {
    const state = (row.payload as Record<string, any> | null)?._policy;
    if (!this.approvalPolicyHook || !state?.policyId) return null;

    const roles = await this.resolveApproverRoles(caller.id, row);

    // The INSERT is the guard. A repeat approver is rejected by the
    // unique index, which holds no matter how many reviewers are in
    // flight, rather than by a read of a list that a concurrent write
    // can erase.
    try {
      await this.policyApprovals.insert({
        requestId: row.id,
        organizationId: row.organizationId,
        approverId: caller.id,
        roles,
      });
    } catch (err: any) {
      // A unique violation here is the index saying this person has
      // already approved.
      if (isUniqueViolation(err)) {
        throw new BadRequestException('caller has already approved this request');
      }
      throw err;
    }

    const collected = await this.collectPolicyApprovals(row);

    // A scorer that THREW is not a scorer that said "no policy".
    //
    // Both used to end here as `progress === null`, and null falls back
    // to the OSS single gate -- so one transient error turned a
    // configured 3-of-5 or multi-step gate into a single approver, and
    // the gated tool call ran. That is the one outcome a human-in-the-
    // loop control must never produce by accident. The request stays
    // pending instead, and the caller is told to try again.
    let progress: ApprovalPolicyProgress | null;
    try {
      progress = await this.approvalPolicyHook.scoreProgress(
        row.organizationId,
        state.policyId,
        collected,
      );
    } catch (err: any) {
      this.logger.error(`approval policy scoring failed: ${err?.message ?? err}`);
      throw new ServiceUnavailableException({
        success: false,
        code: 'APPROVAL_POLICY_UNAVAILABLE',
        message:
          'This request is governed by an approval policy that could not be evaluated just now. It is still pending -- try again.',
      });
    }

    // A genuine null -- unlicensed, or the policy was deleted -- is the
    // designed degradation to the OSS single gate.
    if (!progress) return null;

    row.payload = {
      ...(row.payload ?? {}),
      _policy: { ...state, approvals: collected, progress },
    };
    if (progress.satisfied) return null;

    // Only the payload column, and only the derived snapshot in it: the
    // authoritative approvals are the rows, so a concurrent reviewer
    // writing their own snapshot a moment later costs nothing and is
    // recomputed on the next decision. A save() of the whole entity
    // here would additionally write this reviewer's stale `status` and
    // `decidedBy` back over whatever the CAS'd flip below committed.
    await this.approvals.update({ id: row.id }, { payload: row.payload });
    this.emit('approval.progress', row);
    return row;
  }

  /**
   * Every approval collected for a request, oldest first.
   *
   * Reads the rows, and folds in anything a request still carries in
   * `payload._policy.approvals` so a row written that way is still
   * counted. Deduped by approverId with the row winning, because the
   * row is the one the unique index protects.
   */
  private async collectPolicyApprovals(
    row: ApprovalRequest,
  ): Promise<ApprovalPolicyApproval[]> {
    const rows = await this.policyApprovals.find({
      where: { requestId: row.id },
      order: { createdAt: 'ASC' },
    });
    const byApprover = new Map<string, ApprovalPolicyApproval>();
    const inPayload = (row.payload as Record<string, any> | null)?._policy?.approvals;
    if (Array.isArray(inPayload)) {
      for (const entry of inPayload) {
        if (entry?.approverId) {
          byApprover.set(entry.approverId, {
            approverId: entry.approverId,
            roles: Array.isArray(entry.roles) ? entry.roles : [],
          });
        }
      }
    }
    for (const record of rows) {
      byApprover.set(record.approverId, {
        approverId: record.approverId,
        roles: Array.isArray(record.roles) ? record.roles : [],
      });
    }
    return [...byApprover.values()];
  }

  /**
   * Role names used to match a policy step's `approverRole`: the caller's
   * org role ('owner' | 'admin' | 'member' | 'viewer'), their active
   * custom roles by name (EE advanced_rbac), and, when the request is
   * team-scoped, 'team_lead' / 'team_member'.
   */
  private async resolveApproverRoles(
    userId: string,
    row: ApprovalRequest,
  ): Promise<string[]> {
    const roles: string[] = [];
    try {
      const orgRole = await this.accessPolicy.getOrgRole(userId, row.organizationId);
      if (orgRole) roles.push(orgRole);
      if (row.teamId) {
        const memberships = await this.accessPolicy.getTeamMemberships(
          userId,
          row.organizationId,
        );
        const teamRole = memberships.get(row.teamId);
        if (teamRole) roles.push(`team_${teamRole}`);
      }
    } catch (err: any) {
      this.logger.warn(`approver role resolution failed: ${err?.message ?? err}`);
    }
    if (this.rbacHook?.roleNames) {
      try {
        for (const name of await this.rbacHook.roleNames(row.organizationId, userId)) {
          if (!roles.includes(name)) roles.push(name);
        }
      } catch (err: any) {
        this.logger.warn(`custom role resolution failed: ${err?.message ?? err}`);
      }
    }
    return roles;
  }

  /**
   * Whether the caller could decide this request in Approvals: it is still
   * pending, they can see it and they may manage it. The same rule decide()
   * enforces, as a yes or no, for a surface that offers the decision
   * somewhere else (MCP input_required, owner decision 6). Anyone else is
   * told the request is waiting, and it is decided in Approvals.
   */
  async canDecide(row: ApprovalRequest, caller: { id: string } | null | undefined): Promise<boolean> {
    if (!caller?.id || row.status !== 'pending') return false;
    try {
      await assertManageable(this.accessPolicy, caller.id, row, 'approval request');
      return true;
    } catch {
      return false;
    }
  }

  /** One request by id in an organization, without a caller check (the caller checks with canDecide). */
  async findInOrganization(id: string, organizationId: string): Promise<ApprovalRequest | null> {
    return this.approvals.findOne({ where: { id, organizationId } });
  }

  async findOne(id: string, caller: { id: string }, organizationId: string): Promise<ApprovalRequest> {
    const row = await this.approvals.findOne({ where: { id, organizationId } });
    if (!row) throw new NotFoundException('approval request not found');
    const can = await this.accessPolicy.canAccess(caller, row, 'read');
    // A request the caller may not see reads like one that does not exist.
    if (!can.allowed) throw new NotFoundException('approval request not found');
    return row;
  }

  /**
   * The pending requests the caller may see, each with the name of the
   * agent that asked (`agentName`), so the page can say who is waiting
   * rather than an id. null when that agent has since been deleted.
   * A held tool call also carries the tool's parameter schema
   * (`parameterSchema`), so the page can label its arguments with the
   * tool's own parameter titles.
   */
  async listPending(args: { organizationId: string; caller: { id: string } }): Promise<
    Array<ApprovalRequest & { agentName: string | null; parameterSchema: Record<string, any> | null }>
  > {
    const qb = this.approvals
      .createQueryBuilder('a')
      .where('a.status = :status', { status: 'pending' });
    await this.accessPolicy.applyListFilter(qb, args.caller, args.organizationId, 'a', { ownerColumn: 'ownerUserId' });
    const rows = await qb.orderBy('a."createdAt"', 'DESC').take(200).getMany();
    const agentIds = [...new Set(rows.map((r) => r.agentId).filter(Boolean))];
    const agents = agentIds.length
      ? await this.approvals.manager.getRepository(Agent).find({
          where: { id: In(agentIds), organizationId: args.organizationId },
          select: { id: true, name: true },
        })
      : [];
    const names = new Map(agents.map((a) => [a.id, a.name]));
    // A run's held call names its tool in the payload; a held call without a run on the row.
    const toolIdOf = (r: ApprovalRequest): string | null => r.toolId ?? (r.payload as any)?._gate?.toolId ?? null;
    const toolIds = [...new Set(rows.map(toolIdOf).filter((id): id is string => typeof id === 'string'))];
    const tools = toolIds.length
      ? await this.approvals.manager.getRepository(Tool).find({
          where: { id: In(toolIds), organizationId: args.organizationId },
          select: { id: true, parameters: true },
        })
      : [];
    const schemas = new Map(tools.map((t) => [t.id, t.parameters ?? null]));
    return rows.map((r) =>
      Object.assign(r, {
        agentName: names.get(r.agentId) ?? null,
        parameterSchema: schemas.get(toolIdOf(r) ?? '') ?? null,
      }),
    );
  }

  async listForRun(runId: string): Promise<ApprovalRequest[]> {
    return this.approvals.find({
      where: { runId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Sweep pending rows past expiresAt. Returns the count flipped.
   * Each flipped row emits 'approval.decided' with status='expired'
   * so the runtime can terminate the corresponding run.
   */
  async sweepExpired(now = new Date()): Promise<number> {
    const expired = await this.approvals.find({
      where: { status: 'pending', expiresAt: LessThan(now) },
    });
    let flipped = 0;
    for (const row of expired) {
      // Same conditional flip as decide(): this sweep could otherwise
      // stamp 'expired' and emit over a request that was approved and
      // resumed a moment earlier.
      const claim = await this.approvals
        .createQueryBuilder()
        .update()
        .set({ status: 'expired', decidedAt: now, decisionReason: 'approval expired' })
        .where('id = :id', { id: row.id })
        .andWhere('status = :pending', { pending: 'pending' })
        .execute();
      if (!claim.affected) continue;

      row.status = 'expired';
      row.decidedAt = now;
      row.decisionReason = 'approval expired';
      flipped++;
      this.emit('approval.decided', row);
      this.auditDecision(row, 'expired', null, 'approval expired');
      this.notifyDecided(row).catch(() => {});
    }
    return flipped;
  }

  /**
   * Close the still-pending requests of a run that was cancelled, so they
   * leave the queue instead of waiting there for their expiry: a decision
   * on them would mean nothing (the approval.decided handler ignores a run
   * that no longer waits), yet reviewers kept seeing them as open.
   *
   * Closed as 'cancelled' with `reason`, by nobody (decidedBy stays null;
   * the canceller is on the audit row). Same conditional flip as decide()
   * and the sweep, so a request approved a moment earlier keeps its
   * decision. Deliberately NOT an 'approval.decided' event: no listener has
   * anything to do for a cancelled run, and none may run a held call or
   * resume the run on it. Returns the rows closed.
   */
  async closeForRun(
    runId: string,
    organizationId: string,
    closedBy: string | null = null,
    reason: string = RUN_CANCELLED_REASON,
  ): Promise<ApprovalRequest[]> {
    const rows = await this.approvals.find({ where: { runId, organizationId, status: 'pending' } });
    return this.closeRows(rows, closedBy, reason);
  }

  /**
   * closeForRun for requests a run waits on without carrying its runId (a
   * workflow run's change sets and held calls), by id within the org.
   */
  async closeRequests(
    ids: string[],
    organizationId: string,
    closedBy: string | null = null,
    reason: string = RUN_CANCELLED_REASON,
  ): Promise<ApprovalRequest[]> {
    if (!ids.length) return [];
    const rows = await this.approvals.find({ where: { id: In(ids), organizationId, status: 'pending' } });
    return this.closeRows(rows, closedBy, reason);
  }

  private async closeRows(rows: ApprovalRequest[], closedBy: string | null, reason: string): Promise<ApprovalRequest[]> {
    const closed: ApprovalRequest[] = [];
    const now = new Date();
    for (const row of rows) {
      const claim = await this.approvals
        .createQueryBuilder()
        .update()
        .set({ status: 'cancelled', decidedBy: null, decidedAt: now, decisionReason: reason })
        .where('id = :id', { id: row.id })
        .andWhere('status = :pending', { pending: 'pending' })
        .execute();
      if (!claim.affected) continue;
      row.status = 'cancelled';
      row.decidedBy = null;
      row.decidedAt = now;
      row.decisionReason = reason;
      closed.push(row);
      this.auditDecision(row, 'cancelled', closedBy, reason);
    }
    return closed;
  }

  // ── Notifications (best-effort, fire-and-forget) ─────────────────

  /**
   * approval.pending — notify the users who can decide: org
   * owners/admins plus, for team-scoped requests, the team's LEAD(s)
   * (mirrors the RBAC rule documented on ApprovalRequest).
   */
  private async notifyPending(row: ApprovalRequest): Promise<void> {
    if (!this.notifications) return;
    const baseUrl = process.env.FRONTEND_URL || 'https://app.staging.almyty.com';
    await this.notifications.emit({
      type: 'approval.pending',
      organizationId: row.organizationId,
      // A private agent's request is its owner's alone; anything else goes
      // to the org owners/admins and, for a team request, the team leads.
      ...(row.visibility === 'private'
        ? { userIds: row.ownerUserId ? [row.ownerUserId] : [] }
        : {
            roleTarget: {
              orgRoles: [OrganizationRole.OWNER, OrganizationRole.ADMIN],
              teamLeadOfTeamId: row.teamId,
            },
          }),
      title: 'Approval requested',
      body: row.reason,
      link: `/approvals/${row.id}`,
      email: {
        template: 'approval.pending',
        params: {
          reason: row.reason,
          approvalUrl: `${baseUrl}/approvals/${row.id}`,
        },
      },
    });
  }

  /**
   * approval.decided — notify the run's initiator (skipping them when
   * they decided their own request). Also fires for sweep expiry.
   */
  private async notifyDecided(row: ApprovalRequest): Promise<void> {
    if (!this.notifications) return;
    // A held tool call has no run; whoever made the call asked (payload._gate).
    const run = row.runId ? await this.runs.findOne({ where: { id: row.runId } }) : null;
    const initiatorId = run?.userId ?? (row.payload as any)?._gate?.call?.userId ?? null;
    if (!initiatorId || initiatorId === row.decidedBy) return;
    const baseUrl = process.env.FRONTEND_URL || 'https://app.staging.almyty.com';
    const outcome = row.status === 'approved' ? 'approved' : row.status === 'expired' ? 'expired' : 'rejected';
    await this.notifications.emit({
      type: 'approval.decided',
      organizationId: row.organizationId,
      userIds: [initiatorId],
      title: `Approval ${outcome}`,
      body: row.decisionReason || row.reason,
      link: `/approvals/${row.id}`,
      email: {
        template: 'approval.decided',
        params: {
          status: row.status,
          decisionReason: row.decisionReason,
          runUrl: `${baseUrl}/approvals/${row.id}`,
        },
      },
    });
  }
}
