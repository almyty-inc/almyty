import { CompanySigninService, type CompanyGrant } from '../../gateways/company-signin.service';
import {
  BadRequestException,
  Injectable,
  Logger,
  UnauthorizedException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';

import { OAuthAuthorizationCode } from '../../../entities/oauth-authorization-code.entity';
import { OAuthAccessToken } from '../../../entities/oauth-access-token.entity';
import { OAuthClient } from '../../../entities/oauth-client.entity';
import { User } from '../../../entities/user.entity';
import { hasEffectiveMembership } from '../../../common/authorization/membership';
import { findConnectorClient, findGatewayClient, hashValue, verifyClientAuth } from './mcp-oauth-helpers.helper';

const ACCESS_TOKEN_LIFETIME_SECONDS = 3600;
const REFRESH_TOKEN_LIFETIME_SECONDS = 30 * 24 * 3600;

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
  /** RFC 8707 audience the token was issued for. */
  resource?: string | null;
}

/**
 * Token-management half of McpOAuthService:
 *   exchangeCode (authorization_code grant)
 *   refreshToken (refresh_token grant)
 *   validateAccessToken (used by request-time auth)
 *   revokeToken (RFC 7009)
 *   generateTokenPair (internal)
 *
 * Split out so the main service can stay focused on
 * metadata + dynamic client registration + authorization-code
 * issuance.
 */
@Injectable()
export class McpOAuthTokensHelper {
  private readonly logger = new Logger(McpOAuthTokensHelper.name);

  constructor(
    @InjectRepository(OAuthClient)
    private readonly oauthClientRepository: Repository<OAuthClient>,
    @InjectRepository(OAuthAuthorizationCode)
    private readonly oauthCodeRepository: Repository<OAuthAuthorizationCode>,
    @InjectRepository(OAuthAccessToken)
    private readonly oauthTokenRepository: Repository<OAuthAccessToken>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @Optional() private readonly companySignin?: CompanySigninService,
  ) {}

  /**
   * Is the user a token would be issued to still an active member of the
   * organization it would be issued in?
   *
   * A token is a member's delegation. Removing a member used to leave
   * their refresh tokens rotating into fresh pairs indefinitely, and a
   * code approved moments before the removal still redeemed.
   */
  private async holderIsMember(userId: string | null | undefined, organizationId: string): Promise<boolean> {
    if (!userId) return false;
    const user = await this.userRepository.findOne({
      where: { id: userId },
      relations: { organizationMemberships: true },
    });
    return !!user && user.isActive && hasEffectiveMembership(user.organizationMemberships, organizationId);
  }

  /**
   * `connectorResource` is set by the connector authorization server
   * (mcp-connector-oauth.controller.ts), which has no gateway in its URL:
   * the client is then a connector client and the code is the one bound to
   * that resource (`{base}/mcp`), whatever organization's gateway it names.
   * Left out, everything is looked up on `gatewayId` exactly as before.
   */
  async exchangeCode(
    codeValue: string,
    clientId: string,
    codeVerifier: string,
    redirectUri: string,
    gatewayId: string,
    clientSecret?: string,
    resource?: string,
    connectorResource?: string,
  ): Promise<TokenResponse> {
    const client = connectorResource
      ? await findConnectorClient(this.oauthClientRepository, clientId)
      : await findGatewayClient(this.oauthClientRepository, clientId, gatewayId);
    if (!client) {
      throw new UnauthorizedException('Invalid client');
    }
    verifyClientAuth(client, clientSecret);

    const codeHash = hashValue(codeValue);

    const authCode = await this.oauthCodeRepository.findOne({
      where: connectorResource
        ? { codeHash, clientId, resource: connectorResource }
        : { codeHash, clientId, gatewayId },
    });

    if (!authCode) {
      throw new UnauthorizedException('Invalid authorization code');
    }

    if (authCode.isUsed) {
      this.logger.warn(
        `Authorization code replay detected for client ${clientId} — revoking issued tokens for this user+gateway`,
      );
      await this.revokeForReusedCode(authCode);
      throw new UnauthorizedException('Authorization code has already been used');
    }

    if (new Date() > authCode.expiresAt) {
      throw new UnauthorizedException('Authorization code has expired');
    }

    if (authCode.redirectUri !== redirectUri) {
      throw new BadRequestException('redirect_uri mismatch');
    }

    // RFC 8707 section 2.2: a resource named at the token endpoint has to
    // be the one the grant was authorized for.
    if (resource !== undefined && resource !== '' && resource !== authCode.resource) {
      throw new BadRequestException('invalid_target: resource does not match the authorization');
    }

    const computedChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    if (computedChallenge !== authCode.codeChallenge) {
      throw new UnauthorizedException('PKCE verification failed');
    }

    const claim = await this.oauthCodeRepository.update(
      { id: authCode.id, isUsed: false },
      { isUsed: true },
    );
    if (claim.affected !== 1) {
      // Two redemptions of one code raced and this one lost. A code
      // presented twice is treated as stolen (OAuth 2.1 section 4.1.3):
      // what the winner was issued is revoked too, not only this attempt.
      this.logger.warn(`Lost race on authorization code consumption for client ${clientId} — revoking issued tokens`);
      await this.revokeForReusedCode(authCode);
      throw new UnauthorizedException('Authorization code has already been used');
    }

    if (!(authCode.companyGrant ? await this.companySignin?.validGrant(authCode.gatewayId, authCode.companyGrant) : await this.holderIsMember(authCode.userId, authCode.organizationId))) {
      this.logger.warn(`Code exchange refused for client ${clientId}: holder is no longer a member of the organization`);
      throw new UnauthorizedException('Invalid authorization code');
    }

    // The token's audience is the resource the user authorized (RFC 8707),
    // carried on the code. This passed `redirectUri`, so every token's
    // `resource` column named the client's own callback URL.
    const tokens = await this.generateTokenPair(
      authCode.clientId,
      authCode.gatewayId,
      authCode.organizationId,
      authCode.userId,
      authCode.scope,
      authCode.resource ?? undefined,
      undefined,
      authCode.companyGrant,
    );

    // A losing redemption can finish its revocation before this pair was
    // written. It marks the code first, so a mark found here after the
    // write means this pair was minted from a reused code: revoke it. If
    // the mark lands after this read, the loser's revocation runs after
    // the pair exists and catches it. Either way no pair survives.
    const after = await this.oauthCodeRepository.findOne({ where: { id: authCode.id } });
    if (after?.reuseDetectedAt) {
      this.logger.warn(`Authorization code for client ${clientId} was reused during the exchange — revoking the pair`);
      await this.revokeIssuedFrom(authCode);
      throw new UnauthorizedException('Authorization code has already been used');
    }

    this.logger.log(`Token exchanged for client ${clientId}`);
    return tokens;
  }

