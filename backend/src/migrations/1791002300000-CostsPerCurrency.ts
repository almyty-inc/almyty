import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spend in more than one currency (common/money.ts).
 *
 * Each table that adds up spend gets `costs`: whole units per currency,
 * USD included ({ USD: 0.4, EUR: 1.24 }). The older `totalCost` column
 * stays as the USD entry for existing reads. Nothing is backfilled: a row
 * whose map is empty is read as its `totalCost` in USD (common/cost-sql.ts
 * costsExpr, common/money.ts costsOf), and a counter row starts its map
 * from `totalCost` the first time it grows (addToCostsColumnSql). Adding a
 * column with a constant default rewrites no table.
 * A message keeps its call's full price in `charge`. A spend budget names
 * the currency it counts.
 */
export class CostsPerCurrency1791002300000 implements MigrationInterface {
  name = 'CostsPerCurrency1791002300000';

  private readonly tables = ['agent_runs', 'agent_executions', 'hosted_model_calls', 'conversations', 'llm_providers'];

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of this.tables) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "costs" jsonb NOT NULL DEFAULT '{}'::jsonb`);
    }
    await queryRunner.query(`ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "charge" jsonb NULL`);
    await queryRunner.query(`ALTER TABLE "spend_budgets" ADD COLUMN IF NOT EXISTS "currency" character varying(3) NOT NULL DEFAULT 'USD'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "spend_budgets" DROP COLUMN IF EXISTS "currency"`);
    await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN IF EXISTS "charge"`);
    for (const table of [...this.tables].reverse()) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "costs"`);
    }
  }
}
