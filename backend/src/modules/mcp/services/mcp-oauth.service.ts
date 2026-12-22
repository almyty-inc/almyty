import type { CompanyGrant } from '../../gateways/company-signin.service';
import {
  Injectable,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import * as crypto from 'crypto';

import { OAuthClient } from '../../../entities/oauth-client.entity';
import { OAuthAuthorizationCode } from '../../../entities/oauth-authorization-code.entity';
import {
  OAuthApplicationType,
  hashValue,
  isMetadataDocumentClientId,
  redirectUriMatches,
  registrationApplicationType,
  validateRedirectUri,
} from './mcp-oauth-helpers.helper';
import { McpOAuthTokensHelper } from './mcp-oauth-tokens.helper';
import { McpOAuthCimdService } from './mcp-oauth-cimd.service';
import { MCP_OAUTH_SCOPES } from './mcp-oauth-scopes';

// --- Interfaces ---

export interface RegisterClientDto {
  client_name: string;
  redirect_uris: string[];
  grant_types?: string[];
  response_types?: string[];
  token_endpoint_auth_method?: string;
  scope?: string;
  /** OIDC / RFC 7591: 'web' (https redirects) or 'native' (loopback, private-use schemes). */
  application_type?: string;
}

export interface ClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope: string;
  application_type?: OAuthApplicationType;
  client_id_issued_at: number;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface TokenValidationResult {
  valid: boolean;
  clientId?: string;
  userId?: string;
  gatewayId?: string;
  organizationId?: string;
  scope?: string;
}

// --- Constants ---

const AUTHORIZATION_CODE_LIFETIME_SECONDS = 600; // 10 minutes

export { MCP_OAUTH_SCOPES } from './mcp-oauth-scopes';

/**
 * The scope a grant carries: what was asked for, provided every part of
 * it is in the client's registered scope, or the registered scope when
 * nothing was asked for. Anything outside it is `invalid_scope`, not
 * silently widened or narrowed, so the consent screen shows exactly what
 * the token will hold.
 */
export function grantedScope(client: Pick<OAuthClient, 'scope'>, requested?: string | null): string {
  const registered = (client.scope ?? '').split(/\s+/).filter(Boolean);
  const asked = (requested ?? '').split(/\s+/).filter(Boolean);
  if (asked.length === 0) {
    if (registered.length === 0) throw new BadRequestException('invalid_scope: the client registered no scope');
    return registered.join(' ');
  }
  const outside = asked.filter((s) => !registered.includes(s));
  if (outside.length > 0) {
    throw new BadRequestException(`invalid_scope: not registered for this client: ${outside.join(' ')}`);
  }
  return [...new Set(asked)].join(' ');
}

const ALLOWED_GRANT_TYPES = ['authorization_code', 'refresh_token'];
const ALLOWED_RESPONSE_TYPES = ['code'];
const ALLOWED_AUTH_METHODS = ['none', 'client_secret_post'];

/**
 * Hard caps on dynamic-client-registration input so the public
 * `/register` endpoint can't be turned into a DoS / storage-fill
 * vector. RFC 7591 is client-friendly by design — the authorization
 * server is supposed to accept registrations from anyone — which
 * makes these limits the only thing between a crafted loop and an
 * unbounded grow of the `oauth_clients` table.
 *
 * Values picked to be comfortably above any legitimate client
 * (a real OAuth client rarely has >5 redirect URIs or a client
 * name longer than a few dozen chars) and low enough that a
 * single attacker can't exhaust a commodity database.
 */
const MAX_CLIENT_NAME_LENGTH = 255;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_REDIRECT_URIS_PER_CLIENT = 20;
const MAX_CLIENTS_PER_GATEWAY = 500;
/** The connector authorization server's shared pool (see registerClient). */
const MAX_CONNECTOR_CLIENTS = 10000;

/**
 * Authorization-server half of MCP OAuth 2.1: dynamic client
 * registration, consent validation and authorization-code issuance. The
 * two discovery documents are served by McpOAuthController and
 * McpOAuthDiscoveryController, from MCP_OAUTH_SCOPES.
 */
@Injectable()
export class McpOAuthService {
  private readonly logger = new Logger(McpOAuthService.name);

  constructor(
    @InjectRepository(OAuthClient)
    private oauthClientRepository: Repository<OAuthClient>,
    @InjectRepository(OAuthAuthorizationCode)
    private oauthCodeRepository: Repository<OAuthAuthorizationCode>,
    private readonly tokens: McpOAuthTokensHelper,
    // Optional so positional unit tests can construct the service; Nest
    // always injects it. Without it an https client_id is an unknown client.
    @Optional() private readonly cimd?: McpOAuthCimdService,
  ) {}

  // -----------------------------------------------------------------------
  // 3. Dynamic Client Registration (RFC 7591)
  // -----------------------------------------------------------------------
  // -----------------------------------------------------------------------
  // 3. Dynamic Client Registration (RFC 7591)
  // -----------------------------------------------------------------------

  async registerClient(
    gatewayId: string | null,
    organizationId: string | null,
    dto: RegisterClientDto,
  ): Promise<ClientRegistrationResponse> {
    // Input caps — defence against unbounded registration payloads.
    // See MAX_* constants at the top of this file for rationale.
    if (typeof dto.client_name !== 'string' || dto.client_name.length === 0) {
      throw new BadRequestException('client_name is required');
    }
    if (dto.client_name.length > MAX_CLIENT_NAME_LENGTH) {
      throw new BadRequestException(
        `client_name exceeds ${MAX_CLIENT_NAME_LENGTH} characters`,
      );
    }

    // Validate redirect URIs
    if (!dto.redirect_uris || dto.redirect_uris.length === 0) {
      throw new BadRequestException('At least one redirect_uri is required');
    }
    if (dto.redirect_uris.length > MAX_REDIRECT_URIS_PER_CLIENT) {
      throw new BadRequestException(
        `Too many redirect_uris (max ${MAX_REDIRECT_URIS_PER_CLIENT})`,
      );
    }

    // application_type decides which redirect URIs are allowed (an
    // all-loopback registration without one is native, see the helper).
    const applicationType: OAuthApplicationType = registrationApplicationType(dto);

    for (const uri of dto.redirect_uris) {
      if (typeof uri !== 'string' || uri.length === 0) {
        throw new BadRequestException('redirect_uri must be a non-empty string');
      }
      if (uri.length > MAX_REDIRECT_URI_LENGTH) {
        throw new BadRequestException(
          `redirect_uri exceeds ${MAX_REDIRECT_URI_LENGTH} characters`,
        );
      }
      validateRedirectUri(uri, applicationType);
    }

    // Per-gateway quota, so a loop of registrations cannot grow the
    // table without bound.
    //
    // Registration is anonymous, so a plain refusal at the cap handed the
    // gateway to whoever filled it first: 500 throwaway registrations and
    // no real client could ever register again. A client nobody has ever
    // authorized (no authorization code was issued to it) holds no grant
    // and serves no one, so at the cap the oldest such clients make room.
    // Only a gateway whose every slot belongs to an authorized client
    // refuses.
    //
    // A null gateway is the connector authorization server: its clients
    // (no gateway, no organization, not a metadata document) share one
    // pool, larger because every directory user's client lands in it.
    const connector = gatewayId === null;
    const cap = connector ? MAX_CONNECTOR_CLIENTS : MAX_CLIENTS_PER_GATEWAY;
    const existingCount = await this.oauthClientRepository.count({
      where: connector
        ? { gatewayId: IsNull(), organizationId: IsNull(), isMetadataDocument: false, isActive: true }
        : { gatewayId, isActive: true },
    });
    if (existingCount >= cap) {
      const surplus = existingCount - cap + 1;
      const query = this.oauthClientRepository
        .createQueryBuilder('client')
        .select(['client.id']);
      if (connector) {
        query.where(
          'client.gatewayId IS NULL AND client.organizationId IS NULL AND client.isMetadataDocument = false AND client.isActive = true',
        );
      } else {
        query.where('client.gatewayId = :gatewayId AND client.isActive = true', { gatewayId });
      }
      const unused = await query
        .andWhere(
          'NOT EXISTS (SELECT 1 FROM oauth_authorization_codes code WHERE code.\"clientId\" = client.\"clientId\")',
        )
        .orderBy('client.createdAt', 'ASC')
        .limit(surplus)
        .getMany();
      if (unused.length < surplus) {
        throw new BadRequestException(
          `Gateway has reached the maximum of ${MAX_CLIENTS_PER_GATEWAY} registered OAuth clients`,
        );
      }
      await this.oauthClientRepository.update({ id: In(unused.map((client) => client.id)) }, { isActive: false });
    }

    // Validate grant types
    const grantTypes = dto.grant_types ?? ['authorization_code'];
    for (const gt of grantTypes) {
      if (!ALLOWED_GRANT_TYPES.includes(gt)) {
        throw new BadRequestException(`Unsupported grant_type: ${gt}`);
      }
    }

    // Validate response types
    const responseTypes = dto.response_types ?? ['code'];
    for (const rt of responseTypes) {
      if (!ALLOWED_RESPONSE_TYPES.includes(rt)) {
        throw new BadRequestException(`Unsupported response_type: ${rt}`);
      }
    }

    // Validate token endpoint auth method
    const authMethod = dto.token_endpoint_auth_method ?? 'none';
    if (!ALLOWED_AUTH_METHODS.includes(authMethod)) {
      throw new BadRequestException(
        `Unsupported token_endpoint_auth_method: ${authMethod}`,
      );
    }

    // Generate client credentials
    const clientId = `mcp_client_${crypto.randomBytes(24).toString('base64url')}`;

    let clientSecret: string | undefined;
    let clientSecretHash: string | undefined;
    if (authMethod === 'client_secret_post') {
      clientSecret = crypto.randomBytes(48).toString('base64url');
      clientSecretHash = hashValue(clientSecret);
    }

    // A client registers from the vocabulary the metadata advertises and
    // nothing else; every later grant is bounded by what it registered.
    const requestedScopes = dto.scope?.split(/\s+/).filter(Boolean) ?? [];
    const unknownScopes = requestedScopes.filter((s) => !MCP_OAUTH_SCOPES.includes(s));
    if (unknownScopes.length > 0) {
      throw new BadRequestException(`Unsupported scope: ${unknownScopes.join(' ')}`);
    }
    const scope = (requestedScopes.length ? requestedScopes : MCP_OAUTH_SCOPES).join(' ');

    const client = this.oauthClientRepository.create({
      clientId,
      clientSecretHash: clientSecretHash ?? null,
      clientName: dto.client_name,
      redirectUris: dto.redirect_uris,
      grantTypes: grantTypes,
      responseTypes: responseTypes,
      tokenEndpointAuthMethod: authMethod,
      scope,
      gatewayId,
      organizationId,
      isActive: true,
      applicationType,
    });

    await this.oauthClientRepository.save(client);

    this.logger.log(
      `OAuth client registered: ${clientId} for gateway ${gatewayId}`,
    );

    const response: ClientRegistrationResponse = {
      client_id: clientId,
      client_name: dto.client_name,
      redirect_uris: dto.redirect_uris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      scope,
      application_type: applicationType,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };

    if (clientSecret) {
      response.client_secret = clientSecret;
    }

    return response;
  }


  // -----------------------------------------------------------------------
  // 3c. Consent info — validate a pending authorization request and return
  // the human-facing details the consent screen needs. Validates the same
  // way createAuthorizationCode does (client active for this gateway,
  // redirect_uri registered) so the consent screen never displays — and a
  // user can never approve — a request that the code-issuing step would
  // reject. Returns NO secrets.
  // -----------------------------------------------------------------------
  async getConsentInfo(
    clientId: string,
    gatewayId: string | null,
    redirectUri: string,
    scope?: string,
  ): Promise<{ clientName: string; scopes: string[]; clientHost?: string | null }> {
    const client = await this.clientFor(clientId, gatewayId);
    if (!redirectUriMatches(client.redirectUris, redirectUri)) {
      throw new BadRequestException('redirect_uri does not match any registered URI');
    }
    const scopes = grantedScope(client, scope).split(' ');
    // A metadata-document client names itself, so the consent screen shows
    // where that name came from next to it (design doc, decision 8).
    const clientHost = client.isMetadataDocument ? new URL(client.clientId).host : null;
    return { clientName: client.clientName, scopes, clientHost };
  }

  /**
   * The client an authorization request names: registered on this gateway,
   * or, for an https client_id, the client its metadata document describes
   * (fetched and stored by McpOAuthCimdService).
   *
   * A null gateway is the connector authorization server
   * (mcp-connector-oauth.controller.ts): the client is one registered there,
   * with no gateway and no organization.
   */
  private async clientFor(clientId: string, gatewayId: string | null): Promise<OAuthClient> {
    if (isMetadataDocumentClientId(clientId)) {
      if (!this.cimd) throw new BadRequestException('Invalid or inactive client');
      return this.cimd.resolveClient(clientId);
    }
    const client = await this.oauthClientRepository.findOne({
      where: gatewayId === null
        ? { clientId, gatewayId: IsNull(), organizationId: IsNull(), isMetadataDocument: false, isActive: true }
        : { clientId, gatewayId, isActive: true },
    });
    if (!client) {
      throw new BadRequestException('Invalid or inactive client');
    }
    return client;
  }
  // -----------------------------------------------------------------------
  // 4. Create Authorization Code
  // -----------------------------------------------------------------------

  async createAuthorizationCode(
    clientId: string,
    userId: string,
    gatewayId: string,
    organizationId: string,
    params: {
      redirectUri: string;
      scope?: string;
      codeChallenge: string;
      codeChallengeMethod: string;
      state?: string;
      /** RFC 8707 resource indicator the client asked for, already checked by the caller. */
      resource?: string;
      companyGrant?: CompanyGrant;
      /**
       * The client was registered with the connector authorization server,
       * not on `gatewayId`. The code is still issued on `gatewayId` (the
       * chosen organization's system gateway).
       */
      connectorClient?: boolean;
    },
  ): Promise<string> {
    // Validate client: registered on this gateway, or a metadata document.
    const client = await this.clientFor(clientId, params.connectorClient ? null : gatewayId);

    // Validate redirect URI matches a registered URI
    if (!redirectUriMatches(client.redirectUris, params.redirectUri)) {
      throw new BadRequestException(
        'redirect_uri does not match any registered URI',
      );
    }

    // Only S256 is supported
    if (params.codeChallengeMethod !== 'S256') {
      throw new BadRequestException(
        'Only S256 code_challenge_method is supported',
      );
    }

    // Generate the raw authorization code
    const rawCode = crypto.randomBytes(32).toString('base64url');
    const codeHash = hashValue(rawCode);

    const expiresAt = new Date(
      Date.now() + AUTHORIZATION_CODE_LIFETIME_SECONDS * 1000,
    );

    const authCode = this.oauthCodeRepository.create({
      codeHash,
      clientId: client.clientId,
      userId,
      companyGrant: params.companyGrant ?? null,
      gatewayId,
      organizationId,
      redirectUri: params.redirectUri,
      scope: grantedScope(client, params.scope),
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
      resource: params.resource ?? null,
      expiresAt,
      isUsed: false,
    });

    await this.oauthCodeRepository.save(authCode);

    this.logger.log(
      `Authorization code created for client ${clientId}, user ${userId}`,
    );

    return rawCode;
  }


  // ── Delegations to McpOAuthTokensHelper ─────────────────────────────────

  exchangeCode(...args: Parameters<McpOAuthTokensHelper['exchangeCode']>) {
    return this.tokens.exchangeCode(...args);
  }

  refreshToken(...args: Parameters<McpOAuthTokensHelper['refreshToken']>) {
    return this.tokens.refreshToken(...args);
  }

  validateAccessToken(...args: Parameters<McpOAuthTokensHelper['validateAccessToken']>) {
    return this.tokens.validateAccessToken(...args);
  }

  revokeToken(...args: Parameters<McpOAuthTokensHelper['revokeToken']>) {
    return this.tokens.revokeToken(...args);
  }

  generateTokenPair(...args: Parameters<McpOAuthTokensHelper['generateTokenPair']>) {
    return this.tokens.generateTokenPair(...args);
  }
}
