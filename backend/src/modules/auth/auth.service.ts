import { Injectable, UnauthorizedException, BadRequestException, ForbiddenException, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';

import { User } from '../../entities/user.entity';
import { ApiKey } from '../../entities/api-key.entity';
import { Organization } from '../../entities/organization.entity';
import { UserOrganization, OrganizationRole } from '../../entities/user-organization.entity';
import { Team } from '../../entities/team.entity';
import { UserTeam, TeamRole } from '../../entities/user-team.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { LoginDto } from './dto/login.dto';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { AuditLogService } from '../audit-log/audit-log.service';
import { ReferralsService } from '../referrals/referrals.service';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  LIFECYCLE_EMAIL_QUEUE,
  LIFECYCLE_WELCOME_JOB,
} from '../lifecycle/lifecycle-queue';
import { AuditAction, AuditResource } from '../../entities/audit-log.entity';
import { CaptchaService } from './captcha.service';
import { normalizeEmail, isDisposableEmail } from './email-normalization';
import { effectiveMemberships, isEffectiveMembership } from '../../common/authorization/membership';
import { AuthSession } from '../../entities/auth-session.entity';
import { AuthSessionService } from './auth-session.service';
import { ssoSessionOrganization } from './sso-session';
import { EMAIL_VERIFY_TOKEN_AUDIENCE, REFRESH_TOKEN_AUDIENCE, isAccessTokenPayload } from './token-kinds';
import { AUTO_VERIFY_EMAIL_DOMAIN_ENV, autoVerifyEmailDomain, isOnAutoVerifyDomain } from './auto-verify-domain';
import { ProductAnalyticsService } from '../product-analytics/product-analytics.service';
import { sanitizeSignupAttribution } from '../product-analytics/signup-attribution';

/**
 * A personal API key: one a user mints for themselves (Settings > API
 * keys, the CLI login) that acts as that user. Not bound to a gateway or
 * an agent, and not an organization access key (`almyty_sk_`, made on
 * an agent's or gateway's page and listed there).
 */
const PERSONAL_KEY_WHERE = { gatewayId: IsNull(), agentId: IsNull() };
export function isPersonalApiKey(key: Pick<ApiKey, 'gatewayId' | 'agentId' | 'keyPrefix'>): boolean {
  return !key.gatewayId && !key.agentId && !String(key.keyPrefix ?? '').startsWith('almyty_sk_');
}

/** How much of a personal key is kept in the clear: `almyty_` and five characters after it, enough to tell keys apart. */
export const PERSONAL_KEY_PREFIX_LENGTH = 12;

/**
 * A bcrypt hash (cost 12, same as every stored hash) of a random password
 * nobody knows. validateUser() compares against it when there is no usable
 * account, so an unknown address costs the same hash as a known one.
 */
const TIMING_DUMMY_HASH = '$2b$12$/L3/Es14ZGOIcLxbLdji.edavmjGlw0H052FUUWXbK4jkVKBG30Eu';

export interface JwtPayload {
  sub: string;
  email: string;
  firstName: string;
  lastName: string;
  organizations: Array<{
    id: string;
    name: string;
    role: OrganizationRole;
  }>;
  /** Token version — see User.tokenVersion. Absent on legacy tokens (=> 0). */
  tv?: number;
  /** Set on an SSO session: the one organization it may act in. See sso-session.ts. */
  sso?: string;
  /** The server-side session (AuthSession) the token belongs to. */
  sid?: string;
  iat?: number;
  exp?: number;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/**
 * Advisory lock key held while a sign-up on a mail-less install checks for
 * an empty users table, so two simultaneous first sign-ups cannot both be
 * confirmed. Arbitrary, fixed, used nowhere else.
 */
export const FIRST_ACCOUNT_LOCK_KEY = 726_410_001;
/**
 * What sign-up answers: never a session, and whether the address still
 * needs confirming (false for an AUTO_VERIFY_EMAIL_DOMAIN address, and for
 * the first account on an install that cannot send mail).
 */
export interface Registration {
  email: string;
  verificationRequired: boolean;
}

@Injectable()
export class AuthService implements OnModuleInit {
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(ApiKey)
    private apiKeyRepository: Repository<ApiKey>,
    @InjectRepository(Organization)
    private organizationRepository: Repository<Organization>,
    @InjectRepository(UserOrganization)
    private userOrganizationRepository: Repository<UserOrganization>,
    private jwtService: JwtService,
    private readonly auditLogService: AuditLogService,
    private readonly mailService: MailService,
    private readonly referralsService: ReferralsService,
    private readonly authSessions: AuthSessionService,
    // CAPTCHA verification (ships dark; no-op unless a secret is configured).
    // @Optional() so unit tests and community builds that don't provide it
    // fall back to "no CAPTCHA enforced".
    @Optional()
    private readonly captchaService?: CaptchaService,
    // Notification pipeline (@Global module) — @Optional() so unit tests
    // and community builds without it keep working (welcome notification
    // is simply skipped).
    @Optional()
    private readonly notifications?: NotificationsService,
    // Activation lifecycle-email queue — @Optional() so unit tests and
    // builds without the lifecycle module still construct AuthService.
    // A missing queue simply skips enqueuing the welcome job.
    @Optional()
    @InjectQueue(LIFECYCLE_EMAIL_QUEUE)
    private readonly lifecycleQueue?: Queue,
    // Funnel analytics (global; sends nothing without POSTHOG_API_KEY).
    @Optional()
    private readonly productAnalytics?: ProductAnalyticsService,
  ) {}

  private readonly logger = new Logger(AuthService.name);

