import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A web chat visitor's own settings (end-user.entity.ts `settings`): the
 * numbers the channel lets each visitor set, such as a travel time, kept
 * with the visitor so they hold across visits and conversations.
 */
export class EndUserSettings1791002950000 implements MigrationInterface {
  name = 'EndUserSettings1791002950000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "end_users" ADD COLUMN IF NOT EXISTS "settings" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "end_users" DROP COLUMN IF EXISTS "settings"`);
  }
}
