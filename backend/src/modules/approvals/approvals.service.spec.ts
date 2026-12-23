import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ApprovalsService } from './approvals.service';
import { AgentRunStatus } from '../../entities/agent-run.entity';
import { FakePolicyApprovalsRepo } from './__tests__/fake-policy-approvals';
import { fakeApprovalsRepo } from './__tests__/approvals-repo.fixture';
import { expectRunProjectionsHold, runsWithEvents } from '../../test/fake-run-events';

class FakePolicy {
  decision: { allowed: boolean; reason: string } = { allowed: true, reason: 'ok' };
  /** Per action when set; otherwise `decision` answers every action. */
  byAction: Record<string, { allowed: boolean; reason: string }> = {};
  async canAccess(_user: unknown, _row: unknown, action: string) { return this.byAction[action] ?? this.decision; }
  async applyListFilter() { return { bypass: true, teamIds: [] }; }
}

function makeService() {
  const approvals = fakeApprovalsRepo();
  const runs = runsWithEvents([
    { id: 'r1', agentId: 'a1', status: AgentRunStatus.RUNNING },
    { id: 'r-sibling', agentId: 'a1', status: AgentRunStatus.RUNNING },
  ]);
  const policy = new FakePolicy();
  const policyApprovals = new FakePolicyApprovalsRepo();
  const svc = new ApprovalsService(
    approvals as any,
    runs as any,
    policyApprovals as any,
    policy as any,
  );
  return { svc, approvals, runs, policy, policyApprovals };
}

// Durable runs step 2: every run write in this file folds into its row.
expectRunProjectionsHold();