  onModuleInit(): void {
    const domain = autoVerifyEmailDomain();
    if (domain) {
      this.logger.warn(
        `${AUTO_VERIFY_EMAIL_DOMAIN_ENV}=${domain}: new accounts on exactly this domain skip email verification. ` +
          'For test environments only; never set it in production.',
      );
    }
    if (this.mailService?.isConfigured?.() === false) {
      this.logger.warn(
        'Outbound email is not configured (no RESEND_API_KEY): the first account registered on an empty install ' +
          'is confirmed without a verification email; later sign-ups cannot confirm until mail is set up.',
      );
    }
  }
  async register(
    createUserDto: CreateUserDto,
    context?: { referralCode?: string; ipAddress?: string },
  ): Promise<Registration> {
    // ── Signup abuse protection (runs before any DB write) ───────────────

    // 1. CAPTCHA gate. No-op when unconfigured (ships dark); when a secret is
    //    set, a missing/invalid token is rejected. Fails closed on verifier
    //    errors — see CaptchaService.
    if (this.captchaService && this.captchaService.isEnabled()) {
      const ok = await this.captchaService.verify(
        createUserDto.captchaToken,
        context?.ipAddress,
      );
      if (!ok) {
        throw new BadRequestException('CAPTCHA verification failed');
      }
    }

    // 2. Reject known disposable / throwaway mailbox domains outright.
    if (isDisposableEmail(createUserDto.email)) {
      throw new BadRequestException(
        'Disposable email addresses are not allowed. Please use a permanent email address.',
      );
    }

    // 3. Canonicalize the address (gmail dots + `+tag` stripped, domain
    //    aliases folded) and dedupe on it so a bot can't farm many accounts
    //    from one real inbox. The stored `email` remains the raw user input
    //    (that's what we deliver mail to); `normalizedEmail` is the identity
    //    key we enforce uniqueness on.
    const normalizedEmail = normalizeEmail(createUserDto.email);

    // Check if user already exists — on BOTH the raw address and its
    // normalized form. The unique DB index on normalizedEmail is the hard
    // guarantee; this is the friendly-error fast path.
    const existingUser = await this.userRepository.findOne({
      where: [{ email: createUserDto.email }, { normalizedEmail }],
    });

    if (existingUser) {
      throw new BadRequestException('User with this email already exists');
    }

    // Check if organization name is available BEFORE creating user
    const isOrgNameAvailable = await this.isOrganizationNameAvailable(createUserDto.organizationName);
    if (!isOrgNameAvailable) {
      throw new BadRequestException('Organization name is already taken');
    }

    // Hash password
    const saltRounds = 12;
    const passwordHash = await bcrypt.hash(createUserDto.password, saltRounds);

    // Wrap user + organization + membership creation in a single DB
    // transaction. The previous shape saved the user FIRST, then tried
    // to save the org and membership separately, and on failure
    // compensated via `userRepository.remove(savedUser)`. Two ways
    // that went wrong:
    //
    //   1. If the organization row saved but the membership row
    //      failed, the compensation removed the user but left the
    //      organization orphaned. A subsequent re-register with the
    //      same org name would fail with "Organization name is
    //      already taken" even though the caller never successfully
    //      registered.
    //   2. If the process crashed (OOM, redeploy) between any of the
    //      three saves, whatever was persisted stayed behind with no
    //      compensation at all.
    //
    // A transaction makes the three writes atomic: either all three
    // commit, or the DB rolls them all back.
    let savedUser: User;
    let savedOrganizationId: string;
    let autoVerified = isOnAutoVerifyDomain(createUserDto.email, autoVerifyEmailDomain());
    // An install with no mail provider (a self-host without RESEND_API_KEY)
    // can never deliver a verification link, so its very first account
    // would be locked out for good. That one account, on an empty users
    // table, is confirmed at creation. Every later sign-up still needs the
    // link (an admin sets up mail or invites them), and an install that can
    // send mail, almyty's own included, never takes this path. An unknown
    // answer counts as configured, so nothing is ever skipped by accident.
    const mailConfigured = this.mailService?.isConfigured?.() ?? true;
    let firstAccountOnMaillessInstall = false;
    try {
      ({ savedUser, savedOrganizationId } = await this.userRepository.manager.transaction(async (tx) => {
      if (!autoVerified && !mailConfigured) {
        // Serialize concurrent first sign-ups so only one sees an empty table.
        await tx.query('SELECT pg_advisory_xact_lock($1)', [FIRST_ACCOUNT_LOCK_KEY]);
        firstAccountOnMaillessInstall = (await tx.count(User)) === 0;
        autoVerified = firstAccountOnMaillessInstall;
      }
      // Create user inside the transaction
      const user = tx.create(User, {
        email: createUserDto.email,
        normalizedEmail,
        passwordHash,
        firstName: createUserDto.firstName,
        lastName: createUserDto.lastName,
        isVerified: autoVerified,
        ...(autoVerified ? { verifiedAt: new Date() } : {}),
        signupAttribution: sanitizeSignupAttribution(createUserDto.attribution),
      });
      const saved = await tx.save(User, user);

      // Create organization with user-provided name
      const organization = tx.create(Organization, {
        name: createUserDto.organizationName,
        description: `Organization managed by ${createUserDto.firstName} ${createUserDto.lastName}`,
        plan: 'free',
        isActive: true,
      });
      const savedOrganization = await tx.save(Organization, organization);

      // Create organization membership (user as owner)
      const userOrganization = tx.create(UserOrganization, {
        userId: saved.id,
        organizationId: savedOrganization.id,
        role: OrganizationRole.OWNER,
        isActive: true,
        inviteAccepted: true,
      });
      await tx.save(UserOrganization, userOrganization);

      // Auto-provision the default "Everyone" team and join the owner
      // as team_admin (LEAD). Stays inside the same transaction so a
      // failure here rolls back the user + org creation cleanly. The
      // helper in OrganizationsModule does the equivalent for orgs
      // created via the dashboard's createOrganization() path; we
      // inline the logic here to avoid an AuthModule -> OrganizationsModule
      // dependency. Both code paths converge on the same invariant:
      // every org has exactly one team where isDefault=true, and every
      // org member is automatically a member of it.
      const defaultTeam = tx.create(Team, {
        organizationId: savedOrganization.id,
        name: 'Everyone',
        description: 'Default team — every organization member is automatically a member.',
        isDefault: true,
      });
      const savedTeam = await tx.save(Team, defaultTeam);
      await tx.save(UserTeam, tx.create(UserTeam, {
        userId: saved.id,
        teamId: savedTeam.id,
        role: TeamRole.LEAD,
        isActive: true,
      }));

      return { savedUser: saved, savedOrganizationId: savedOrganization.id };
      }));
    } catch (err: any) {
      // Race: two alias signups (e.g. foo@ and f.o.o@) can pass the
      // pre-check simultaneously and collide on the unique index. Postgres
      // reports 23505; surface it as the same friendly duplicate error
      // rather than a raw 500.
      if (err?.code === '23505') {
        throw new BadRequestException('User with this email already exists');
      }
      throw err;
    }
    if (firstAccountOnMaillessInstall) {
      this.logger.warn(
        `Outbound email is not configured (no RESEND_API_KEY) and this is the first account on the install: ` +
          `${savedUser.email} was confirmed without a verification email. Later sign-ups still need one.`,
      );
    }

    // Referral attribution (outside the transaction, additive): a failure
    // here must never fail or roll back a successful registration.
    if (context?.referralCode) {
      try {
        await this.referralsService.attributeSignup({
          userId: savedUser.id,
          organizationId: savedOrganizationId,
          email: savedUser.email,
          referralCode: context.referralCode,
          ipAddress: context.ipAddress,
        });
      } catch {
        // swallow — registration already succeeded
      }
    }

    // Post-registration notifications (fire-and-forget, outside the
    // transaction): the verification link email and the welcome
    // notification must never fail a successful registration.
    //
    // VERIFICATION GATE: a fresh account is unverified (verifiedAt = null)
    // and validateUser() refuses it a session with EMAIL_NOT_VERIFIED until
    // the link in this email is opened. So register() hands out no session
    // either: the sign-up page shows "check your email" with a resend, and
    // the person signs in after confirming. The abuse defenses that run
    // before that are the per-IP rate limit, disposable rejection,
    // gmail-alias dedupe, and (when enabled) CAPTCHA above.
    //
    // AUTO_VERIFY_EMAIL_DOMAIN (test environments only) confirms an address
    // on exactly that domain when the account is created, so nothing is
    // mailed for it.
    if (!autoVerified) {
      this.requestEmailVerification(savedUser.id).catch(() => {});
    } else {
      // Confirmed at creation, so the sign-up is complete now. Not awaited,
      // never throws.
      void this.productAnalytics?.signupCompleted(savedUser.id);
    }
    if (this.notifications) {
      const baseUrl = process.env.FRONTEND_URL || 'https://app.staging.almyty.com';
      // Exactly one welcome EMAIL in both modes. When lifecycle emails are on,
      // lifecycle.welcome (enqueued on first verification) is the sole welcome
      // email, so account.welcome stays in-app only — otherwise register-then-
      // verify sends two "Welcome to almyty" emails. When lifecycle is off,
      // account.welcome keeps its email as the fallback welcome.
      const lifecycleRaw = (process.env.LIFECYCLE_EMAILS_ENABLED ?? '')
        .trim()
        .toLowerCase();
      const lifecycleEnabled =
        lifecycleRaw === 'true' || lifecycleRaw === '1' || lifecycleRaw === 'yes';
      this.notifications
        .emit({
          type: 'account.welcome',
          organizationId: savedOrganizationId,
          userIds: [savedUser.id],
          title: 'Welcome to almyty',
          body: `Your organization ${createUserDto.organizationName} is ready. Connect an API and build your first agent.`,
          link: '/dashboard',
          ...(lifecycleEnabled
            ? {}
            : {
                email: {
                  template: 'account.welcome',
                  params: {
                    organizationName: createUserDto.organizationName,
                    dashboardUrl: `${baseUrl}/dashboard`,
                  },
                },
              }),
        })
        .catch(() => {});
    }

    // No session: signing in needs a confirmed address (validateUser), so
    // a token minted here would open the app until it expired and then
    // lock the new user out. The caller tells them to check their email,
    // or, for an address confirmed at once (AUTO_VERIFY_EMAIL_DOMAIN), to
    // sign in.
    return { email: savedUser.email, verificationRequired: !autoVerified };
  }

