import { randomUUID } from 'crypto';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, MoreThanOrEqual, Repository } from 'typeorm';

import { AgentExecution } from '../../entities/agent-execution.entity';
import { AgentRun } from '../../entities/agent-run.entity';
import { Workspace } from '../../entities/workspace.entity';
import { WorkspaceLeaseWaiter } from '../../entities/workspace-lease-waiter.entity';
import { ENDED_RUN_STATUSES, jobHasLiveRun, jobRootOf } from '../workspace/run-end-release';
import { HostedRunnerSettingsService } from './hosted-runner-settings';

/** Who holds a workspace for a call: its job (the top-level run), or the call alone. */
export interface WorkspaceLeaseHolder {
  holder: string;
  /** A job keeps the workspace across its calls; a lone call gives it back when it returns. */
  job: boolean;
}

const ENDED = new Set<string>(ENDED_RUN_STATUSES);

/**
 * One folder per person per environment, one job at a time
 * (docs/hosted-runners.md, "One folder, one job at a time").
 *
 * A person's hosted workspace on an environment is a single folder, the
 * volume mounted at the settings' `cluster.workspaceMountPath`, shared by
 * every job of theirs there. So that two jobs never write it at once, a
 * job takes the workspace with its first call and keeps it while any run
 * of the job is going and it has used the workspace within
 * `workspaceQueue.leaseMinutes`; a call of another job waits for it, up to
 * `workspaceQueue.waitSeconds`, and is then told to try again (an agent
 * run sleeps and does). Calls that belong to no run (a person calling a
 * tool by hand) hold it for the call only.
 *
 * The lease is three columns on the workspace row, taken and handed on by
 * conditional UPDATEs, so it holds across API replicas. A job that ended
 * is noticed by the next job that wants the workspace; no run-end hook is
 * needed, and a crashed holder's lease runs out on its own.
 *
 * Waiting is first come, first served: a caller that finds the workspace
 * taken joins its queue (workspace_lease_waiters) and the workspace goes
 * to the waiter that has waited longest. A run keeps its place while it
 * sleeps between tries; a waiter that stopped trying (stale) or whose job
 * ended is passed over. Before, the lease went to whichever poll landed
 * first after a release, and a run waited 30 minutes behind runs that
 * started after it.
 */
@Injectable()
export class WorkspaceLeaseService {
  constructor(
    @InjectRepository(Workspace) private readonly workspaces: Repository<Workspace>,
    private readonly settings: HostedRunnerSettingsService,
    @Optional() @InjectRepository(AgentRun) private readonly runs?: Repository<AgentRun>,
    @Optional() @InjectRepository(AgentExecution) private readonly executions?: Repository<AgentExecution>,
    @Optional() @InjectRepository(WorkspaceLeaseWaiter) private readonly waiters?: Repository<WorkspaceLeaseWaiter>,
  ) {}

  /** The holder a call takes the workspace as: its job's top-level run, or itself. */
  async holderFor(runId: string | null | undefined): Promise<WorkspaceLeaseHolder> {
    if (!runId) return { holder: randomUUID(), job: false };
    const root = this.runs ? await jobRootOf(this.runs, runId) : runId;
    return { holder: root, job: true };
  }

  /**
   * Take the workspace for `h`, waiting for another job to finish with it
   * for at most `workspaceQueue.waitSeconds`. False when it is still held.
   */
  async acquire(workspaceId: string, h: WorkspaceLeaseHolder, signal?: AbortSignal): Promise<boolean> {
    const q = this.settings.current.workspaceQueue;
    const deadline = Date.now() + q.waitSeconds * 1000;
    const poll = q.pollSeconds * 1000;
    for (;;) {
      if (await this.tryAcquire(workspaceId, h)) return true;
      if (signal?.aborted || Date.now() + poll > deadline) {
        // A job comes back for its turn (the run sleeps and tries again);
        // a lone call does not, under the same holder, so it leaves the queue.
        if (!h.job) await this.waiters?.delete({ workspaceId, holder: h.holder });
        return false;
      }
      await pause(poll, signal);
    }
  }

