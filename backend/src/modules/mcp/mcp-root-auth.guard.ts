import { CanActivate, ExecutionContext, Inject, Injectable, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ADVANCED_RBAC_HOOK, AdvancedRbacHook } from '../../common/ee-hooks/ee-hooks';
import { McpConnectorAuthService, oauthBearerOf } from './services/mcp-connector-auth.service';

/**
 * The gate on `POST /mcp`.
 *
 * A session or API key goes through JwtAuthGuard and RolesGuard (with the
 * route's @Roles) exactly as before, and reaches the org's tools. A refusal
 * now carries the RFC 9728 challenge, so an MCP client that arrives with
 * nothing knows where to sign in.
 *
 * An MCP OAuth access token (the connector flow) is checked by
 * McpConnectorAuthService instead and reaches the chosen organization's
 * management tools, with the permission checks those tools make for the
 * user, as on `/{org}/almyty`. The identity is put on `req.mcpConnector`.
 */
@Injectable()
export class McpRootAuthGuard implements CanActivate {
  private readonly session: JwtAuthGuard;
  private readonly roles: RolesGuard;

  constructor(
    reflector: Reflector,
    private readonly connector: McpConnectorAuthService,
    @Optional() @Inject(ADVANCED_RBAC_HOOK) rbacHook?: AdvancedRbacHook,
  ) {
    this.session = new JwtAuthGuard(reflector);
    this.roles = new RolesGuard(reflector, rbacHook);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();

    const token = oauthBearerOf(req);
    if (token) {
      req.mcpConnector = await this.connector.authenticate(token, req);
      return true;
    }

    let allowed: boolean;
    try {
      allowed = (await this.session.canActivate(context)) as boolean;
    } catch (error) {
      throw this.connector.withChallenge(error, req);
    }
    if (!allowed) throw this.connector.unauthorized('Authentication required', false);
    return this.roles.canActivate(context);
  }
}
