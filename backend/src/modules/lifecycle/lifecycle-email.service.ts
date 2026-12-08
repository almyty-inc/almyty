import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Not, IsNull, Repository } from 'typeorm';

import { User } from '../../entities/user.entity';
import { UserOrganization, OrganizationRole } from '../../entities/user-organization.entity';
import { Agent } from '../../entities/agent.entity';
import { LlmProvider, keyCheckPassed } from '../../entities/llm-provider.entity';
import { AuditLog, AuditAction, AuditResource } from '../../entities/audit-log.entity';
import { AuthService } from '../auth/auth.service';
import { MailService } from '../mail/mail.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import { isOwnAgent } from '../onboarding/real-activation';
import { StarterModelService, type StarterAllowance } from '../llm-providers/starter-model.service';

/**
 * New-signup activation lifecycle emails.
 *
 * Catches the "signed up, never came back" segment: a welcome email on
 * email verification, then a state-aware cadence tied to what the
 * workspace actually has, plus a congrats once something worked.
 * Everything here is an operator/growth tool (the instance operator
 * emailing their own signups), so it lives in the Apache core and is
 * strictly guardrailed:
 *
 *   - activation emails are verified-only (unverified signups are likely
 *     bots); the one thing an unverified account gets is a reminder to
 *     confirm its address, at +1 and +3 days, never more than those two,
 *     and none once it is verified,
 *   - per-user opt-out honored on every send,
 *   - every email type deduped via preferences.lifecycle,
 *   - at most one email per user per sweep,
 *   - one state nudge per user, ever (pickStateNudge says which),
 *   - the showcase and last touch stop the instant the workspace activates
 *     (a successful call or agent run); the congrats fires ON activation,
 *   - the feature is opt-in (see LIFECYCLE_EMAILS_ENABLED below).
 *
 * Dedupe / opt-out state lives in the existing `user.preferences` JSON
 * column under `preferences.lifecycle` — no new table, no migration.
 */

/** What the state nudge is chosen from (LifecycleEmailService.nudgeFacts). */
export interface NudgeFacts {
  /** An own provider whose key check passed, or the starter connection with allowance left. */
  usableModel: boolean;
  /** Some agent the workspace built has a successful run. */
  agentRun: boolean;
  /** One of those working agents may use a tool. */
  workingAgentHasTool: boolean;
  /** A channel is live or built (shared with people). */
  sharedChannel: boolean;
  /**
   * No working provider of its own, and either it tried to add one (a
   * provider that failed its key check, or a recorded attempt) or it used
   * up the starter allowance. Having spent some of the allowance is not
   * enough.
   */
  needsOwnProvider: boolean;
}

/**
 * The state nudge for a workspace, first eligible in order: try the agent
 * (first-call), give it a tool (api), share it on a channel (gateway),
 * bring your own model (provider). Null: none fits, nothing is sent.
 */
export function pickStateNudge(f: NudgeFacts): string | null {
  if (!f.agentRun) return f.usableModel ? 'lifecycle.nudge-first-call' : null;
  if (!f.workingAgentHasTool) return 'lifecycle.nudge-api';
  if (!f.sharedChannel) return 'lifecycle.nudge-gateway';
  if (f.needsOwnProvider) return 'lifecycle.nudge-provider';
  return null;
}

/** Tool step types in a workflow pipeline. */
const TOOL_NODE_TYPES = new Set(['tool_call', 'code']);

/**
 * An agent may use a tool: one picked on it, an API it may use, or (a
 * workflow) a tool or code step.
 */
export function agentHasTool(agent: Pick<Agent, 'toolIds' | 'agentConfig' | 'pipeline'>): boolean {
  if (agent.toolIds?.length) return true;
  if (agent.agentConfig?.apiIds?.length) return true;
  return !!agent.pipeline?.nodes?.some((n) => TOOL_NODE_TYPES.has(n.type));
}

/** Default app URL used in CTAs when APP_URL / FRONTEND_URL are unset. */
export const DEFAULT_APP_URL = 'https://app.almyty.com';

