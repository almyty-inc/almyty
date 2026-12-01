import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A run started through the API may name a URL its result is POSTed to
 * when it ends (run-callback.service.ts): the n8n node hands in its
 * execution's resume URL, so a Wait node carries the workflow on.
 *
 * `agent_runs.callbackUrl` is claimed through the run's existing
 * `deliveredAt`. `agent_executions.callbackSentAt` is the same claim for a
 * workflow run: set once, before the post, so a run that ends twice is
 * posted once.
 */
export class RunCallbackUrl1791002200000 implements MigrationInterface {
  name = 'RunCallbackUrl1791002200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "callbackUrl" text NULL`);
    await queryRunner.query(`ALTER TABLE "agent_executions" ADD COLUMN IF NOT EXISTS "callbackUrl" text NULL`);
    await queryRunner.query(`ALTER TABLE "agent_executions" ADD COLUMN IF NOT EXISTS "callbackSentAt" timestamptz NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "agent_executions" DROP COLUMN IF EXISTS "callbackSentAt"`);
    await queryRunner.query(`ALTER TABLE "agent_executions" DROP COLUMN IF EXISTS "callbackUrl"`);
    await queryRunner.query(`ALTER TABLE "agent_runs" DROP COLUMN IF EXISTS "callbackUrl"`);
  }
}
