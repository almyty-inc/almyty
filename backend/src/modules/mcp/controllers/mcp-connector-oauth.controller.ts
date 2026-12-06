import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Response } from 'express';
import { In, Repository } from 'typeorm';

import { Organization } from '../../../entities/organization.entity';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { McpOAuthService } from '../services/mcp-oauth.service';
import { McpConnectorAuthService } from '../services/mcp-connector-auth.service';
import {
  isMetadataDocumentClientId,
  registrationApplicationType,
  validateRedirectUri,
} from '../services/mcp-oauth-helpers.helper';
import { McpOAuthResolveHelper } from './mcp-oauth-resolve.helper';
import {
  connectorAuthorizationServerMetadata,
  connectorIssuer,
  connectorProtectedResourceMetadata,
  gatewayAcceptsMetadataDocuments,
} from './mcp-oauth-metadata';

/** `https://api.example/mcp/` and `https://api.example/mcp` name one resource. */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/**
 * The connector authorization server: the OAuth half of `{base}/mcp`, the
 * one MCP URL a user adds to a chat app's connector directory.
 *
 * It is the gateway authorization server (McpOAuthController) without an
 * organization or gateway in the URL. The same service issues the same
 * codes and tokens; the differences are:
 *   - the issuer is the API origin, so discovery is at the RFC 8414 and
 *     RFC 9728 root paths;
 *   - clients register here with no gateway or organization
 *     (findConnectorClient), or come as Client ID Metadata Documents;
 *   - the user picks the organization on the consent page, and the code
 *     is issued on that organization's system gateway (`/{org}/almyty`)
 *     with the resource `{base}/mcp`;
 *   - the token endpoint finds codes and refresh tokens by that resource.
 * The per-gateway routes are untouched.
 */
@Controller()
export class McpConnectorOAuthController {
  private readonly logger = new Logger(McpConnectorOAuthController.name);

  constructor(
    private readonly mcpOAuthService: McpOAuthService,
    private readonly connector: McpConnectorAuthService,
    private readonly resolve: McpOAuthResolveHelper,
    @InjectRepository(Organization)
    private readonly organizationRepository: Repository<Organization>,
  ) {}

  // ---------------------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------------------

  /** RFC 9728 for `{base}/mcp`, at the root location... */
  @Get('.well-known/oauth-protected-resource')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Content-Type', 'application/json')
  protectedResourceMetadata() {
    return connectorProtectedResourceMetadata(this.connector.baseUrl());
  }

  /** ...and at the path-inserted one (RFC 9728 section 3.1) the `/mcp` challenge names. */
  @Get('.well-known/oauth-protected-resource/mcp')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Content-Type', 'application/json')
  mcpProtectedResourceMetadata() {
    return connectorProtectedResourceMetadata(this.connector.baseUrl());
  }

  /** RFC 8414 for the connector issuer, which is the API origin. */
  @Get('.well-known/oauth-authorization-server')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Content-Type', 'application/json')
  authorizationServerMetadata() {
    return connectorAuthorizationServerMetadata(this.connector.baseUrl());
  }

  // ---------------------------------------------------------------------------
  // Authorization
  // ---------------------------------------------------------------------------

