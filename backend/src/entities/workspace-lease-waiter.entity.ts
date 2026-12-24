import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * A job (or a lone call) waiting for a hosted workspace another job holds:
 * the queue WorkspaceLeaseService hands the workspace on from, oldest
 * first wait first. Without it the lease went to whichever poll happened
 * to land first after a release, and a run that had waited 30 minutes
 * kept losing to runs that started after it.
 *
 * One row per workspace and holder. `firstWaitAt` is set once, when the
 * holder first found the workspace taken, so a run that sleeps between
 * tries keeps its place; `lastSeenAt` moves on every try, and a waiter
 * that stopped trying (its run ended or is waiting on a person) is passed
 * over once it is stale. The row goes when the holder takes the workspace.
 */
@Entity('workspace_lease_waiters')
@Index('IDX_workspace_lease_waiters_queue', ['workspaceId', 'firstWaitAt'])
export class WorkspaceLeaseWaiter {
  @PrimaryColumn({ type: 'uuid' })
  workspaceId: string;

  @PrimaryColumn({ type: 'uuid' })
  holder: string;

  @Column({ type: 'boolean', default: false })
  job: boolean;

  @Column({ type: 'timestamptz' })
  firstWaitAt: Date;

  @Column({ type: 'timestamptz' })
  lastSeenAt: Date;
}
