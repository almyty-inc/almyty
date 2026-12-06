import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Gateway, GatewayStatus } from '../../../entities/gateway.entity';
import { getBaseUrl } from '../../../common/config/base-url';
import { GatewaysService } from '../../gateways/gateways.service';
import type { AuthenticationResult } from '../../gateways/gateway-auth.service';
import { GatewayResolverService } from './gateway-resolver.service';
import { McpOAuthTokensHelper } from './mcp-oauth-tokens.helper';
import { connectorResource, connectorWwwAuthenticate } from '../controllers/mcp-oauth-metadata';

/** Every access token the MCP authorization server mints starts with this. */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'almyty_at_';

/** The caller a connector token on `/mcp` names. */
export interface ConnectorIdentity {
  organizationId: string;
  userId: string;
  /** The organization's system gateway, whose tools the token reaches. */
  gateway: Gateway;
  /** What the system gateway's own auth said about the token. */
  auth: AuthenticationResult;
}

/** The OAuth access token a request bears, or null (JWTs and API keys are not). */
export function oauthBearerOf(req: any): string | null {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) ? token : null;
}

/**
 * The resource-server half of the connector: one MCP URL, `{base}/mcp`, for
 * every organization (design doc mcp-2026-07-28.md, surfaces).
 *
 * A connector token is an ordinary MCP OAuth token issued on the chosen
 * organization's system gateway (`/{org}/almyty`) with the resource
 * `{base}/mcp`. Presented to `/mcp`, it is checked by that gateway's own
 * auth pipeline (GatewayResolverService), so membership, expiry, revocation
 * and the org binding are exactly the system gateway's, and it serves that
 * organization's management tools and nothing else.
 */
@Injectable()
export class McpConnectorAuthService {
  constructor(
    private readonly configService: ConfigService,
    private readonly tokens: McpOAuthTokensHelper,
    private readonly resolver: GatewayResolverService,
    @InjectRepository(Gateway)
    private readonly gatewayRepository: Repository<Gateway>,
    private readonly moduleRef: ModuleRef,
  ) {}

  baseUrl(): string {
    return getBaseUrl(this.configService);
  }

  /** `{base}/mcp`, the audience of every connector token. */
  resource(): string {
    return connectorResource(this.baseUrl());
  }

  /** A 401 carrying the `/mcp` challenge (RFC 9728 section 5.1). */
  unauthorized(message: string, tokenPresented: boolean): HttpException {
    const exception = new UnauthorizedException(message);
    (exception as any).wwwAuthenticate = connectorWwwAuthenticate(
      this.baseUrl(),
      tokenPresented ? 'invalid_token' : undefined,
    );
    return exception;
  }

  /**
   * Give a refusal of a session or API key on `/mcp` the challenge that
   * starts an MCP client's sign-in. `invalid_token` only when a credential
   * was sent (RFC 6750 section 3.1).
   */
  withChallenge(error: unknown, req: any): unknown {
    if (error instanceof HttpException && error.getStatus() === HttpStatus.UNAUTHORIZED) {
      const headers = req?.headers ?? {};
      const presented = !!headers.authorization || !!headers['x-api-key'];
      (error as any).wwwAuthenticate = connectorWwwAuthenticate(this.baseUrl(), presented ? 'invalid_token' : undefined);
    }
    return error;
  }

  /** The organization and user a connector token on `/mcp` stands for. */
  async authenticate(token: string, req: any): Promise<ConnectorIdentity> {
    const validation = await this.tokens.validateAccessToken(token);
    // Only a token issued for `/mcp`. One issued for a gateway URL is that
    // gateway's (RFC 8707 audience), even on the same organization.
    if (!validation.valid || validation.resource !== this.resource() || !validation.organizationId || !validation.gatewayId) {
      throw this.unauthorized('Invalid or expired access token', true);
    }

    let resolved: Awaited<ReturnType<GatewayResolverService['resolveAndAuthenticate']>>;
    try {
      resolved = await this.resolver.resolveAndAuthenticate(validation.organizationId, '/almyty', req);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.UNAUTHORIZED) {
        throw this.unauthorized(error.message || 'Invalid or expired access token', true);
      }
      if (error instanceof HttpException && error.getStatus() === HttpStatus.NOT_FOUND) {
        throw this.unauthorized('Invalid or expired access token', true);
      }
      throw error;
    }

    const { gateway, auth } = resolved;
    if (!gateway.isSystem || gateway.id !== validation.gatewayId || !auth.userId) {
      throw this.unauthorized('Invalid or expired access token', true);
    }
    return { organizationId: gateway.organizationId, userId: auth.userId, gateway, auth };
  }

  /** The organization's system gateway, made if it is missing. */
  async systemGatewayFor(organizationId: string): Promise<Gateway> {
    const existing = await this.gatewayRepository.findOne({
      where: { organizationId, isSystem: true, endpoint: '/almyty' },
    });
    if (existing) {
      if (existing.status !== GatewayStatus.ACTIVE) {
        throw new HttpException(
          { error: 'access_denied', error_description: 'This organization has its almyty MCP server turned off' },
          HttpStatus.FORBIDDEN,
        );
      }
      return existing;
    }
    return this.moduleRef.get(GatewaysService, { strict: false }).ensureSystemGateway(organizationId);
  }
}
