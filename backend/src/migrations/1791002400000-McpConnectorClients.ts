import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * OAuth clients of the connector authorization server (`/oauth/*`, the
 * sign-in for the one MCP URL `/mcp`).
 *
 * Such a client registers before anyone has picked an organization, so it
 * has no gateway and no organization; the organization is chosen at consent
 * and lands on the code and the tokens. CHK_oauth_clients_owner allowed a
 * row without an organization only for a Client ID Metadata Document. It
 * now allows one with no gateway either: a gateway's client still has to
 * name its organization.
 */
export class McpConnectorClients1791002400000 implements MigrationInterface {
  name = 'McpConnectorClients1791002400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "oauth_clients" DROP CONSTRAINT IF EXISTS "CHK_oauth_clients_owner"`);
    await queryRunner.query(
      `ALTER TABLE "oauth_clients" ADD CONSTRAINT "CHK_oauth_clients_owner" CHECK ("isMetadataDocument" OR "organizationId" IS NOT NULL OR "gatewayId" IS NULL)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "oauth_clients" WHERE NOT "isMetadataDocument" AND "organizationId" IS NULL`,
    );
    await queryRunner.query(`ALTER TABLE "oauth_clients" DROP CONSTRAINT IF EXISTS "CHK_oauth_clients_owner"`);
    await queryRunner.query(
      `ALTER TABLE "oauth_clients" ADD CONSTRAINT "CHK_oauth_clients_owner" CHECK ("isMetadataDocument" OR "organizationId" IS NOT NULL)`,
    );
  }
}
