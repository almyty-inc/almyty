import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spend in more than one currency (common/money.ts).
 *
 * Every existing cost column stays US dollars. A call priced in another
 * currency (a vendor's own EUR or CHF list) is recorded next to it, in
 * `nonUsdCost`, keyed by currency, and never added to the USD column.
 * A message keeps its call's full price in `charge`. A spend budget
 * names the currency it counts.
 */
export class CostsPerCurrency1791002300000 implements MigrationInterface {
  name = 'CostsPerCurrency1791002300000';

  private readonly tables = ['agent_runs', 'agent_executions', 'llm_providers', 'conversations', 'hosted_model_calls'];

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of this.tables) {
      await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "nonUsdCost" jsonb NOT NULL DEFAULT '{}'::jsonb`);
    }
    await queryRunner.query(`ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "charge" jsonb NULL`);
    await queryRunner.query(`ALTER TABLE "spend_budgets" ADD COLUMN IF NOT EXISTS "currency" character varying(3) NOT NULL DEFAULT 'USD'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "spend_budgets" DROP COLUMN IF EXISTS "currency"`);
    await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN IF EXISTS "charge"`);
    for (const table of [...this.tables].reverse()) {
      await queryRunner.query(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "nonUsdCost"`);
    }
  }
}
