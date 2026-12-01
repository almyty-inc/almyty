import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spend in more than one currency (common/money.ts).
 *
 * Each table that adds up spend gets `costs`: whole units per currency,
 * USD included ({ USD: 0.4, EUR: 1.24 }). The older `totalCost` column
 * stays as the USD entry for existing reads. A row that already spent is
 * filled in from its `totalCost`, which was always USD (dollars on runs,
 * executions and hosted calls; cents on conversations and providers).
 * A message keeps its call's full price in `charge`. A spend budget names
 * the currency it counts.
 */
export class CostsPerCurrency1791002300000 implements MigrationInterface {
  name = 'CostsPerCurrency1791002300000';

  /** Table, and what its totalCost is in: 1 for dollars, 100 for cents. */
  private readonly tables: Array<[string, number]> = [
    ['agent_runs', 1],
    ['agent_executions', 1],
    ['hosted_model_calls', 1],
    ['conversations', 100],
    ['llm_providers', 100],
  ];

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [table, per] of this.tables) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "costs" jsonb NOT NULL DEFAULT '{}'::jsonb`);
      await queryRunner.query(
        `UPDATE "${table}" SET "costs" = jsonb_build_object('USD', ROUND(("totalCost" / ${per})::numeric, 10)) WHERE "totalCost" > 0 AND "costs" = '{}'::jsonb`,
      );
    }
    await queryRunner.query(`ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "charge" jsonb NULL`);
    await queryRunner.query(`ALTER TABLE "spend_budgets" ADD COLUMN IF NOT EXISTS "currency" character varying(3) NOT NULL DEFAULT 'USD'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "spend_budgets" DROP COLUMN IF EXISTS "currency"`);
    await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN IF EXISTS "charge"`);
    for (const [table] of [...this.tables].reverse()) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "costs"`);
    }
  }
}
