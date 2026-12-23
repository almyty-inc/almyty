/**
 * Lightweight test module for integration tests that need real HTTP
 * endpoints but NOT the full app (no BullMQ, no Redis, no background jobs).
 *
 * Usage:
 *   const module = await Test.createTestingModule({
 *     imports: [TestAppModule],
 *   }).compile();
 *   const app = module.createNestApplication();
 *   app.use(cookieParser());
 *   await app.init();
 *
 * Includes: Auth, MCP (OAuth + gateway), Gateways, Organizations, Users
 * Mocks: BullMQ queues, Redis, MailService
 */
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule } from '@nestjs/throttler';
import { CacheModule } from '@nestjs/cache-manager';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';

// Entities
import { User } from '../entities/user.entity';
import { Organization } from '../entities/organization.entity';
import { UserOrganization } from '../entities/user-organization.entity';
import { Team } from '../entities/team.entity';
import { UserTeam } from '../entities/user-team.entity';
import { ApiKey } from '../entities/api-key.entity';
import { Gateway } from '../entities/gateway.entity';
import { GatewayTool } from '../entities/gateway-tool.entity';
import { GatewayAuth } from '../entities/gateway-auth.entity';
import { Tool } from '../entities/tool.entity';
import { Api } from '../entities/api.entity';
import { Operation } from '../entities/operation.entity';
import { Resource } from '../entities/resource.entity';
import { ToolCategory } from '../entities/tool-category.entity';
import { OAuthClient } from '../entities/oauth-client.entity';
import { OAuthAuthorizationCode } from '../entities/oauth-authorization-code.entity';
import { OAuthAccessToken } from '../entities/oauth-access-token.entity';
import { Credential } from '../entities/credential.entity';
import { LlmProvider } from '../entities/llm-provider.entity';
import { Conversation } from '../entities/conversation.entity';
import { Message } from '../entities/message.entity';
import { AuditLog } from '../entities/audit-log.entity';
import { UsageMetric } from '../entities/usage-metric.entity';
import { RequestLog } from '../entities/request-log.entity';
import { ToolVersion } from '../entities/tool-version.entity';
import { ToolExecution } from '../entities/tool-execution.entity';
import { Agent } from '../entities/agent.entity';
import { AgentExecution } from '../entities/agent-execution.entity';
import { AgentExecutionCancellationService } from '../modules/agents/agent-execution-cancellation.service';
import { AgentRun } from '../entities/agent-run.entity';
import { CanonicalMemory } from '../modules/memory/canonical/canonical-memory.entity';
import { CanonicalMemoryWorkspaceConfig } from '../modules/memory/canonical/canonical-memory-config.entity';
import { CanonicalMemorySoftcapWarning } from '../modules/memory/canonical/canonical-memory-softcap-warning.entity';
import { AgentFile } from '../entities/file.entity';
import { ExternalAgent } from '../entities/external-agent.entity';
import { ToolTemplate } from '../entities/tool-template.entity';
import { JsonSchema } from '../entities/json-schema.entity';
import { ApiSchema } from '../entities/api-schema.entity';

// Auth
import { AuthController } from '../modules/auth/auth.controller';
import { AuthService } from '../modules/auth/auth.service';
import { AuthSessionService } from '../modules/auth/auth-session.service';
import { AuthSession } from '../entities/auth-session.entity';
import { ReferralsService } from '../modules/referrals/referrals.service';
import { JwtStrategy } from '../modules/auth/strategies/jwt.strategy';
import { ApiKeyStrategy } from '../modules/auth/strategies/api-key.strategy';
import { LocalStrategy } from '../modules/auth/strategies/local.strategy';

