import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The starter model (docs/models.md, "Starter model"): a provider
 * connection almyty pays for, so a new organization can run an agent
 * before it has a key of its own.
 *
 * `llm_providers.starter` marks that connection; the partial unique index
 * keeps it to one per organization, so two requests that both find none
 * cannot both make one. `organizations.starterSpentUsd` is what the
 * organization has spent on it, ever, against its allowance. No key is
 * stored anywhere: it is read from the server's configuration at call time.
 */
export class StarterModel1791002400000 implements MigrationInterface {
  name = 'StarterModel1791002400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "llm_providers" ADD COLUMN IF NOT EXISTS "starter" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_llm_providers_starter_per_org" ON "llm_providers" ("organizationId") WHERE "starter" = true`,
    );
    await queryRunner.query(`ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "starterSpentUsd" double precision NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "starterSpentUsd"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_llm_providers_starter_per_org"`);
    await queryRunner.query(`ALTER TABLE "llm_providers" DROP COLUMN IF EXISTS "starter"`);
  }
}