  async login(loginDto: LoginDto): Promise<AuthTokens> {
    const user = await this.validateUser(loginDto.email, loginDto.password);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.completeLogin(user);
  }

  /**
   * Everything a successful sign-in has to record, for a caller that has
   * already proven the credentials.
   *
   * The HTTP route authenticates through LocalAuthGuard and then only
   * wanted tokens, so it called generateTokens() directly and login()
   * above was reached by nothing at all. Two things therefore silently
   * never happened on any sign-in: `lastLoginAt` was never written --
   * the users screen reads that column and showed every account as
   * having never signed in -- and no AuditAction.LOGIN row was ever
   * recorded, so the audit trail, and the audit export built on it, held
   * no sign-in events despite the action existing in the enum.
   *
   * The timestamp goes in as a scoped UPDATE of the one column rather
   * than a save() of the loaded row: the row arrives here with its
   * organization memberships hydrated, and a save() would diff and write
   * back every column of a copy that was read before the password check.
   */
  async completeLogin(user: User): Promise<AuthTokens> {
    const now = new Date();
    await this.userRepository.update({ id: user.id }, { lastLoginAt: now });
    user.lastLoginAt = now;

    // Audit log (fire-and-forget) - log to user's first organization
    const orgId = effectiveMemberships(user.organizationMemberships)[0]?.organizationId;
    if (orgId) {
      this.auditLogService.log({ organizationId: orgId, userId: user.id, userEmail: user.email, action: AuditAction.LOGIN, resourceType: AuditResource.USER, resourceId: user.id, resourceName: user.email });
    }

    return this.generateTokens(user);
  }