// MCP
import { McpOAuthController } from '../modules/mcp/controllers/mcp-oauth.controller';
import { McpOAuthDiscoveryController } from '../modules/mcp/controllers/mcp-oauth-discovery.controller';
import { McpConnectorOAuthController } from '../modules/mcp/controllers/mcp-connector-oauth.controller';
import { McpConnectorAuthService } from '../modules/mcp/services/mcp-connector-auth.service';
import { McpRootAuthGuard } from '../modules/mcp/mcp-root-auth.guard';
import { McpController } from '../modules/mcp/mcp.controller';
import { McpOAuthService } from '../modules/mcp/services/mcp-oauth.service';
import { McpOAuthTokensHelper } from '../modules/mcp/services/mcp-oauth-tokens.helper';
import { MCP_CIMD_FETCHER, McpOAuthCimdService } from '../modules/mcp/services/mcp-oauth-cimd.service';
import { testCimdFetcher } from './cimd-test-fetcher';
import { McpOAuthResolveHelper } from '../modules/mcp/controllers/mcp-oauth-resolve.helper';
import { GatewayResolverService } from '../modules/mcp/services/gateway-resolver.service';
import { GatewayAuthService } from '../modules/gateways/gateway-auth.service';
import { GatewayAuthValidators } from '../modules/gateways/gateway-auth-validators.helper';
import { GatewaysStatsHelper } from '../modules/gateways/gateways-stats.helper';
import { GatewayInitHelper } from '../modules/gateways/gateway-init.helper';
import { AccessPolicyService } from '../common/authorization/access-policy.service';
import { ExecutionAccessService } from '../common/authorization/execution-access.service';
import { McpService } from '../modules/mcp/mcp.service';
import { AlmytyMcpService } from '../modules/mcp/almyty-mcp.service';
import { ManagementRouteInvoker } from '../modules/mcp/management/route-invoker.service';
import { ManagementOperationsService } from '../modules/mcp/management/management-operations.service';
import { McpSessionService } from '../modules/mcp/mcp-session.service';

// Gateways
import { GatewaysService } from '../modules/gateways/gateways.service';

// Organizations
import { OrganizationsService } from '../modules/organizations/organizations.service';
import { OrganizationsController } from '../modules/organizations/organizations.controller';
import { OrganizationsInvitesHelper } from '../modules/organizations/organizations-invites.helper';
import { TeamMembershipHelper } from '../modules/organizations/team-membership.helper';
import { ResourceHandoverHelper } from '../modules/organizations/resource-handover.helper';
import { ConnectionOffboardingService } from '../modules/connections/connection-offboarding.service';
import { ConnectionsService } from '../modules/connections/connections.service';
import { RunnerService } from '../modules/runner/runner.service';

// Audit
import { AuditLogService } from '../modules/audit-log/audit-log.service';

// Mail
import { MailService } from '../modules/mail/mail.service';

// Unified endpoint
import { UnifiedEndpointController } from '../modules/gateways/unified-endpoint.controller';
import { UnifiedAgentHelper } from '../modules/gateways/unified-agent.helper';
import { UnifiedGatewayDelegation } from '../modules/gateways/unified-gateway-delegation.helper';
import { ChannelGatewayService } from '../modules/gateways/channels/channel-gateway.service';
import { GatewayRateLimitService } from '../modules/gateways/gateway-rate-limit.service';
import { AgentExecutionEngine } from '../modules/agents/agent-execution.engine';
import { A2AServerService } from '../modules/a2a/a2a-server.service';
import { A2AAgentCardService } from '../modules/a2a/a2a-agent-card.service';
import { UtcpService } from '../modules/mcp/utcp.service';
import { AgentRuntimeService } from '../modules/agents/agent-runtime.service';

// Services needed by AlmytyMcpService via ModuleRef.get
import { ApisService } from '../modules/apis/apis.service';
import { ToolsService } from '../modules/tools/tools.service';
import { AgentsService } from '../modules/agents/agents.service';
import { LlmProvidersService } from '../modules/llm-providers/llm-providers.service';
import { DEV_ONLY_JWT_SECRET } from '../modules/auth/dev-jwt-secret';
import { appDataSourceFactory } from '../common/errors/redact-query-error';

