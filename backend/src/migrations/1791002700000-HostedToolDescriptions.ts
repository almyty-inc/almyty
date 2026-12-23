import { MigrationInterface, QueryRunner } from 'typeorm';

import { RUNNER_CAPABILITIES, hostedCapabilityDescription } from '../modules/runner/runner-capabilities';

/**
 * A hosted environment's tools (`env.<name>.<method>`) said they ran "on
 * the runner host", and the builder showed that under the tool. They run
 * in the caller's workspace on the environment: each row gets its
 * method's hosted description (runner-capabilities.ts), with the
 * environment's name. Rows are published again only when an environment
 * changes, so the ones already there are rewritten here.
 */
export class HostedToolDescriptions1791002700000 implements MigrationInterface {
  name = 'HostedToolDescriptions1791002700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const rows: Array<{ id: string; method: string | null; envName: string | null }> = await queryRunner.query(
      `SELECT "id", "runnerConfig"->>'method' AS "method", "runnerConfig"->>'environmentName' AS "envName"
         FROM "tools" WHERE "runnerConfig"->>'environmentId' IS NOT NULL`,
    );
    for (const row of rows) {
      const cap = RUNNER_CAPABILITIES.find((c) => c.method === row.method);
      if (!cap || !row.envName) continue;
      await queryRunner.query(`UPDATE "tools" SET "description" = $1 WHERE "id" = $2`, [hostedCapabilityDescription(cap, row.envName), row.id]);
    }
  }

  public async down(): Promise<void> {
    // The old text was wrong; there is nothing to put back.
  }
}