describe('ApprovalsService', () => {
  describe('create', () => {
    it('writes a row, pauses the run, emits approval.requested', async () => {
      const { svc, runs, approvals } = makeService();
      const events: any[] = [];
      svc.on('approval.requested', (a) => events.push(a));
      const row = await svc.create({
        organizationId: 'org-1',
        teamId: null,
        runId: 'r1',
        agentId: 'a1',
        toolCallId: 'tc-1',
        reason: 'about to send a non-reversible action',
      });
      expect(row.status).toBe('pending');
      expect(row.visibility).toBe('org');
      expect(approvals.rows()).toHaveLength(1);
      // The gated run is paused; another run of the same agent is not.
      expect(runs.row('r1')!.status).toBe(AgentRunStatus.WAITING_APPROVAL);
      expect(runs.row('r-sibling')!.status).toBe(AgentRunStatus.RUNNING);
      expect(events.length).toBe(1);
      // The pause is on the run's log, with the request (request_approval's
      // kind: the request is the run itself), and not on the sibling's.
      expect(runs.events.rows('r1').map((e) => e.type)).toEqual(['run_started', 'approval_requested', 'status_changed', 'step_committed']);
      expect(runs.events.rows('r1')[1].payload).toEqual({ approvalId: row.id, kind: 'run', toolCallId: 'tc-1' });
      expect(runs.row('r1')!.headSeq).toBe(4);
      expect(runs.events.rows('r-sibling')).toEqual([]);
    });

    it('holds a tool call no run can wait on: no run is paused, and it is scoped to the gateway it came through', async () => {
      const { svc, runs } = makeService();
      const events: any[] = [];
      svc.on('approval.requested', (a) => events.push(a));
      const orgWide = await svc.create({
        organizationId: 'org-1', teamId: null, runId: null, agentId: null, toolId: 'tool-refund', fingerprint: 'f1',
        reason: 'Ask before issue_refund when amount is over 500. On this call amount is 820.',
      });
      expect(orgWide).toMatchObject({ runId: null, agentId: null, toolId: 'tool-refund', fingerprint: 'f1', visibility: 'org', status: 'pending' });
      expect(runs.row('r1')!.status).toBe(AgentRunStatus.RUNNING);
      expect(events).toHaveLength(1);

      const throughTeamGateway = await svc.create({
        organizationId: 'org-1', teamId: null, runId: null, agentId: null, toolId: 'tool-refund', fingerprint: 'f2', reason: 'x',
        principal: { kind: 'gateway', gatewayId: 'gw-1', organizationId: 'org-1', visibility: 'team', teamId: 'team-1', ownerUserId: null },
      });
      expect(throughTeamGateway).toMatchObject({ visibility: 'team', teamId: 'team-1' });
    });

    it('a private agent\'s request is private to the agent\'s owner, whatever team the caller passes', async () => {
      const { svc, approvals } = makeService();
      approvals.agents.seed({ id: 'pa', organizationId: 'org-1', visibility: 'private', createdBy: 'owner-1' });
      const row = await svc.create({ organizationId: 'org-1', teamId: 't1', runId: 'r1', agentId: 'pa', reason: 'x' });
      expect(row).toMatchObject({ visibility: 'private', ownerUserId: 'owner-1', teamId: null });
      expect(approvals.rows()[0]).toMatchObject({ visibility: 'private', ownerUserId: 'owner-1' });
    });

    it('reads the agent in the request\'s organization only', async () => {
      const { svc, approvals } = makeService();
      approvals.agents.seed({ id: 'pa', organizationId: 'other-org', visibility: 'private', createdBy: 'owner-1' });
      const row = await svc.create({ organizationId: 'org-1', teamId: null, runId: 'r1', agentId: 'pa', reason: 'x' });
      expect(row).toMatchObject({ visibility: 'org', ownerUserId: null });
    });

    it('refuses a private agent with no recorded owner', async () => {
      const { svc, approvals } = makeService();
      approvals.agents.seed({ id: 'pa', organizationId: 'org-1', visibility: 'private', createdBy: null });
      await expect(svc.create({ organizationId: 'org-1', teamId: null, runId: 'r1', agentId: 'pa', reason: 'x' }))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(approvals.rows()).toEqual([]);
    });

    it('is idempotent on (runId, toolCallId)', async () => {
      const { svc } = makeService();
      const a = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', toolCallId: 'tc', reason: 'x' });
      const b = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', toolCallId: 'tc', reason: 'x' });
      expect(b.id).toBe(a.id);
    });

    it('marks visibility=team when teamId is set', async () => {
      const { svc } = makeService();
      const row = await svc.create({ organizationId: 'o', teamId: 't1', runId: 'r', agentId: 'a', reason: 'x' });
      expect(row.visibility).toBe('team');
      expect(row.teamId).toBe('t1');
    });
  });

  describe('approve / reject', () => {
    it('approve flips to approved + emits approval.decided', async () => {
      const { svc } = makeService();
      const events: any[] = [];
      svc.on('approval.decided', (a) => events.push(a));
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x' });
      const decided = await svc.approve(row.id, { decidedBy: 'u-approver', decisionReason: 'lgtm' }, { id: 'u-approver' }, row.organizationId);
      expect(decided.status).toBe('approved');
      expect(decided.decidedBy).toBe('u-approver');
      expect(decided.decisionReason).toBe('lgtm');
      expect(events.length).toBe(1);
    });

    it('reject flips to rejected', async () => {
      const { svc } = makeService();
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x' });
      const decided = await svc.reject(row.id, { decidedBy: 'u-rev' }, { id: 'u-rev' }, row.organizationId);
      expect(decided.status).toBe('rejected');
    });

    it('a plain reject leaves the run to carry on; "reject and stop run" says so on the request', async () => {
      const { svc } = makeService();
      const events: any[] = [];
      svc.on('approval.decided', (a) => events.push({ ...a, payload: a.payload ? { ...a.payload } : a.payload }));
      const plain = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x', payload: { tool: 'Create a review' } });
      await svc.reject(plain.id, { decidedBy: 'u-rev', decisionReason: 'not this one' }, { id: 'u-rev' }, plain.organizationId);
      const stop = await svc.create({ organizationId: 'o', teamId: null, runId: 'r2', agentId: 'a', reason: 'y', payload: { tool: 'Create a review' } });
      const stopped = await svc.reject(stop.id, { decidedBy: 'u-rev', stopRun: true }, { id: 'u-rev' }, stop.organizationId);

      expect(events[0].payload?._stopRun).toBeUndefined();
      expect(events[1].payload).toEqual({ tool: 'Create a review', _stopRun: true });
      expect(stopped.payload).toEqual({ tool: 'Create a review', _stopRun: true });
      // An approval never stops a run, whatever the body says.
      const ok = await svc.create({ organizationId: 'o', teamId: null, runId: 'r3', agentId: 'a', reason: 'z' });
      const approved = await svc.approve(ok.id, { decidedBy: 'u-rev', stopRun: true }, { id: 'u-rev' }, ok.organizationId);
      expect(approved.payload?._stopRun).toBeUndefined();
    });

    it('refuses to flip an already-decided row', async () => {
      const { svc } = makeService();
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x' });
      await svc.approve(row.id, { decidedBy: 'u' }, { id: 'u' }, row.organizationId);
      await expect(svc.approve(row.id, { decidedBy: 'u' }, { id: 'u' }, row.organizationId)).rejects.toThrow(/already approved/);
    });

    /**
     * Two reviewers deciding at once.
     *
     * A multi-reviewer queue is the designed use case, and the pending
     * check sits several awaits before the write (canAccess, and the
     * policy step which writes). Both readers saw 'pending': one
     * approved, saved and emitted -- which resumed the run and executed
     * the gated tool call -- and the other then wrote 'rejected' over
     * it. The row ended up rejected on a request whose action had
     * already run, and the human-in-the-loop gate meant nothing.
     */
    it('lets exactly one of two concurrent decisions win, and only that one emits', async () => {
      const { svc } = makeService();
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x' });

      const decided: string[] = [];
      svc.on('approval.decided', (r: any) => decided.push(r.status));

      const results = await Promise.allSettled([
        svc.approve(row.id, { decidedBy: 'reviewer-a' }, { id: 'reviewer-a' }, row.organizationId),
        svc.reject(row.id, { decidedBy: 'reviewer-b' }, { id: 'reviewer-b' }, row.organizationId),
      ]);

      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
      // One decision, one event -- not two contradictory ones.
      expect(decided).toHaveLength(1);
    });

    it('refuses when policy denies', async () => {
      const { svc, policy } = makeService();
      policy.byAction.manage = { allowed: false, reason: 'team lead required' };
      const row = await svc.create({ organizationId: 'o', teamId: 't1', runId: 'r', agentId: 'a', reason: 'x' });
      await expect(svc.approve(row.id, { decidedBy: 'u' }, { id: 'u' }, row.organizationId)).rejects.toThrow(/team lead/);
    });

    it('answers a request the caller may not even see as not found, not forbidden', async () => {
      const { svc, policy } = makeService();
      policy.decision = { allowed: false, reason: 'private resource belongs to another user' };
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x' });
      await expect(svc.approve(row.id, { decidedBy: 'u' }, { id: 'u' }, 'o')).rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.reject(row.id, { decidedBy: 'u' }, { id: 'u' }, 'o')).rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.findOne(row.id, { id: 'u' }, 'o')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('sweepExpired', () => {
    it('flips a pending row past its expiry and emits once', async () => {
      const { svc, approvals } = makeService();
      const events: any[] = [];
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x', ttlSeconds: 1 });
      svc.on('approval.decided', (a: any) => events.push(a));

      await expect(svc.sweepExpired(new Date(Date.now() + 60_000))).resolves.toBe(1);

      expect(approvals.row(row.id)).toMatchObject({ status: 'expired', decisionReason: 'approval expired' });
      expect(events.map((e) => e.status)).toEqual(['expired']);
    });

    it('leaves a request that has not expired yet alone', async () => {
      const { svc, approvals } = makeService();
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x', ttlSeconds: 3600 });

      await expect(svc.sweepExpired(new Date(Date.now() + 60_000))).resolves.toBe(0);
      expect(approvals.row(row.id)!.status).toBe('pending');
    });

    /**
     * The sweep reads a batch and then walks it. A reviewer approving
     * during that walk resumes the run and the gated call executes; the
     * sweep, still holding the copy it loaded, must not stamp 'expired'
     * over the decision or emit 'approval.decided' a second time, which
     * would terminate a run whose action already went through.
     */
    it('does not expire a request that was decided after the batch was read', async () => {
      const { svc, approvals } = makeService();
      const row = await svc.create({ organizationId: 'o', teamId: null, runId: 'r', agentId: 'a', reason: 'x', ttlSeconds: 1 });
      const stale = approvals.row(row.id)!;
      await svc.approve(row.id, { decidedBy: 'u' }, { id: 'u' }, row.organizationId);

      const events: any[] = [];
      svc.on('approval.decided', (a: any) => events.push(a));
      approvals.find.mockResolvedValueOnce([stale]);

      await expect(svc.sweepExpired(new Date(Date.now() + 60_000))).resolves.toBe(0);
      expect(events).toHaveLength(0);
      expect(approvals.row(row.id)).toMatchObject({ status: 'approved', decidedBy: 'u' });
    });
  });

  describe('listPending', () => {
    it('returns only pending rows', async () => {
      const { svc } = makeService();
      const a = await svc.create({ organizationId: 'o', teamId: null, runId: 'r1', agentId: 'a', reason: 'x' });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r2', agentId: 'a', reason: 'y' });
      await svc.approve(a.id, { decidedBy: 'u' }, { id: 'u' }, a.organizationId);
      const list = await svc.listPending({ organizationId: 'o', caller: { id: 'u' } });
      expect(list.length).toBe(1);
      expect(list[0].status).toBe('pending');
    });

    it('names the agent that asked, and null for one that has been deleted', async () => {
      const { svc, approvals } = makeService();
      approvals.agents.seed({ id: 'named', organizationId: 'o', name: 'Invoice helper', visibility: 'org' });
      // Same id in another organization: its name must not leak across.
      approvals.agents.seed({ id: 'elsewhere', organizationId: 'other', name: 'Not yours', visibility: 'org' });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r1', agentId: 'named', reason: 'x' });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r2', agentId: 'gone', reason: 'y' });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r3', agentId: 'elsewhere', reason: 'z' });
      const list = await svc.listPending({ organizationId: 'o', caller: { id: 'u' } });
      const byAgent = Object.fromEntries(list.map((r) => [r.agentId, r.agentName]));
      expect(byAgent).toEqual({ named: 'Invoice helper', gone: null, elsewhere: null });
    });

    it('carries the held tool\'s parameter schema, from the row or the run\'s _gate, and only from this organization', async () => {
      const { svc, approvals } = makeService();
      const schema = { type: 'object', properties: { summary: { type: 'string', title: 'Event title' } } };
      approvals.tools.seed({ id: 'tool-cal', organizationId: 'o', parameters: schema } as any);
      approvals.tools.seed({ id: 'tool-other', organizationId: 'other', parameters: { title: 'not yours' } } as any);
      await svc.create({ organizationId: 'o', teamId: null, runId: null, agentId: null, toolId: 'tool-cal', fingerprint: 'f', reason: 'held' });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r1', agentId: 'a', reason: 'run', payload: { tool: 'x', parameters: {}, _gate: { toolId: 'tool-cal' } } });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r2', agentId: 'a', reason: 'foreign', payload: { _gate: { toolId: 'tool-other' } } });
      await svc.create({ organizationId: 'o', teamId: null, runId: 'r3', agentId: 'a', reason: 'plain' });
      const list = await svc.listPending({ organizationId: 'o', caller: { id: 'u' } });
      const byReason = Object.fromEntries(list.map((r) => [r.reason, r.parameterSchema]));
      expect(byReason).toEqual({ held: schema, run: schema, foreign: null, plain: null });
    });
  });
});