  /**
   * One attempt: already ours; else, first in the queue and the workspace
   * free, run out, or held by a job that has ended.
   */
  async tryAcquire(workspaceId: string, h: WorkspaceLeaseHolder, now = new Date()): Promise<boolean> {
    const until = new Date(now.getTime() + this.settings.minutes(this.settings.current.workspaceQueue.leaseMinutes));
    // The holder's own next call never queues.
    const renewed = await this.workspaces
      .createQueryBuilder()
      .update(Workspace)
      .set({ leaseUntil: until })
      .where('id = :id', { id: workspaceId })
      .andWhere('"leaseHolder" = :holder', { holder: h.holder })
      .execute();
    if (renewed.affected) return true;

    if (!(await this.firstInLine(workspaceId, h, now))) return false;

    const taken = await this.workspaces
      .createQueryBuilder()
      .update(Workspace)
      .set({ leaseHolder: h.holder, leaseJob: h.job, leaseUntil: until })
      .where('id = :id', { id: workspaceId })
      .andWhere('("leaseHolder" IS NULL OR "leaseHolder" = :holder OR "leaseUntil" IS NULL OR "leaseUntil" < :now)', { holder: h.holder, now })
      .execute();
    if (taken.affected) return this.tookIt(workspaceId, h);

    const current = await this.workspaces.findOne({ where: { id: workspaceId }, select: { id: true, leaseHolder: true, leaseJob: true } });
    if (!current?.leaseHolder || !current.leaseJob || (await this.jobIsLive(current.leaseHolder))) return false;
    // The job that held it has ended: hand it on, unless someone else already did.
    const handedOn = await this.workspaces
      .createQueryBuilder()
      .update(Workspace)
      .set({ leaseHolder: h.holder, leaseJob: h.job, leaseUntil: until })
      .where('id = :id', { id: workspaceId })
      .andWhere('"leaseHolder" = :previous', { previous: current.leaseHolder })
      .execute();
    return handedOn.affected ? this.tookIt(workspaceId, h) : false;
  }

  /**
   * Whether `h` is next for the workspace: it joins the queue (keeping the
   * place it already has) and no live waiter has waited longer. Without the
   * queue table (a test that does not give one) everyone is first.
   */
  private async firstInLine(workspaceId: string, h: WorkspaceLeaseHolder, now: Date): Promise<boolean> {
    if (!this.waiters) return true;
    const q = this.settings.current.workspaceQueue;
    // A run tries again every retryAfter (plus the poll window); one that
    // missed a few tries has stopped waiting: its run ended or waits on a person.
    const staleBefore = new Date(now.getTime() - (3 * (q.waitSeconds + q.retryAfterSeconds) + 60) * 1000);
    await this.waiters.createQueryBuilder().insert().into(WorkspaceLeaseWaiter)
      .values({ workspaceId, holder: h.holder, job: h.job, firstWaitAt: now, lastSeenAt: now })
      .orIgnore()
      .execute();
    await this.waiters.update({ workspaceId, holder: h.holder }, { lastSeenAt: now });
    // Rows nobody has come back for in a lease's length are gone for good.
    await this.waiters.delete({ workspaceId, lastSeenAt: LessThan(new Date(now.getTime() - this.settings.minutes(q.leaseMinutes))) });

    const ahead = await this.waiters.find({
      where: { workspaceId, lastSeenAt: MoreThanOrEqual(staleBefore) },
      order: { firstWaitAt: 'ASC', holder: 'ASC' },
      take: 10,
    });
    for (const w of ahead) {
      if (w.holder === h.holder) return true;
      // A job that ended without taking its turn leaves the queue.
      if (w.job && !(await this.jobIsLive(w.holder))) {
        await this.waiters.delete({ workspaceId, holder: w.holder });
        continue;
      }
      return false;
    }
    // Further back than the ten looked at: not this time.
    return false;
  }

  /** The workspace is `h`'s: it is no longer waiting. */
  private async tookIt(workspaceId: string, h: WorkspaceLeaseHolder): Promise<true> {
    await this.waiters?.delete({ workspaceId, holder: h.holder });
    return true;
  }

  /** Give the workspace back (a lone call that returned). Only the holder can. */
  async release(workspaceId: string, holder: string): Promise<void> {
    await this.workspaces
      .createQueryBuilder()
      .update(Workspace)
      .set({ leaseHolder: null, leaseJob: false, leaseUntil: null })
      .where('id = :id', { id: workspaceId })
      .andWhere('"leaseHolder" = :holder', { holder })
      .execute();
  }

  /** Whether any run of the job is still going: an autonomous run's tree, or a workflow execution. */
  private async jobIsLive(holder: string): Promise<boolean> {
    if (this.runs && (await this.runs.findOne({ where: { id: holder }, select: { id: true } }))) return jobHasLiveRun(this.runs, holder);
    const execution = this.executions ? await this.executions.findOne({ where: { id: holder }, select: { id: true, status: true } }) : null;
    return !!execution && !ENDED.has(String(execution.status));
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
