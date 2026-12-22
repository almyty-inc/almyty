import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A pod's model calls (hosted_model_calls) say which run they were made
 * for, which CLI made them, and how many of their input tokens were read
 * from or written to the vendor's prompt cache.
 *
 * - `runId`: the run holding the workspace when the call came in; the run's
 *   cost and "Cost by role" include it (agents/machine-spend.ts).
 * - `client`: the CLI, from its User-Agent ("Claude Code").
 * - `cacheReadTokens`, `cacheWriteTokens`: priced at the card's cache
 *   prices instead of the full input price.
 */
export class HostedModelCallRun1791002650000 implements MigrationInterface {
  name = 'HostedModelCallRun1791002650000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" ADD COLUMN IF NOT EXISTS "runId" uuid`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" ADD COLUMN IF NOT EXISTS "client" varchar(64)`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" ADD COLUMN IF NOT EXISTS "cacheReadTokens" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" ADD COLUMN IF NOT EXISTS "cacheWriteTokens" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_hosted_model_calls_runId" ON "hosted_model_calls" ("runId")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_hosted_model_calls_runId"`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" DROP COLUMN IF EXISTS "cacheWriteTokens"`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" DROP COLUMN IF EXISTS "cacheReadTokens"`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" DROP COLUMN IF EXISTS "client"`);
    await queryRunner.query(`ALTER TABLE "hosted_model_calls" DROP COLUMN IF EXISTS "runId"`);
  }
}