/**
 * Notification wiring: approval.pending fans out to the users who can
 * decide; approval.decided goes to the run's initiator. The pipeline is
 * injected @Optional() — everything above runs without it, these tests
 * pass a fake.
 */
describe('ApprovalsService notifications', () => {
  function makeNotifyingService(runUserId: string | null = 'initiator-1') {
    const approvals = fakeApprovalsRepo();
    const runs = runsWithEvents(runUserId ? [{ id: 'r1', userId: runUserId, status: AgentRunStatus.RUNNING }] : []);
    const policy = new FakePolicy();
    const notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    const svc = new ApprovalsService(
      approvals as any,
      runs as any,
      new FakePolicyApprovalsRepo() as any,
      policy as any,
      undefined,
      notifications as any,
    );
    return { svc, approvals, runs, notifications };
  }

  const createInput = (overrides: any = {}) => ({
    organizationId: 'org-1',
    teamId: null,
    runId: 'r1',
    agentId: 'a1',
    toolCallId: 'tc-1',
    reason: 'destructive action ahead',
    ...overrides,
  });

  async function flush() {
    await new Promise((r) => setImmediate(r));
  }

  it('emits approval.pending to org owners/admins on create', async () => {
    const { svc, notifications } = makeNotifyingService();
    const row = await svc.create(createInput());
    await flush();

    expect(notifications.emit).toHaveBeenCalledTimes(1);
    const input = notifications.emit.mock.calls[0][0];
    expect(input).toMatchObject({
      type: 'approval.pending',
      organizationId: 'org-1',
      body: 'destructive action ahead',
      link: `/approvals/${row.id}`,
    });
    expect(input.roleTarget.orgRoles).toEqual(['owner', 'admin']);
    expect(input.roleTarget.teamLeadOfTeamId).toBeNull();
    expect(input.email.template).toBe('approval.pending');
  });

  it('includes the team LEAD target for team-scoped requests', async () => {
    const { svc, notifications } = makeNotifyingService();
    await svc.create(createInput({ teamId: 'team-9' }));
    await flush();

    expect(notifications.emit.mock.calls[0][0].roleTarget.teamLeadOfTeamId).toBe('team-9');
  });

  it('emits approval.decided to the run initiator on approve', async () => {
    const { svc, notifications } = makeNotifyingService('initiator-1');
    const row = await svc.create(createInput());
    notifications.emit.mockClear();

    await svc.approve(row.id, { decidedBy: 'admin-1', decisionReason: 'ok' }, { id: 'admin-1' }, row.organizationId);
    await flush();

    expect(notifications.emit).toHaveBeenCalledTimes(1);
    const input = notifications.emit.mock.calls[0][0];
    expect(input).toMatchObject({
      type: 'approval.decided',
      userIds: ['initiator-1'],
      title: 'Approval approved',
    });
    expect(input.email.params.status).toBe('approved');
  });

  it('emits approval.decided on reject too', async () => {
    const { svc, notifications } = makeNotifyingService('initiator-1');
    const row = await svc.create(createInput());
    notifications.emit.mockClear();

    await svc.reject(row.id, { decidedBy: 'admin-1', decisionReason: 'no' }, { id: 'admin-1' }, row.organizationId);
    await flush();

    expect(notifications.emit.mock.calls[0][0].title).toBe('Approval rejected');
  });

  it('skips the decided notification when the initiator decided their own request', async () => {
    const { svc, notifications } = makeNotifyingService('admin-1');
    const row = await svc.create(createInput());
    notifications.emit.mockClear();

    await svc.approve(row.id, { decidedBy: 'admin-1' }, { id: 'admin-1' }, row.organizationId);
    await flush();

    expect(notifications.emit).not.toHaveBeenCalled();
  });

  it('notifies the initiator with status expired from the sweep', async () => {
    const { svc, notifications } = makeNotifyingService('initiator-1');
    await svc.create(createInput({ ttlSeconds: 1 }));
    notifications.emit.mockClear();

    await svc.sweepExpired(new Date(Date.now() + 60_000));
    await flush();

    expect(notifications.emit).toHaveBeenCalledTimes(1);
    expect(notifications.emit.mock.calls[0][0].title).toBe('Approval expired');
  });

  it('create still succeeds when the notification pipeline throws', async () => {
    const { svc, notifications } = makeNotifyingService();
    notifications.emit.mockRejectedValue(new Error('down'));

    const row = await svc.create(createInput());
    await flush();
    expect(row.status).toBe('pending');
  });

describe('ApprovalsService.canDecide (who MCP may ask, owner decision 6)', () => {
  const row = (status = 'pending') => ({ id: 'appr-1', organizationId: 'org-1', status, visibility: 'org' }) as any;

  it('is yes for someone who may read and manage a pending request', async () => {
    const { svc } = makeService();
    expect(await svc.canDecide(row(), { id: 'u-1' })).toBe(true);
  });

  it('is no without a caller, for a request already decided, and for one they may see but not manage', async () => {
    const { svc, policy } = makeService();
    expect(await svc.canDecide(row(), null)).toBe(false);
    expect(await svc.canDecide(row('approved'), { id: 'u-1' })).toBe(false);
    policy.byAction = { manage: { allowed: false, reason: 'not an approver' } };
    expect(await svc.canDecide(row(), { id: 'u-1' })).toBe(false);
    policy.byAction = { read: { allowed: false, reason: 'not visible' } };
    expect(await svc.canDecide(row(), { id: 'u-1' })).toBe(false);
  });
});
});