  async validateUser(email: string, password: string): Promise<User | null> {
    const user = await this.userRepository.findOne({
      where: { email },
      relations: { organizationMemberships: { organization: true } },
    });

    // One bcrypt comparison on every path. Returning early for an unknown
    // or inactive address answered in a few milliseconds where a real
    // account took a cost-12 hash, so the response time said which
    // addresses have accounts. The comparison against TIMING_DUMMY_HASH
    // (same cost, a password nobody knows) always fails.
    const usable = !!user && user.isActive && !!user.passwordHash;
    const isPasswordValid = await bcrypt.compare(
      typeof password === 'string' ? password : '',
      usable ? user.passwordHash : TIMING_DUMMY_HASH,
    );
    if (!usable || !isPasswordValid) {
      return null;
    }

    // Email-verification gate. The password is proven correct at this point,
    // so surfacing a specific "not verified" error leaks nothing an
    // unauthenticated attacker couldn't already infer (they hold the
    // password). Unverified accounts are refused tokens; a distinct
    // ForbiddenException with a machine-readable code lets the frontend
    // offer a "resend verification" path instead of a dead "invalid
    // credentials" end. Verified users (verifiedAt set OR isVerified true)
    // are unaffected — this never locks out the existing verified base.
    if (!user.verifiedAt && !user.isVerified) {
      throw new ForbiddenException({
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email address before signing in.',
        // The address is echoed back so the login page can pre-fill the
        // resend-verification call without asking for it again. It is not
        // sensitive here — the caller already supplied it.
        email: user.email,
      });
    }

    return user;
  }

  async validateJwtPayload(payload: JwtPayload): Promise<User | null> {
    const user = await this.userRepository.findOne({
      where: { id: payload.sub },
      relations: { organizationMemberships: { organization: true } },
    });

    if (!user || !user.isActive) {
      return null;
    }

    return user;
  }

  async validateApiKey(keyHash: string): Promise<ApiKey | null> {
    const apiKey = await this.apiKeyRepository.findOne({
      where: { keyHash },
      relations: { user: { organizationMemberships: { organization: true } }, organization: true },
    });

    if (!apiKey || !apiKey.canMakeRequest()) {
      return null;
    }

    // Update last used timestamp
    apiKey.updateLastUsed();
    await this.apiKeyRepository.save(apiKey);

    return apiKey;
  }

  /**
   * `ssoOrganizationId` marks a session minted from that organization's
   * SSO assertion: the token lists that organization only and carries the
   * `sso` claim JwtStrategy confines the session with (see sso-session.ts).
   *
   * Every call without `session` starts a new server-side session (see
   * AuthSession); both tokens name it in `sid`, which is what logout and
   * refresh-reuse detection revoke. refreshToken() passes the session it
   * just rotated, so a refresh continues the session rather than forking
   * one, and keeps its SSO scope.
   */
  async generateTokens(
    user: User,
    options: { ssoOrganizationId?: string; session?: AuthSession } = {},
  ): Promise<AuthTokens> {
    // Load user organizations for JWT payload
    const userWithOrgs = await this.userRepository.findOne({
      where: { id: user.id },
      relations: { organizationMemberships: { organization: true } },
    });

    const session =
      options.session ??
      (await this.authSessions.start(user.id, { ssoOrganizationId: options.ssoOrganizationId }));
    const sso = session.ssoOrganizationId ?? undefined;
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      organizations: effectiveMemberships(userWithOrgs.organizationMemberships)
        .filter(membership => !sso || membership.organization?.id === sso)
        .map(membership => ({
          id: membership.organization.id,
          name: membership.organization.name,
          role: membership.role,
        })),
      tv: userWithOrgs.tokenVersion ?? 0,
      sid: session.id,
      ...(sso ? { sso } : {}),
    };

    const accessToken = this.jwtService.sign(payload);
    const refreshToken = this.jwtService.sign(
      { sub: user.id, type: 'refresh', tv: userWithOrgs.tokenVersion ?? 0, sid: session.id, jti: session.refreshJti },
      { expiresIn: '7d', audience: REFRESH_TOKEN_AUDIENCE },
    );