/**
 * Cadence thresholds in whole days since signup (createdAt). Exported so
 * they are easy to tune in one place. An email is only "due" once the
 * user is at least this many days old AND the corresponding step is still
 * missing AND that email has not already been sent.
 *
 * Each threshold is ENV-OVERRIDABLE (LIFECYCLE_STATE_NUDGE_DAY,
 * LIFECYCLE_SHOWCASE_DAY, LIFECYCLE_LAST_TOUCH_DAY,
 * LIFECYCLE_SWEEP_LOOKBACK_DAYS) so the staging verify harness (and any
 * operator tuning) can shift the windows without a redeploy. An unset or
 * non-numeric value falls back to the production default below.
 * MARKETING: refine copy + cadence
 */
/** Read a positive-integer day threshold from env, else the default. */
function envDay(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** The state nudge (first-call / api / gateway / provider, pickStateNudge): T+2d. */
export const STATE_NUDGE_DAY = envDay('LIFECYCLE_STATE_NUDGE_DAY', 2);
/** The onboarding example (lifecycle.example-showcase): T+5d. */
export const SHOWCASE_DAY = envDay('LIFECYCLE_SHOWCASE_DAY', 5);
/** Last touch (the getting-started guide, then stop): T+10d. */
export const LAST_TOUCH_DAY = envDay('LIFECYCLE_LAST_TOUCH_DAY', 10);

/**
 * Only signups from roughly the last window are swept. Older accounts
 * that never activated are past the point where a "finish setup" email
 * is welcome, and it keeps the sweep query bounded. Must exceed
 * LAST_TOUCH_DAY so the day-10 touch (and a just-after-10 activation
 * congrats) still falls inside the window.
 */
export const SWEEP_LOOKBACK_DAYS = envDay('LIFECYCLE_SWEEP_LOOKBACK_DAYS', 11);

/**
 * Confirm-your-email reminders for accounts still unverified: the first
 * at +1 day, the second at +3 days after signup, then nothing. Env:
 * LIFECYCLE_VERIFY_REMINDER_FIRST_DAY / LIFECYCLE_VERIFY_REMINDER_SECOND_DAY.
 */
export const VERIFY_REMINDER_FIRST_DAY = envDay('LIFECYCLE_VERIFY_REMINDER_FIRST_DAY', 1);
export const VERIFY_REMINDER_SECOND_DAY = envDay('LIFECYCLE_VERIFY_REMINDER_SECOND_DAY', 3);

/**
 * Unverified signups older than this are not swept: a sweep that missed
 * a day still catches the +3 reminder, and an account that ignored both
 * stays out of the query for good.
 */
export const VERIFY_REMINDER_LOOKBACK_DAYS = VERIFY_REMINDER_SECOND_DAY + 2;

/** Shape stored under user.preferences.lifecycle. All timestamps are ISO strings. */
interface LifecycleState {
  optOut?: boolean;
  welcome?: string;
  /** Confirm-your-email reminders (unverified accounts only). */
  verifyReminder1?: string;
  verifyReminder2?: string;
  /** The single state-aware T+2 nudge (whichever step they were stuck on). */
  stateNudge?: string;
  showcase?: string;
  lastTouch?: string;
  /** Post-activation good-moment congrats (fires ON activation, once). */
  activatedCongrats?: string;
  /** Legacy marker: first time we observed the user activated. */
  activated?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class LifecycleEmailService {
  private readonly logger = new Logger(LifecycleEmailService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(UserOrganization)
    private readonly userOrgRepo: Repository<UserOrganization>,
    @InjectRepository(Agent)
    private readonly agentRepo: Repository<Agent>,
    @InjectRepository(LlmProvider)
    private readonly providerRepo: Repository<LlmProvider>,
    @InjectRepository(AuditLog)
    private readonly auditRepo: Repository<AuditLog>,
    private readonly mailService: MailService,
    private readonly onboardingService: OnboardingService,
    private readonly authService: AuthService,
    @Optional() private readonly starterModels?: StarterModelService,
  ) {}

  /**
   * Opt-in gate. Lifecycle activation emails are an operator/growth tool:
   * the instance operator emailing their OWN signups, not a per-tenant
   * feature. A self-hoster running almyty for an internal team must never
   * send surprise "finish setup" emails, so the whole feature is OFF
   * unless the operator explicitly enables it (the almyty SaaS sets it
   * true). RESEND_API_KEY being unset is a second natural gate. Default
   * OFF: only "true"/"1"/"yes" (case-insensitive) turns it on.
   */
  isEnabled(): boolean {
    const raw = (process.env.LIFECYCLE_EMAILS_ENABLED ?? '').trim().toLowerCase();
    return raw === 'true' || raw === '1' || raw === 'yes';
  }

  private appUrl(): string {
    return (
      process.env.APP_URL ||
      process.env.FRONTEND_URL ||
      DEFAULT_APP_URL
    );
  }

  /**
   * Compact, purpose-scoped HMAC unsubscribe token.
   */
  private signUnsubToken(userId: string): string {
    // Compact HMAC token (userId.sig) rather than a JWT — a JWT made the
    // unsubscribe URL enormous. Purpose-scoped so it can't double as a
    // session token; no expiry (unsubscribe must work forever).
    const sig = createHmac('sha256', process.env.JWT_SECRET || '')
      .update(`lifecycle-unsub:${userId}`)
      .digest('base64url')
      .slice(0, 16);
    return `${userId}.${sig}`;
  }

  /** Verify an unsubscribe token; returns the userId or null. */
  verifyUnsubToken(token: string): string | null {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const userId = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = createHmac('sha256', process.env.JWT_SECRET || '')
      .update(`lifecycle-unsub:${userId}`)
      .digest('base64url')
      .slice(0, 16);
    // Compare as bytes. `timingSafeEqual` THROWS on a byte-length
    // mismatch, and two strings of equal length can differ in bytes the
    // moment one carries a multi-byte character — so a token whose
    // signature was 16 characters including e.g. "é" escaped this
    // function as a RangeError and turned the public unsubscribe
    // endpoint into a 500 instead of the neutral confirmation page.
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    return userId;
  }

  /** Absolute unsubscribe URL embedded in every lifecycle email footer. */
  unsubscribeUrl(userId: string): string {
    const token = encodeURIComponent(this.signUnsubToken(userId));
    return `${this.appUrl()}/lifecycle/unsubscribe?token=${token}`;
  }

  private readState(user: User): LifecycleState {
    const prefs = user.preferences || {};
    return (prefs.lifecycle as LifecycleState) || {};
  }

  /**
   * Persist a patch onto preferences.lifecycle without clobbering other
   * preference keys. Read-modify-write on the JSON column.
   */
  private async writeState(userId: string, patch: Partial<LifecycleState>): Promise<void> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) return;
    const prefs = user.preferences || {};
    const lifecycle: LifecycleState = { ...(prefs.lifecycle as LifecycleState), ...patch };
    user.preferences = { ...prefs, lifecycle };
    await this.userRepo.save(user);
  }

  /**
   * Welcome email — fired from the email-verification path. Skips unless
   * the user is verified, not opted out, and hasn't already had a welcome.
   */
  async sendWelcome(userId: string): Promise<void> {
    if (!this.isEnabled()) return;

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) return;
    if (!user.verifiedAt) return; // verified-only

    const state = this.readState(user);
    if (state.optOut) return; // opt-out honored
    if (state.welcome) return; // dedupe

    const ok = await this.mailService.sendTemplate(user.email, 'lifecycle.welcome', {
      firstName: user.firstName,
      appUrl: this.appUrl(),
      unsubscribeUrl: this.unsubscribeUrl(user.id),
    });

    if (ok) {
      await this.writeState(user.id, { welcome: new Date().toISOString() });
    } else {
      this.logger.warn(`Lifecycle welcome send failed for user ${user.id}`);
    }
  }

  /**
   * Daily sweep: for each recently-verified, not-opted-out signup whose
   * org has NOT activated (no first_call), send at most ONE due nudge,
   * gated by days-since-signup and which nudges were already sent. Then
   * the confirm-your-email reminders for recent unverified signups.
   */
  async runNudgeSweep(): Promise<{ scanned: number; sent: number }> {
    if (!this.isEnabled()) return { scanned: 0, sent: 0 };

    const now = Date.now();
    const cutoff = new Date(now - SWEEP_LOOKBACK_DAYS * DAY_MS);

    // Verified, created within the lookback window. Opt-out and dedupe are
    // filtered per-user below (they live inside the JSON column).
    const candidates = await this.userRepo.find({
      where: {
        verifiedAt: Not(IsNull()),
        createdAt: MoreThan(cutoff),
      },
    });

    let sent = 0;
    for (const user of candidates) {
      try {
        if (await this.processNudge(user, now)) sent++;
      } catch (err: any) {
        // One bad user must never abort the sweep.
        this.logger.warn(`Lifecycle nudge failed for user ${user.id}: ${err?.message}`);
      }
    }

    this.logger.log(`Lifecycle nudge sweep: ${candidates.length} scanned, ${sent} sent`);

    const reminders = await this.runVerifyReminders(now);
    return { scanned: candidates.length + reminders.scanned, sent: sent + reminders.sent };
  }

  /**
   * Confirm-your-email reminders: an account still unverified gets a fresh
   * verification link at +1 day and at +3 days after signup. Never more
   * than those two: once the second is recorded nothing else goes out, and
   * a sweep that first sees the account on day 3 sends only the second.
   * Verifying stops them (the query and AuthService both check).
   */
  async runVerifyReminders(now: number = Date.now()): Promise<{ scanned: number; sent: number }> {
    if (!this.isEnabled()) return { scanned: 0, sent: 0 };

    const cutoff = new Date(now - VERIFY_REMINDER_LOOKBACK_DAYS * DAY_MS);
    const candidates = await this.userRepo.find({
      where: {
        verifiedAt: IsNull(),
        isVerified: false,
        isActive: true,
        createdAt: MoreThan(cutoff),
      },
    });

    let sent = 0;
    for (const user of candidates) {
      try {
        if (await this.processVerifyReminder(user, now)) sent++;
      } catch (err: any) {
        this.logger.warn(`Verification reminder failed for user ${user.id}: ${err?.message}`);
      }
    }

    this.logger.log(`Verification reminders: ${candidates.length} scanned, ${sent} sent`);
    return { scanned: candidates.length, sent };
  }

  private async processVerifyReminder(user: User, now: number): Promise<boolean> {
    if (user.verifiedAt || user.isVerified) return false;
    const state = this.readState(user);
    if (state.optOut) return false;
    if (state.verifyReminder2) return false; // both done (or the second covered both)

    const days = Math.floor((now - new Date(user.createdAt).getTime()) / DAY_MS);
    let key: 'verifyReminder1' | 'verifyReminder2';
    if (days >= VERIFY_REMINDER_SECOND_DAY) key = 'verifyReminder2';
    else if (days >= VERIFY_REMINDER_FIRST_DAY && !state.verifyReminder1) key = 'verifyReminder1';
    else return false;

    const ok = await this.authService.sendEmailVerificationReminder(
      user.id,
      this.unsubscribeUrl(user.id),
      key === 'verifyReminder2',
    );
    if (!ok) return false;
    await this.writeState(user.id, { [key]: new Date().toISOString() });
    return true;
  }

  /** Returns true if an email was sent for this user this sweep. */
  private async processNudge(user: User, now: number): Promise<boolean> {
    const state = this.readState(user);
    if (state.optOut) return false; // opt-out honored

    const orgId = await this.resolveOrganizationId(user.id);
    if (!orgId) return false;

    const onboarding = await this.onboardingService.getState(orgId, user.id);
    const steps = onboarding.steps;
    const facts = await this.nudgeFacts(orgId, steps);

    const commonParams = {
      firstName: user.firstName,
      appUrl: this.appUrl(),
      unsubscribeUrl: this.unsubscribeUrl(user.id),
    };

    // Activated: a successful call or agent run. The good-moment congrats
    // goes out once; the "not yet started" touches (showcase, last touch)
    // stop. We also record `activated` the first time we see it.
    const activated = !!steps.first_call || facts.agentRun;
    if (activated && !state.activatedCongrats) {
      const sent = await this.sendNudge(user, 'lifecycle.activated-congrats', 'activatedCongrats', commonParams);
      if (sent && !state.activated) {
        await this.writeState(user.id, { activated: new Date().toISOString() });
      }
      return sent;
    }
    if (activated && !state.activated) {
      await this.writeState(user.id, { activated: new Date().toISOString() });
    }

    const days = Math.floor((now - new Date(user.createdAt).getTime()) / DAY_MS);

    // At most ONE email per sweep, evaluated latest-stage → earliest so a
    // user who has waited longer gets the more-advanced touch.
    if (!activated) {
      // T+10: last touch (the guide, then stop).
      if (days >= LAST_TOUCH_DAY && !state.lastTouch) {
        return this.sendNudge(user, 'lifecycle.last-touch', 'lastTouch', commonParams);
      }
      // T+5: the onboarding example.
      if (days >= SHOWCASE_DAY && !state.showcase) {
        return this.sendNudge(user, 'lifecycle.example-showcase', 'showcase', commonParams);
      }
    }

    // T+2: the single state nudge, for whichever step the workspace is on.
    if (days >= STATE_NUDGE_DAY && !state.stateNudge) {
      const template = pickStateNudge(facts);
      if (!template) return false;
      return this.sendNudge(user, template, 'stateNudge', commonParams);
    }

    return false;
  }

  /**
   * What the state nudge is chosen from. Org-wide: the workspace's agents
   * and providers, not only the ones this member can see.
   */
  private async nudgeFacts(organizationId: string, steps: { channel?: boolean }): Promise<NudgeFacts> {
    const [agents, providers] = await Promise.all([
      this.agentRepo.find({
        where: { organizationId, isTemporary: false, successfulExecutions: MoreThan(0) },
        select: { id: true, isTemporary: true, metadata: true, toolIds: true, agentConfig: true, pipeline: true },
      }),
      this.providerRepo.find({
        where: { organizationId },
        select: { id: true, starter: true, status: true, isHealthy: true, lastHealthCheckAt: true },
      }),
    ]);
    const working = agents.filter((a) => isOwnAgent(a));
    const active = providers.filter((p) => keyCheckPassed(p));
    const ownProvider = active.some((p) => !p.starter);
    const starter = providers.some((p) => p.starter);

    let allowance: StarterAllowance | null = null;
    if (starter && !ownProvider && this.starterModels) {
      allowance = await this.starterModels.allowanceFor(organizationId).catch(() => null);
    }
    const starterUsable = active.some((p) => p.starter) && !!allowance && !allowance.exhausted;
    const starterUsedUp = !!allowance && allowance.exhausted;

    return {
      usableModel: ownProvider || starterUsable,
      agentRun: working.length > 0,
      workingAgentHasTool: working.some(agentHasTool),
      sharedChannel: !!steps.channel,
      needsOwnProvider:
        !ownProvider && (starterUsedUp || (await this.triedOwnProvider(organizationId, providers))),
    };
  }

  /**
   * The workspace tried to add a provider of its own: one is saved that has
   * not passed its key check, or the audit log has a provider being added
   * (a connect whose check failed removes the row but leaves that entry).
   * The starter connection is never audited, so it does not count.
   */
  private async triedOwnProvider(organizationId: string, providers: Array<Pick<LlmProvider, 'starter'>>): Promise<boolean> {
    if (providers.some((p) => !p.starter)) return true;
    const added = await this.auditRepo
      .count({ where: { organizationId, resourceType: AuditResource.LLM_PROVIDER, action: AuditAction.CREATE } })
      .catch(() => 0);
    return added > 0;
  }

  private async sendNudge(
    user: User,
    template: string,
    stateKey: keyof LifecycleState,
    params: Record<string, any>,
  ): Promise<boolean> {
    const ok = await this.mailService.sendTemplate(user.email, template, params);
    if (ok) {
      await this.writeState(user.id, { [stateKey]: new Date().toISOString() });
      return true;
    }
    this.logger.warn(`Lifecycle ${template} send failed for user ${user.id}`);
    return false;
  }

  /**
   * A user's organization for onboarding lookup: their OWNER membership if
   * any, else the earliest active membership. Deterministic by joinedAt.
   */
  private async resolveOrganizationId(userId: string): Promise<string | null> {
    const memberships = await this.userOrgRepo.find({
      where: { userId, isActive: true },
      order: { joinedAt: 'ASC' },
    });
    if (memberships.length === 0) return null;
    const owned = memberships.find((m) => m.role === OrganizationRole.OWNER);
    return (owned ?? memberships[0]).organizationId;
  }

  /** Set (or clear) the per-user opt-out flag. */
  async setOptOut(userId: string, optOut: boolean): Promise<void> {
    await this.writeState(userId, { optOut });
  }
}
