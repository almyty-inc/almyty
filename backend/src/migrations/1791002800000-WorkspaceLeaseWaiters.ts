import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The queue for a hosted workspace another job holds
 * (workspace-lease-waiter.entity.ts): the workspace goes to the waiter
 * that first found it taken, not to whichever poll lands first.
 */
export class WorkspaceLeaseWaiters1791002800000 implements MigrationInterface {
  name = 'WorkspaceLeaseWaiters1791002800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "workspace_lease_waiters" (
        "workspaceId" uuid NOT NULL,
        "holder" uuid NOT NULL,
        "job" boolean NOT NULL DEFAULT false,
        "firstWaitAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "lastSeenAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_workspace_lease_waiters" PRIMARY KEY ("workspaceId", "holder"),
        CONSTRAINT "FK_workspace_lease_waiters_workspace" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_workspace_lease_waiters_queue" ON "workspace_lease_waiters" ("workspaceId", "firstWaitAt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "workspace_lease_waiters"`);
  }
}
