import { CompanySigninController } from './controllers/company-signin.controller';
import { Module, forwardRef } from '@nestjs/common';
import { ToolDiscoveryModule } from '../tool-discovery/tool-discovery.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { McpController } from './mcp.controller';
import { McpTransportController } from './controllers/mcp-transport.controller';
import { McpOAuthController } from './controllers/mcp-oauth.controller';
import { McpOAuthDiscoveryController } from './controllers/mcp-oauth-discovery.controller';
import { McpService } from './mcp.service';
import { AlmytyMcpService } from './almyty-mcp.service';
import { ManagementRouteInvoker } from './management/route-invoker.service';
import { ManagementOperationsService } from './management/management-operations.service';
import { McpSessionService } from './mcp-session.service';
import { UtcpService } from './utcp.service';
import { GatewayResolverService } from './services/gateway-resolver.service';
import { McpOAuthService } from './services/mcp-oauth.service';
import { McpOAuthTokensHelper } from './services/mcp-oauth-tokens.helper';
import { McpOAuthCimdService } from './services/mcp-oauth-cimd.service';
import { McpOAuthResolveHelper } from './controllers/mcp-oauth-resolve.helper';
import { McpConnectorOAuthController } from './controllers/mcp-connector-oauth.controller';
import { McpConnectorAuthService } from './services/mcp-connector-auth.service';
import { McpRootAuthGuard } from './mcp-root-auth.guard';
import { McpToolHandler } from './services/mcp-tool.handler';
import { McpContentHandler } from './services/mcp-content.handler';
import { PromotedSkillsModule } from '../promoted-skills/promoted-skills.module';
import { AuthorizationModule } from '../../common/authorization/authorization.module';
import { McpServerRequestService } from './services/mcp-server-request.service';
import { SseTransport } from './transports/sse.transport';

// Import related entities
import { Tool } from '../../entities/tool.entity';
import { Api } from '../../entities/api.entity';
import { Operation } from '../../entities/operation.entity';
import { Resource } from '../../entities/resource.entity';
import { Organization } from '../../entities/organization.entity';
import { User } from '../../entities/user.entity';
import { Gateway } from '../../entities/gateway.entity';
import { GatewayTool } from '../../entities/gateway-tool.entity';
import { ToolCategory } from '../../entities/tool-category.entity';
import { OAuthClient } from '../../entities/oauth-client.entity';
import { OAuthAuthorizationCode } from '../../entities/oauth-authorization-code.entity';
import { OAuthAccessToken } from '../../entities/oauth-access-token.entity';

// Import related modules
import { ToolsModule } from '../tools/tools.module';
import { GatewaysModule } from '../gateways/gateways.module';
import { jwtSecretOrDevFallback } from '../auth/dev-jwt-secret';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Tool,
      Api,
      Operation,
      Resource,
      Organization,
      User,
      Gateway,
      GatewayTool,
      ToolCategory,
      OAuthClient,
      OAuthAuthorizationCode,
      OAuthAccessToken,
    ]),
    forwardRef(() => ToolsModule),
    ToolDiscoveryModule,
    forwardRef(() => GatewaysModule),
    PromotedSkillsModule,
    AuthorizationModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const secret = jwtSecretOrDevFallback(config.get<string>('JWT_SECRET'), 'McpModule');
        return {
          secret,
          signOptions: { issuer: 'almyty', audience: 'almyty-api', algorithm: 'HS256' },
          verifyOptions: { issuer: 'almyty', audience: 'almyty-api', algorithms: ['HS256'] },
        };
      },
    }),
  ],
  // The connector routes go first: their paths are fixed (`/oauth/...`,
  // the root `.well-known` documents) and must not be read as `/:org/:gateway`.
  controllers: [McpConnectorOAuthController, CompanySigninController, McpOAuthDiscoveryController, McpOAuthController, McpController, McpTransportController],
  providers: [
    McpToolHandler,
    McpContentHandler,
    McpServerRequestService,
    AlmytyMcpService,
    ManagementRouteInvoker,
    ManagementOperationsService,
    McpService,
    McpSessionService,
    UtcpService,
    GatewayResolverService,
    McpOAuthService,
    McpOAuthTokensHelper,
    McpOAuthCimdService,
    McpOAuthResolveHelper,
    McpConnectorAuthService,
    McpRootAuthGuard,
    SseTransport,
  ],
  exports: [
    AlmytyMcpService,
    McpService,
    McpSessionService,
    McpOAuthService,
    McpServerRequestService,
    UtcpService,
    GatewayResolverService,
    SseTransport,
  ],
})
export class McpModule {}