// Mock Redis
const mockRedis = {
  get: () => null,
  set: () => 'OK',
  setex: () => 'OK',
  del: () => 1,
  keys: () => [],
  lpush: () => 1,
  ltrim: () => 'OK',
  llen: () => 0,
  lrange: () => [],
  expire: () => 1,
  exists: () => 0,
  incr: () => 1,
  ttl: () => -1,
  multi: () => ({ exec: () => [] }),
  pipeline: () => ({ exec: () => [] }),
  subscribe: () => {},
  on: () => {},
};

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.test', '.env.local', '.env'],
    }),

    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        // Each TestAppModule-based DB integration spec sets DATABASE_SCHEMA
        // to a dedicated Postgres schema (pre-created by the spec) so the
        // specs can run in parallel Jest workers without their concurrent
        // DDL racing on a shared schema.
        //
        // The schema is built by RUNNING THE MIGRATIONS (not `synchronize`)
        // so these HTTP-level specs exercise the same schema production
        // uses and the suite catches migration<->entity drift. For an
        // isolated schema, `search_path` is pinned to `<schema>,public`
        // BEFORE migrations run so their unqualified CREATE TABLE lands in
        // the isolated schema while extension objects (uuid_generate_v4,
        // the `vector` type — installed into public) still resolve.
        //
        // `dropSchema` is enabled only for an isolated (non-public) schema:
        // dropping `public` would nuke sibling specs' tables. Same pattern
        // the standalone integration specs use (bump-stats, cross-tenant,
        // canonical-memory, etc.).
        const schema = config.get<string>('DATABASE_SCHEMA') || 'public';
        const isolated = schema !== 'public';
        return {
          type: 'postgres',
          host: config.get<string>('DATABASE_HOST', 'localhost'),
          port: parseInt(config.get<string>('DATABASE_PORT', '5432')),
          username: config.get<string>('DATABASE_USERNAME', 'postgres'),
          password: config.get<string>('DATABASE_PASSWORD', 'password'),
          database: config.get<string>('DATABASE_NAME', 'almyty_test'),
          schema,
          ...(isolated
            ? { extra: { options: `-c search_path=${schema},public` } }
            : {}),
          entities: [__dirname + '/../entities/*.entity{.ts,.js}'],
          // The entities outside entities/ (canonical memory) are registered
          // by forFeature below, as AppModule lists them: without this an
          // organization delete fails on CanonicalMemorySoftcapWarning.
          autoLoadEntities: true,
          migrations: [__dirname + '/../migrations/*{.ts,.js}'],
          migrationsRun: true,
          migrationsTransactionMode: 'each',
          dropSchema: isolated,
          logging: false,
        } as any;
      },
      // As app.module.ts builds it: failed queries without their parameters.
      dataSourceFactory: async (options) => appDataSourceFactory(options),
    }),

    TypeOrmModule.forFeature([
      User, Organization, UserOrganization, Team, UserTeam, ApiKey,
      Gateway, GatewayTool, GatewayAuth, Tool, Api, Operation, Resource,
      ToolCategory, OAuthClient, OAuthAuthorizationCode, OAuthAccessToken,
      Credential, LlmProvider, Conversation, Message, AuditLog,
      UsageMetric, RequestLog, ToolVersion, ToolExecution,
      Agent, AgentExecution, AgentRun,
      CanonicalMemory, CanonicalMemoryWorkspaceConfig, CanonicalMemorySoftcapWarning,
      AgentFile, ExternalAgent,
      ToolTemplate, JsonSchema, ApiSchema, AuthSession,
    ]),

    ThrottlerModule.forRoot({ throttlers: [{ ttl: 60, limit: 1000 }] }),
    CacheModule.register({ isGlobal: true }),
    PassportModule.register({ defaultStrategy: 'jwt' }),

    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get('JWT_SECRET', DEV_ONLY_JWT_SECRET),
        signOptions: { expiresIn: '1h', issuer: 'almyty', audience: 'almyty-api' },
        verifyOptions: { issuer: 'almyty', audience: 'almyty-api' },
      }),
    }),
  ],

  controllers: [
    AuthController,
    McpConnectorOAuthController,
    McpOAuthDiscoveryController,
    McpOAuthController,
    McpController,
    UnifiedEndpointController,
    // A real platform route for the management MCP's operations to run
    // (management-mcp-operations.integration.spec.ts).
    OrganizationsController,
  ],

  providers: [
    // Auth
    AuthService,
    AuthSessionService,
    JwtStrategy,
    ApiKeyStrategy,
    LocalStrategy,

    // Referrals (mock — AuthService.register calls attributeSignup additively;
    // integration specs here don't exercise referral flows)
    {
      provide: ReferralsService,
      useValue: { attributeSignup: async () => null },
    },

    // MCP
    McpOAuthService,
    McpOAuthTokensHelper,
    McpOAuthCimdService,
    { provide: MCP_CIMD_FETCHER, useValue: testCimdFetcher },
    McpOAuthResolveHelper,
    GatewayResolverService,
    GatewayAuthService,
    GatewayAuthValidators,
    GatewaysStatsHelper,
    GatewayInitHelper,
    AccessPolicyService,
    // Who may run what (AuthorizationModule in the real app).
    ExecutionAccessService,
    AlmytyMcpService,
    // The management MCP's REST-twin authorization and its operations.
    ManagementRouteInvoker,
    ManagementOperationsService,
    McpSessionService,
    // The connector (POST /mcp with an MCP OAuth token, /oauth/*).
    McpConnectorAuthService,
    McpRootAuthGuard,

    // McpService has deep dependency chain (ToolsService, ToolExecutorService, etc.)
    // Mock it — system gateway uses AlmytyMcpService instead.
    {
      provide: McpService,
      useValue: {
        // The org tool surface POST /mcp serves a session or API key.
        handleJsonRpcMessage: async (body: any) => ({
          jsonrpc: '2.0',
          id: body?.id ?? null,
          result: { tools: [{ name: 'org_tool', inputSchema: { type: 'object' } }] },
        }),
        handleJsonRpc: () => ({ jsonrpc: '2.0', id: 0, error: { code: -32601, message: 'Not available in test' } }),
      },
    },

    // Gateways
    GatewaysService,

    // Organizations
    OrganizationsService,
    OrganizationsInvitesHelper,
    TeamMembershipHelper,
    ResourceHandoverHelper,
    // The real wipe; no provider is contacted from these tests.
    ConnectionOffboardingService,
    { provide: ConnectionsService, useValue: { revokeAtProvider: async () => ({ attempted: false, revoked: false }) } },
    // Only the member-offboarding runner delete reaches it here.
    { provide: RunnerService, useValue: { deleteForDepartedOwner: async () => {} } },

    // Audit (mock — just needs to exist)
    {
      provide: AuditLogService,
      useValue: {
        log: () => {},
        logCreate: () => {},
        logUpdate: () => {},
        logDelete: () => {},
        logInTransaction: async () => ({}),
        publishCommitted: () => {},
      },
    },

    // Mail (mock)
    {
      provide: MailService,
      useValue: { sendInvitation: () => {}, sendEmail: () => {} },
    },

    // Services used by AlmytyMcpService via ModuleRef.get({ strict: false })
    { provide: ApisService, useValue: { findAllByOrganization: () => ({ apis: [], total: 0 }), create: () => ({ id: 'api-1' }), remove: () => {} } },
    { provide: ToolsService, useValue: { getTools: () => ({ tools: [], total: 0 }), deleteTool: () => {} } },
    { provide: AgentsService, useValue: { getAgents: () => ({ agents: [], total: 0 }), createAgent: () => ({ id: 'agent-1' }) } },
    { provide: LlmProvidersService, useValue: { getProviders: () => [], createProvider: () => ({ id: 'prov-1' }) } },

    // Unified endpoint deps
    { provide: AgentExecutionEngine, useValue: { execute: () => ({}) } },
    { provide: A2AServerService, useValue: { handleJsonRpc: () => ({}) } },
    { provide: A2AAgentCardService, useValue: { buildAgentCard: () => ({}) } },
    { provide: UtcpService, useValue: { handleRequest: () => ({}) } },
    { provide: AgentRuntimeService, useValue: { startRun: () => ({}), getRun: () => ({}), listRuns: () => ([]), getRunEmitter: () => null, subscribeRunEvents: () => ({}), sendInput: () => ({}), cancelRun: () => ({}) } },
    AgentExecutionCancellationService,
    UnifiedAgentHelper,
    UnifiedGatewayDelegation,
    // Channel layer (mock — channel webhook delegation isn't exercised here)
    {
      provide: ChannelGatewayService,
      useValue: { handleInboundMessage: async () => ({ ok: true }), testConnection: async () => ({ ok: true }) },
    },
    {
      provide: GatewayRateLimitService,
      useValue: {
        check: async () => ({ limited: false }),
        checkVisitor: async () => ({ limited: false }),
        checkA2ALight: async () => ({ limited: false }),
      },
    },

    // Redis mock
    { provide: 'default_IORedisModuleConnectionToken', useValue: mockRedis },
  ],
})
export class TestAppModule {}