  /** GET: signed out to the login page (sign-up keeps the way back), signed in to consent. */
  @Get('oauth/authorize')
  @Header('Cache-Control', 'no-store')
  async authorize(
    @Query('response_type') responseType: string,
    @Query('client_id') clientId: string,
    @Query('redirect_uri') redirectUri: string,
    @Query('code_challenge') codeChallenge: string,
    @Query('code_challenge_method') codeChallengeMethod: string,
    @Query('scope') scope: string,
    @Query('state') state: string,
    @Query('resource') resource: string,
    @Req() req: any,
    @Res() res: Response,
  ) {
    this.assertAuthorizationRequest(responseType, clientId, redirectUri, codeChallenge, codeChallengeMethod);
    this.checkResource(resource);
    this.assertClientAccepted(clientId);

    const query = new URLSearchParams({
      response_type: responseType,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      ...(scope ? { scope } : {}),
      ...(state ? { state } : {}),
      ...(resource ? { resource } : {}),
    }).toString();

    const user = await this.resolve.tryExtractUser(req);
    if (!user) {
      const returnTo = `${this.connector.baseUrl()}/oauth/authorize?${query}`;
      return res.redirect(302, `${this.resolve.getFrontendUrl()}/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    }

    // Validate before the user sees anything: an unknown client or an
    // unregistered redirect URI never reaches the consent page.
    await this.mcpOAuthService.getConsentInfo(clientId, null, redirectUri, scope);
    this.logger.log(`Connector authorize: client=${clientId}`);
    return res.redirect(302, `${this.resolve.getFrontendUrl()}/oauth/consent?${query}`);
  }

  /** What the consent page shows: the client, the scopes and the user's organizations. */
  @Get('oauth/consent-info')
  @Header('Cache-Control', 'no-store')
  async consentInfo(
    @Query('client_id') clientId: string,
    @Query('redirect_uri') redirectUri: string,
    @Query('scope') scope: string,
    @Req() req: any,
    @Res() res: Response,
  ) {
    const user = await this.resolve.tryExtractUser(req);
    if (!user) {
      return res.status(HttpStatus.UNAUTHORIZED).json({ error: 'unauthorized', error_description: 'Login required' });
    }
    if (!clientId || !redirectUri) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        error: 'invalid_request',
        error_description: 'client_id and redirect_uri are required',
      });
    }
    try {
      this.assertClientAccepted(clientId);
      const info = await this.mcpOAuthService.getConsentInfo(clientId, null, redirectUri, scope);
      return res.json({
        clientName: info.clientName,
        clientHost: info.clientHost ?? null,
        gatewayName: 'almyty',
        scopes: info.scopes,
        issuer: connectorIssuer(this.connector.baseUrl()),
        organizations: await this.organizationsOf(user),
      });
    } catch (e: any) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        error: 'invalid_request',
        error_description: e?.message || 'Invalid authorization request',
      });
    }
  }

  /** POST: the consent page's approval, for the organization the user picked. */
  @Post('oauth/authorize')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  async authorizePost(@Body() body: any, @Req() req: any) {
    const user = req.user;
    const userId = McpOAuthResolveHelper.userIdOf(user);
    const organizationId = typeof body?.organization_id === 'string' ? body.organization_id : '';
    const clientId = body?.client_id;

    this.assertAuthorizationRequest(
      body?.response_type,
      clientId,
      body?.redirect_uri,
      body?.code_challenge,
      body?.code_challenge_method,
    );
    this.checkResource(body?.resource);
    this.assertClientAccepted(clientId);
    if (!organizationId) {
      throw new HttpException(
        { error: 'invalid_request', error_description: 'organization_id is required' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const isMember = (user?.organizations ?? []).some((o: any) => o?.id === organizationId);
    if (!userId || !isMember) {
      throw new HttpException(
        { error: 'access_denied', error_description: 'You are not a member of this organization' },
        HttpStatus.FORBIDDEN,
      );
    }

    const gateway = await this.connector.systemGatewayFor(organizationId);
    const code = await this.mcpOAuthService.createAuthorizationCode(clientId, userId, gateway.id, organizationId, {
      redirectUri: body.redirect_uri,
      codeChallenge: body.code_challenge,
      codeChallengeMethod: body.code_challenge_method,
      scope: body.scope || undefined,
      // Every connector code is for `/mcp`, asked for or not: that is
      // what the token endpoint and `/mcp` find it by.
      resource: this.connector.resource(),
      connectorClient: true,
    });
    this.logger.log(`Connector code issued: client=${clientId}, org=${organizationId}`);

    return {
      code,
      ...(body.state ? { state: body.state } : {}),
      iss: connectorIssuer(this.connector.baseUrl()),
    };
  }

  // ---------------------------------------------------------------------------
  // Token, registration, revocation
  // ---------------------------------------------------------------------------

  @Post('oauth/token')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Header('Content-Type', 'application/json')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async token(@Body() body: any) {
    const grantType = body?.grant_type;
    const clientId = body?.client_id;
    const resource = this.connector.resource();

    if (grantType === 'authorization_code') {
      const { code, redirect_uri, code_verifier, client_secret } = body;
      if (!code || !redirect_uri || !code_verifier || !clientId) {
        throw new HttpException(
          {
            error: 'invalid_request',
            error_description: 'Missing required parameters: code, redirect_uri, code_verifier, client_id',
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      const asked = typeof body.resource === 'string' ? withoutTrailingSlashes(body.resource) : undefined;
      return this.mcpOAuthService.exchangeCode(
        code,
        clientId,
        code_verifier,
        redirect_uri,
        null as any,
        client_secret,
        asked,
        resource,
      );
    }

    if (grantType === 'refresh_token') {
      const { refresh_token, client_secret } = body;
      if (!refresh_token || !clientId) {
        throw new HttpException(
          { error: 'invalid_request', error_description: 'Missing required parameters: refresh_token, client_id' },
          HttpStatus.BAD_REQUEST,
        );
      }
      return this.mcpOAuthService.refreshToken(refresh_token, clientId, null as any, client_secret, resource);
    }

    throw new HttpException(
      {
        error: grantType ? 'unsupported_grant_type' : 'invalid_request',
        error_description: grantType
          ? 'Only authorization_code and refresh_token grant types are supported'
          : 'grant_type is required',
      },
      HttpStatus.BAD_REQUEST,
    );
  }

  /** RFC 7591, with the gateway registration's limits. */
  @Post('oauth/register')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Header('Content-Type', 'application/json')
  async register(@Body() body: any, @Res() res: Response) {
    if (!body?.client_name || !body?.redirect_uris?.length) {
      throw new HttpException(
        { error: 'invalid_client_metadata', error_description: 'client_name and redirect_uris are required' },
        HttpStatus.BAD_REQUEST,
      );
    }
    for (const uri of body.redirect_uris) {
      try {
        validateRedirectUri(uri, registrationApplicationType(body));
      } catch (e: any) {
        throw new HttpException(
          { error: 'invalid_client_metadata', error_description: `${e?.message ?? 'Invalid redirect_uri'}: ${uri}` },
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    const registered = await this.mcpOAuthService.registerClient(null, null, {
      client_name: body.client_name,
      redirect_uris: body.redirect_uris,
      grant_types: body.grant_types || ['authorization_code', 'refresh_token'],
      response_types: body.response_types || ['code'],
      token_endpoint_auth_method: body.token_endpoint_auth_method || 'none',
      ...(body.scope !== undefined ? { scope: body.scope } : {}),
      ...(body.application_type !== undefined ? { application_type: body.application_type } : {}),
    });
    this.logger.log(`Connector client registered: ${registered.client_id} (${body.client_name})`);
    return res.status(HttpStatus.CREATED).json(registered);
  }

  /** RFC 7009: always 200. */
  @Post('oauth/revoke')
  async revoke(@Body() body: any, @Res() res: Response) {
    if (body?.token && body?.client_id) {
      try {
        await this.mcpOAuthService.revokeToken(
          body.token,
          body.client_id,
          null as any,
          body.client_secret,
          this.connector.resource(),
        );
      } catch {
        // RFC 7009: the answer is 200 either way.
      }
    }
    return res.status(HttpStatus.OK).json({});
  }

  // ---------------------------------------------------------------------------

  private assertAuthorizationRequest(
    responseType: unknown,
    clientId: unknown,
    redirectUri: unknown,
    codeChallenge: unknown,
    codeChallengeMethod: unknown,
  ): void {
    if (!responseType || !clientId || !redirectUri || !codeChallenge || !codeChallengeMethod) {
      throw new HttpException(
        {
          error: 'invalid_request',
          error_description:
            'Missing required parameters: response_type, client_id, redirect_uri, code_challenge, code_challenge_method',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (responseType !== 'code') {
      throw new HttpException(
        { error: 'unsupported_response_type', error_description: 'Only response_type=code is supported (OAuth 2.1)' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (codeChallengeMethod !== 'S256') {
      throw new HttpException(
        {
          error: 'invalid_request',
          error_description: 'Only code_challenge_method=S256 is supported (OAuth 2.1 requires PKCE with S256)',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** RFC 8707: absent, or `{base}/mcp`. Anything else is `invalid_target`. */
  private checkResource(resource: unknown): void {
    if (resource === undefined || resource === null || resource === '') return;
    const given = typeof resource === 'string' ? withoutTrailingSlashes(resource) : '';
    if (given !== this.connector.resource()) {
      throw new HttpException(
        { error: 'invalid_target', error_description: 'resource is not this server' },
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** A metadata-document client only while the server accepts them. */
  private assertClientAccepted(clientId: string): void {
    if (isMetadataDocumentClientId(clientId) && !gatewayAcceptsMetadataDocuments(null)) {
      throw new HttpException(
        { error: 'invalid_client', error_description: 'This server accepts registered clients only' },
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** The organizations the signed-in user is an active member of, for the picker. */
  private async organizationsOf(user: any): Promise<Array<{ id: string; name: string; slug: string | null; role: string | null }>> {
    const memberships: Array<{ id?: string; role?: string }> = (user?.organizations ?? []).filter((o: any) => o?.id);
    if (memberships.length === 0) return [];
    const orgs = await this.organizationRepository.find({
      where: { id: In(memberships.map((m) => m.id as string)) },
      select: { id: true, name: true, slug: true },
    });
    const byId = new Map(orgs.map((o) => [o.id, o]));
    return memberships
      .filter((m) => byId.has(m.id as string))
      .map((m) => {
        const org = byId.get(m.id as string)!;
        return { id: org.id, name: org.name, slug: org.slug ?? null, role: m.role ?? null };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