    return {
      accessToken,
      refreshToken,
      expiresIn: 24 * 60 * 60, // 24 hours in seconds
    };
  }

  /**
   * Redeem a refresh token for a new pair. The token is single use: its
   * `jti` is swapped for a new one on the session, and presenting a
   * redeemed one again revokes the session (AuthSessionService.rotate).
   */
  async refreshToken(refreshToken: string): Promise<AuthTokens> {
    try {
      const payload = this.jwtService.verify(refreshToken, { audience: REFRESH_TOKEN_AUDIENCE });

      if (payload.type !== 'refresh' || typeof payload.sid !== 'string' || typeof payload.jti !== 'string') {
        throw new UnauthorizedException('Invalid refresh token');
      }

      const user = await this.userRepository.findOne({
        where: { id: payload.sub },
        relations: { organizationMemberships: { organization: true } },
      });

      if (!user || !user.isActive) {
        throw new UnauthorizedException('User not found or inactive');
      }

      // Reject refresh tokens minted before a tokenVersion bump (password
      // change/reset). Missing claim => 0.
      if ((payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
        throw new UnauthorizedException('Refresh token has been revoked');
      }

      const session = await this.authSessions.rotate(payload.sid, user.id, payload.jti);
      return this.generateTokens(user, { session });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }
  }

  /**
   * End the session the presented access token belongs to. Clearing the
   * cookie alone left the token itself good for the rest of its 24 hours,
   * so a copy taken before logout (a shared machine, a proxy log) kept
   * working. The token is read without its expiry so an expired session
   * cookie still ends its session; its signature is still checked, so
   * nobody can log out a session they never held.
   */
  async logout(accessToken: string | undefined | null): Promise<void> {
    if (!accessToken) return;
    let payload: any;
    try {
      payload = this.jwtService.verify(accessToken, { ignoreExpiration: true });
    } catch {
      return;
    }
    if (!isAccessTokenPayload(payload) || typeof payload.sid !== 'string' || typeof payload.sub !== 'string') {
      return;
    }
    await this.authSessions.revoke(payload.sid, 'logout', payload.sub);
  }

  /**
   * Sign out every other device: end every session the person has and
   * keep them signed in where they asked from.
   *
   * Two things make every other token fail, and both happen. The
   * tokenVersion bump refuses every access and refresh token minted
   * before it, including ones whose session row is somehow missed; ending
   * the session rows refuses them by `sid` as well, and stops any refresh
   * token from being redeemed. The caller's own session ends too and a new
   * one is started in its place, so the token in their old cookie dies
   * with the rest: whoever copied it is signed out as well. An SSO session
   * stays an SSO session (same organization scope).
   *
   * Only a signed-in session may do this, never an API key: re-issuing a
   * session to a key would turn the key into a browser login.
   */
  async revokeOtherSessions(
    user: User,
    context: { sessionId?: string; organizationId?: string; ipAddress?: string; userAgent?: string },
  ): Promise<{ tokens: AuthTokens; signedOut: number }> {
    if (typeof context.sessionId !== 'string' || !context.sessionId) {
      throw new ForbiddenException({
        code: 'SESSION_REQUIRED',
        message: 'Sign in to the app to sign out other devices.',
      });
    }
    const ssoOrganizationId = ssoSessionOrganization(user);

    await this.userRepository.increment({ id: user.id }, 'tokenVersion', 1);
    const live = await this.authSessions.revokeAllForUser(user.id, 'signed_out_elsewhere');
    // The caller's own session was among the live ones.
    const signedOut = Math.max(0, live - 1);
    const tokens = await this.generateTokens(user, { ssoOrganizationId });

    const organizationId =
      context.organizationId ??
      ssoOrganizationId ??
      effectiveMemberships(user.organizationMemberships)[0]?.organizationId;
    if (organizationId) {
      this.auditLogService.log({
        organizationId,
        userId: user.id,
        userEmail: user.email,
        action: AuditAction.SESSIONS_REVOKE,
        resourceType: AuditResource.USER,
        resourceId: user.id,
        resourceName: user.email,
        details: { signedOut },
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
      });
    }

    return { tokens, signedOut };
  }

  async createApiKey(
    userId: string,
    createApiKeyDto: CreateApiKeyDto,
    currentOrganizationId?: string,
  ): Promise<{ apiKey: string; keyData: ApiKey }> {
    // Neither scopes nor rate limits are implemented for PLATFORM keys,
    // and both were accepted and stored anyway.
    //
    // A platform key authenticates through ApiKeyStrategy, which is one
    // half of JwtAuthGuard: the key acts as its user, with that user's
    // whole role and membership, on every route the guard protects. No
    // guard, interceptor or handler reads ApiKey.scopes there -- a key
    // created with ['read'] answered DELETE exactly as well as one
    // created with ['admin'], which is an access control that is not one.
    // Nothing reads ApiKey.rateLimits anywhere at all.
    //
    // Refusing is the honest answer rather than inventing a scope
    // vocabulary here: the two attenuations that DO exist are per
    // gateway. Gateway keys (POST /gateways/:id/api-keys) carry a
    // gatewayId, and their scopes are checked against
    // gateway_tools.permissions.requiredScopes before dispatch (see
    // ToolExecutionOptions.scopes). Rate limiting is per gateway too,
    // via Gateway.rateLimitConfig and GatewayRateLimitService.
    if (createApiKeyDto.scopes?.length) {
      throw new BadRequestException(
        'Per-key scopes are not implemented for platform API keys: a platform key acts with the full permissions of the user who minted it. Scoped keys are per gateway (POST /gateways/:id/api-keys).',
      );
    }
    if (createApiKeyDto.rateLimits) {
      throw new BadRequestException(
        'Per-key rate limits are not implemented. Rate limiting is configured per gateway (Gateway.rateLimitConfig).',
      );
    }

    // Which org the key is scoped to, in order: the one the body names,
    // else the org the caller is working in on this request (the
    // X-Organization-Id the web app sends, already checked for
    // membership by the strategy), else the user's only org.
    //
    // The middle step is what the CLI login needs. A key minted without
    // an org by a member of two orgs was stored with none, and the
    // runner, which sends the org saved at login as X-Organization-Id,
    // was then refused by ApiKeyStrategy: "API key is not scoped to the
    // requested organization".
    let orgId = createApiKeyDto.organizationId || currentOrganizationId || undefined;

    // A caller-supplied org has to be one the caller actually belongs to.
    //
    // This took the id from the body verbatim, and ApiKeyStrategy then
    // sets `currentOrganizationId` from the stored key -- so anyone with
    // a login could mint themselves a key stamped with another tenant's
    // org id and authenticate as that org on every JwtAuthGuard route.
    // That walks straight through per-request scope checks, because the
    // thing those checks compare against is exactly this value.
    //
    // "Belongs to" is `isEffectiveMembership`, the predicate JwtStrategy
    // and ApiKeyStrategy use. `isActive: true` alone also accepts a
    // pending invite, whose row is active until the invitee accepts.
    if (orgId) {
      const membership = await this.userOrganizationRepository.findOne({
        where: { userId, organizationId: orgId, isActive: true },
      });
      if (!isEffectiveMembership(membership)) {
        throw new ForbiddenException('You are not a member of that organization');
      }
    }

    // The same predicate for the default: pending and revoked invite rows
    // are in the relation load and are not an org to fall back to.
    if (!orgId) {
      const user = await this.userRepository.findOne({
        where: { id: userId },
        relations: { organizationMemberships: true },
      });
      const memberships = effectiveMemberships(user?.organizationMemberships);
      if (memberships.length === 1) {
        orgId = memberships[0].organizationId;
      }
    }

    const keyValue = this.generateApiKeyValue();
    const keyHash = this.hashApiKey(keyValue);
    const keyPrefix = keyValue.substring(0, PERSONAL_KEY_PREFIX_LENGTH);

    const apiKey = this.apiKeyRepository.create({
      name: createApiKeyDto.name,
      keyHash,
      keyPrefix,
      userId,
      organizationId: orgId,
      expiresAt: createApiKeyDto.expiresAt ? new Date(createApiKeyDto.expiresAt) : undefined,
      metadata: createApiKeyDto.metadata,
    });

    const savedApiKey = await this.apiKeyRepository.save(apiKey);

    return {
      apiKey: keyValue, // Return the actual key only once
      keyData: savedApiKey,
    };
  }

  async revokeApiKey(keyId: string, userId: string): Promise<void> {
    // Only a personal key: a gateway or agent key is revoked where it
    // was made, by whoever manages that gateway or agent.
    const apiKey = await this.apiKeyRepository.findOne({
      where: { id: keyId, userId, ...PERSONAL_KEY_WHERE },
    });

    if (!apiKey || !isPersonalApiKey(apiKey)) {
      throw new BadRequestException('API key not found');
    }

    apiKey.isActive = false;
    await this.apiKeyRepository.save(apiKey);
  }

  /**
   * The caller's own platform keys (Settings > API keys, and the CLI's
   * login key) that are not revoked. Keys bound to a gateway or an
   * agent, and the organization's access keys, are listed where they
   * were made, not here; a revoked key is gone for good.
   */
  async getUserApiKeys(userId: string): Promise<ApiKey[]> {
    const keys = await this.apiKeyRepository.find({
      where: { userId, isActive: true, ...PERSONAL_KEY_WHERE },
      order: { createdAt: 'DESC' },
    });
    return keys.filter(isPersonalApiKey);
  }

  private generateApiKeyValue(): string {
    return `almyty_${crypto.randomBytes(32).toString('hex')}`;
  }

  private hashApiKey(key: string): string {
    return crypto.createHash('sha256').update(key).digest('hex');
  }

  /**
   * The stored form of a password-reset token. Only the SHA-256 is kept:
   * the token is a bearer credential for the account for an hour, and a
   * copy of the users table (a backup, a read replica, a support query)
   * must not be one. 32 random bytes need no salt or slow hash.
   */
  static hashResetToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  async resetPassword(email: string): Promise<void> {
    const user = await this.userRepository.findOne({ where: { email } });

    if (!user) {
      // Don't reveal whether user exists
      return;
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetExpires = new Date();
    resetExpires.setHours(resetExpires.getHours() + 1); // 1 hour expiry

    await this.userRepository.update(
      { id: user.id },
      { resetPasswordToken: AuthService.hashResetToken(resetToken), resetPasswordExpires: resetExpires },
    );

    // Deliver the reset link. Not awaited: the response must take as long
    // for an unknown address as for a known one, and a provider round trip
    // is exactly the difference an attacker would time. MailService fails
    // soft (logs, returns false), so nothing is lost by not waiting.
    this.mailService.sendPasswordReset(user.email, resetToken).catch(() => {});
  }

  async confirmPasswordReset(token: string, newPassword: string): Promise<void> {
    // Defense-in-depth: an empty/null token would `WHERE resetPasswordToken IS NULL`
    // and match any user that doesn't currently have a reset in flight.
    // Reject empty tokens up front so that is never the only thing
    // protecting us.
    if (!token || typeof token !== 'string') {
      throw new BadRequestException('Invalid or expired reset token');
    }

    const tokenHash = AuthService.hashResetToken(token);
    const user = await this.userRepository.findOne({
      where: {
        resetPasswordToken: tokenHash,
      },
    });

    if (!user || !user.resetPasswordExpires || user.resetPasswordExpires < new Date()) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    const saltRounds = 12;
    const passwordHash = await bcrypt.hash(newPassword, saltRounds);
    // Single use under concurrency too: only the request that still finds
    // this token on the row consumes it. Two simultaneous submissions of
    // one link cannot both set a password.
    const consumed = await this.userRepository.update(
      { id: user.id, resetPasswordToken: tokenHash },
      {
        passwordHash,
        hasPassword: true,
        resetPasswordToken: null,
        resetPasswordExpires: null,
        // Revoke all outstanding access/refresh tokens for this user.
        tokenVersion: (user.tokenVersion ?? 0) + 1,
      },
    );
    if (!consumed.affected) {
      throw new BadRequestException('Invalid or expired reset token');
    }
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const user = await this.userRepository.findOne({ where: { id: userId } });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    const isCurrentPasswordValid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!isCurrentPasswordValid) {
      throw new BadRequestException('Current password is incorrect');
    }

    const saltRounds = 12;
    user.passwordHash = await bcrypt.hash(newPassword, saltRounds);
    // Revoke all outstanding access/refresh tokens for this user.
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    // And any reset link still in flight: it was issued for the old
    // password, and would otherwise set a new one for an hour after this.
    user.resetPasswordToken = null;
    user.resetPasswordExpires = null;

    await this.userRepository.save(user);
  }

  /**
   * Verify an email address from a token link: a purpose-scoped signed
   * JWT minted by requestEmailVerification(), carrying its own expiry and
   * the address it was sent to.
   *
   * There used to be a second path that matched the token against the
   * `users.verificationToken` column in plaintext. Nothing has written that
   * column for a long time, so it verified no one, but it was a lookup by a
   * bearer secret stored in the clear; it is gone.
   *
   * Answers with the example the sign-up link chose (`template`, a catalog
   * id, from the stored attribution), so the confirmation page, often in a
   * new tab, can send the person on to their draft of it after sign-in.
   */
  async verifyEmail(token: string): Promise<{ template: string | null; settings: string | null }> {
    if (!token || typeof token !== 'string') {
      throw new BadRequestException('Invalid verification token');
    }

    let payload: any;
    try {
      payload = this.jwtService.verify(token, { audience: EMAIL_VERIFY_TOKEN_AUDIENCE });
    } catch {
      throw new BadRequestException('Invalid verification token');
    }
    if (payload?.purpose !== 'email_verify' || typeof payload?.sub !== 'string') {
      throw new BadRequestException('Invalid verification token');
    }

    const user = await this.userRepository.findOne({ where: { id: payload.sub } });
    if (!user) {
      throw new BadRequestException('Invalid verification token');
    }
    // The link is bound to the address it was sent to — if the user
    // changed their email since, the old link must not verify the new
    // address.
    if (user.email !== payload.email) {
      throw new BadRequestException('Verification link is for a different email address');
    }

    const wasAlreadyVerified = !!user.verifiedAt;
    user.isVerified = true;
    user.verifiedAt = user.verifiedAt ?? new Date();
    user.verificationToken = null;

    await this.userRepository.save(user);

    // Funnel: the account is now verified. Not awaited, never throws; the
    // claim on the user row keeps it to one event however often a link is
    // opened (a changed address verified again sends nothing).
    void this.productAnalytics?.signupCompleted(user.id);

    // Activation lifecycle: enqueue the welcome email on the FIRST
    // verification only. Best-effort and fully isolated — email must
    // never break the verification path, so any queue error is swallowed.
    // The per-send opt-in gate + dedupe live in LifecycleEmailService.
    if (!wasAlreadyVerified && this.lifecycleQueue) {
      try {
        await this.lifecycleQueue.add(LIFECYCLE_WELCOME_JOB, { userId: user.id });
      } catch (err: any) {
        // Swallow: verification already succeeded and was persisted.
        // eslint-disable-next-line no-console
        console.warn(`Failed to enqueue lifecycle welcome for ${user.id}: ${err?.message}`);
      }
    }

    const attribution = sanitizeSignupAttribution(user.signupAttribution);
    return { template: attribution?.template ?? null, settings: attribution?.template_settings ?? null };
  }

  /**
   * (Re-)send the email verification link for a user. Idempotent and
   * safe to call repeatedly: a fresh token is minted each time (JWTs
   * are stateless, previous links stay valid until their expiry).
   * No-op when the user is already verified.
   */
  async requestEmailVerification(userId: string): Promise<{ alreadyVerified: boolean }> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new BadRequestException('User not found');
    }
    if (user.verifiedAt || user.isVerified) {
      return { alreadyVerified: true };
    }
    const token = this.mintEmailVerificationToken(user);
    await this.mailService.sendEmailVerification(user.email, token, user.firstName);
    return { alreadyVerified: false };
  }

  /**
   * (Re-)send the verification link addressed by email, for the
   * unauthenticated login-blocked case: a user who tried to log in and was
   * refused with EMAIL_NOT_VERIFIED has no token to authenticate the JWT
   * resend route, so this variant keys off the email instead.
   *
   * Deliberately non-enumerating: it always resolves without revealing
   * whether the address exists or is already verified. The caller (login
   * page) shows the same neutral "if an account exists, we've re-sent the
   * link" confirmation regardless.
   */
  async requestEmailVerificationByEmail(email: string): Promise<void> {
    if (!email) return;
    const user = await this.userRepository.findOne({ where: { email } });
    // Silently no-op for unknown or already-verified accounts — no oracle.
    if (!user || user.verifiedAt || user.isVerified) {
      return;
    }
    const token = this.mintEmailVerificationToken(user);
    // Not awaited: the response must take as long for an address with no
    // unverified account as for one that gets a mail, or the delivery time
    // is the oracle the neutral message was meant to remove.
    this.mailService.sendEmailVerification(user.email, token, user.firstName).catch(() => {});
  }

  /**
   * A reminder to confirm the address, for the lifecycle sweep: a fresh
   * link through the same verify flow, in the reminder wording (`final`
   * for the second and last one). Returns true only when a mail went out;
   * an account already verified (or gone) gets nothing, so the sweep never
   * records a reminder it did not send.
   */
  async sendEmailVerificationReminder(userId: string, unsubscribeUrl?: string, final = false): Promise<boolean> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user || user.verifiedAt || user.isVerified) return false;
    const token = this.mintEmailVerificationToken(user);
    return this.mailService.sendEmailVerification(user.email, token, user.firstName, {
      reminder: true,
      unsubscribeUrl,
      final,
    });
  }

  /**
   * Purpose-scoped signed verification token (7 day expiry). Its own
   * audience, so it verifies nowhere but verifyEmail(): the link travels
   * in a URL and a mailbox, and must never work as a session.
   */
  private mintEmailVerificationToken(user: User): string {
    return this.jwtService.sign(
      { sub: user.id, email: user.email, purpose: 'email_verify' },
      { expiresIn: '7d', audience: EMAIL_VERIFY_TOKEN_AUDIENCE },
    );
  }

  async updateProfile(userId: string, updateProfileDto: UpdateProfileDto): Promise<User> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      relations: { organizationMemberships: { organization: true } },
    });

    if (!user) {
      throw new BadRequestException('User not found');
    }

    // Update name if provided (split into firstName and lastName)
    if (updateProfileDto.name) {
      const nameParts = updateProfileDto.name.trim().split(' ');
      if (nameParts.length === 1) {
        user.firstName = nameParts[0];
        user.lastName = '';
      } else {
        user.firstName = nameParts[0];
        user.lastName = nameParts.slice(1).join(' ');
      }
    }

    if (updateProfileDto.timezone !== undefined) user.timezone = updateProfileDto.timezone || null;

    // A new login address goes through changeEmail, never a plain field
    // write: it needs the current password, resets verification, and
    // tells both mailboxes. Done first, so a refused change leaves the
    // name untouched too.
    if (updateProfileDto.email && updateProfileDto.email !== user.email) {
      const moved = await this.changeEmail(userId, updateProfileDto.email, updateProfileDto.currentPassword);
      user.email = moved.email;
      user.normalizedEmail = moved.normalizedEmail;
      user.isVerified = moved.isVerified;
      user.verifiedAt = moved.verifiedAt;
      user.verificationToken = moved.verificationToken;
      // The row read above still holds the reset link changeEmail just
      // killed; the save below would write it back.
      user.resetPasswordToken = moved.resetPasswordToken;
      user.resetPasswordExpires = moved.resetPasswordExpires;
    }

    return this.userRepository.save(user);
  }

  /**
   * Move an account to a new login address.
   *
   * The login address is the account: it is where password resets go.
   * So changing it takes the current password (a stolen session alone is
   * not enough to repoint the account and then reset the password at the
   * new mailbox), and the result is an UNPROVEN address until the new
   * mailbox answers -- `isVerified`/`verifiedAt` are what acceptInvite's
   * caller-email check and the referral payout gate read. `normalizedEmail`
   * moves with it, since register() dedupes on it and the unique index is
   * built on it. The old address is told, so a change its owner did not
   * make does not go unnoticed.
   *
   * Every route that can change a user's own email calls this; see
   * email-change-requires-reauth.spec.ts.
   */
  async changeEmail(userId: string, newEmail: string, currentPassword: string | undefined): Promise<User> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new BadRequestException('User not found');

    const next = (newEmail ?? '').trim();
    if (!next || next === user.email) return user;

    if (!currentPassword) {
      throw new BadRequestException({
        code: 'CURRENT_PASSWORD_REQUIRED',
        message: 'Enter your current password to change your email address.',
      });
    }
    const passwordOk = !!user.passwordHash && (await bcrypt.compare(currentPassword, user.passwordHash));
    if (!passwordOk) {
      throw new BadRequestException({ code: 'CURRENT_PASSWORD_INCORRECT', message: 'Current password is incorrect.' });
    }

    const normalized = normalizeEmail(next);
    // Taken on either spelling - the raw address or its canonical form.
    const existingUser = await this.userRepository.findOne({
      where: [{ email: next }, { normalizedEmail: normalized }],
    });
    if (existingUser && existingUser.id !== userId) {
      throw new BadRequestException('Email is already in use');
    }

    const previous = user.email;
    // Only these columns, and only while the address is still the one the
    // password was checked against. A reset link already mailed to the old
    // address dies with the move: it would otherwise hand the account back
    // to whoever reads that mailbox.
    const moved = await this.userRepository.update(
      { id: userId, email: previous },
      {
        email: next,
        normalizedEmail: normalized,
        isVerified: false,
        verifiedAt: null,
        verificationToken: null,
        resetPasswordToken: null,
        resetPasswordExpires: null,
      },
    );
    if (!moved.affected) {
      throw new BadRequestException('Your account changed while saving. Reload and try again.');
    }

    const saved = await this.userRepository.findOne({ where: { id: userId } });
    if (!saved) throw new BadRequestException('User not found');

    // Best-effort mail: the change is committed and must not be undone by a
    // mail outage. The new address gets its verification link; the old one
    // gets a notice with only a hint of where the account went.
    await Promise.allSettled([
      this.requestEmailVerification(saved.id),
      this.mailService.sendTemplate(previous, 'account.email_changed', { newEmailHint: maskEmail(next) }),
    ]);

    return saved;
  }

  // Check if organization name is available
  async isOrganizationNameAvailable(name: string): Promise<boolean> {
    const existingOrg = await this.organizationRepository.findOne({
      where: { name: name.trim() }
    });
    return !existingOrg;
  }
}

/** `ada@example.com` -> `a**@example.com`: enough to recognise, not to harvest. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(2, local.length - 1))}@${domain}`;
}