  /** Mark the code reused, then revoke what was issued from it. */
  private async revokeForReusedCode(authCode: OAuthAuthorizationCode): Promise<void> {
    try {
      await this.oauthCodeRepository.update({ id: authCode.id }, { reuseDetectedAt: new Date() });
    } catch (err: any) {
      this.logger.error(`Failed to mark reused authorization code: ${err.message}`);
    }
    await this.revokeIssuedFrom(authCode);
  }

  /** Every live token for the code's client, user and gateway. */
  private async revokeIssuedFrom(authCode: OAuthAuthorizationCode): Promise<void> {
    try {
      await this.oauthTokenRepository.update(
        {
          clientId: authCode.clientId,
          userId: authCode.userId,
          gatewayId: authCode.gatewayId,
          isRevoked: false,
        },
        { isRevoked: true },
      );
    } catch (err: any) {
      this.logger.error(`Failed to revoke tokens on authorization code reuse: ${err.message}`);
    }
  }

  async refreshToken(
    refreshTokenValue: string,
    clientId: string,
    gatewayId: string,
    clientSecret?: string,
    connectorResource?: string,
  ): Promise<TokenResponse> {
    const client = connectorResource
      ? await findConnectorClient(this.oauthClientRepository, clientId)
      : await findGatewayClient(this.oauthClientRepository, clientId, gatewayId);
    if (!client) {
      throw new UnauthorizedException('Invalid client');
    }
    verifyClientAuth(client, clientSecret);

    const tokenHash = hashValue(refreshTokenValue);

    const existingToken = await this.oauthTokenRepository.findOne({
      where: connectorResource
        ? { tokenHash, clientId, resource: connectorResource, tokenType: 'refresh' }
        : { tokenHash, clientId, gatewayId, tokenType: 'refresh' },
    });

    if (!existingToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (existingToken.isRevoked) {
      this.logger.warn(
        `Revoked refresh token reuse detected for client ${clientId} — revoking entire token lineage for this user+gateway`,
      );
      try {
        await this.oauthTokenRepository.update(
          {
            clientId: existingToken.clientId,
            userId: existingToken.userId,
            gatewayId: existingToken.gatewayId,
            isRevoked: false,
          },
          { isRevoked: true },
        );
      } catch (err: any) {
        this.logger.error(`Failed to revoke lineage on reuse detection: ${err.message}`);
      }
      throw new UnauthorizedException('Refresh token has been revoked');
    }

    if (new Date() > existingToken.expiresAt) {
      throw new UnauthorizedException('Refresh token has expired');
    }

    const claim = await this.oauthTokenRepository.update(
      { id: existingToken.id, isRevoked: false },
      { isRevoked: true },
    );
    if (claim.affected !== 1) {
      this.logger.warn(`Lost race on refresh token rotation for client ${clientId}`);
      throw new UnauthorizedException('Refresh token has been revoked');
    }

    // Checked after the claim, so a departed member's refresh token is
    // spent (revoked) by this attempt rather than left to be retried.
    if (!(existingToken.companyGrant ? await this.companySignin?.validGrant(existingToken.gatewayId, existingToken.companyGrant) : await this.holderIsMember(existingToken.userId, existingToken.organizationId))) {
      this.logger.warn(`Refresh refused for client ${clientId}: holder is no longer a member of the organization`);
      throw new UnauthorizedException('Refresh token has been revoked');
    }

    const tokens = await this.generateTokenPair(
      existingToken.clientId,
      existingToken.gatewayId,
      existingToken.organizationId,
      existingToken.userId,
      existingToken.scope,
      existingToken.resource ?? undefined,
      existingToken.id,
      existingToken.companyGrant,
    );

    this.logger.log(`Token refreshed for client ${clientId}`);
    return tokens;
  }

  async validateAccessToken(tokenValue: string): Promise<TokenValidationResult> {
    const tokenHash = hashValue(tokenValue);

    const token = await this.oauthTokenRepository.findOne({
      where: { tokenHash, tokenType: 'access' },
    });

    if (!token) return { valid: false };
    if (token.isRevoked) return { valid: false };
    if (new Date() > token.expiresAt) return { valid: false };
    if (token.companyGrant && !await this.companySignin?.validGrant(token.gatewayId, token.companyGrant)) return { valid: false };

    return {
      valid: true,
      clientId: token.clientId,
      userId: token.userId,
      gatewayId: token.gatewayId,
      organizationId: token.organizationId,
      scope: token.scope,
      resource: token.resource ?? null,
    };
  }

  async revokeToken(
    tokenValue: string,
    clientId: string,
    gatewayId: string,
    clientSecret?: string,
    connectorResource?: string,
  ): Promise<void> {
    const client = connectorResource
      ? await findConnectorClient(this.oauthClientRepository, clientId)
      : await findGatewayClient(this.oauthClientRepository, clientId, gatewayId);
    if (!client) {
      return;
    }
    verifyClientAuth(client, clientSecret);

    const tokenHash = hashValue(tokenValue);

    const token = await this.oauthTokenRepository.findOne({
      where: connectorResource
        ? { tokenHash, clientId, resource: connectorResource }
        : { tokenHash, clientId, gatewayId },
    });

    if (!token) {
      return;
    }

    token.isRevoked = true;
    await this.oauthTokenRepository.save(token);

    if (token.tokenType === 'refresh') {
      await this.oauthTokenRepository.update(
        {
          clientId: token.clientId,
          userId: token.userId,
          gatewayId: token.gatewayId,
          tokenType: 'access',
          isRevoked: false,
        },
        { isRevoked: true },
      );

      this.logger.log(
        `Refresh token and associated access tokens revoked for client ${clientId}`,
      );
    } else {
      this.logger.log(`Access token revoked for client ${clientId}`);
    }
  }

  async generateTokenPair(
    clientId: string,
    gatewayId: string,
    organizationId: string,
    userId: string,
    scope: string,
    resource?: string,
    parentRefreshTokenId?: string,
    companyGrant?: CompanyGrant,
  ): Promise<TokenResponse> {
    const rawAccessToken = `almyty_at_${crypto.randomBytes(48).toString('base64url')}`;
    const rawRefreshToken = `almyty_rt_${crypto.randomBytes(48).toString('base64url')}`;

    const accessTokenHash = hashValue(rawAccessToken);
    const refreshTokenHash = hashValue(rawRefreshToken);

    const now = new Date();
    const accessExpiresAt = new Date(now.getTime() + ACCESS_TOKEN_LIFETIME_SECONDS * 1000);
    const refreshExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_LIFETIME_SECONDS * 1000);

    const accessTokenEntity = this.oauthTokenRepository.create({
      tokenHash: accessTokenHash,
      tokenType: 'access',
      clientId,
      userId,
      companyGrant: companyGrant ?? null,
      gatewayId,
      organizationId,
      scope,
      resource: resource ?? null,
      expiresAt: accessExpiresAt,
      isRevoked: false,
      parentTokenId: parentRefreshTokenId ?? null,
    });

    const refreshTokenEntity = this.oauthTokenRepository.create({
      tokenHash: refreshTokenHash,
      tokenType: 'refresh',
      clientId,
      userId,
      companyGrant: companyGrant ?? null,
      gatewayId,
      organizationId,
      scope,
      resource: resource ?? null,
      expiresAt: refreshExpiresAt,
      isRevoked: false,
      parentTokenId: parentRefreshTokenId ?? null,
    });

    await this.oauthTokenRepository.save([accessTokenEntity, refreshTokenEntity]);

    return {
      access_token: rawAccessToken,
      token_type: 'bearer',
      expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
      refresh_token: rawRefreshToken,
      scope,
    };
  }
}
