import { Injectable, Logger } from '@nestjs/common';
import { Resend } from 'resend';

import { renderEmailTemplate } from './email-templates';

export interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

/**
 * A record of one successful send. `id` is the provider (Resend) message
 * id — previously only logged; buffered here so an in-process verifier
 * (see scripts/lifecycle-staging-verify.ts) can look the message up via
 * the Resend API and confirm delivery + rendering. In the dev/no-key
 * path there is no provider id, so `id` is null.
 */
export interface RecentSend {
  to: string;
  subject: string;
  id: string | null;
  at: string; // ISO timestamp
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private resend: Resend | null = null;
  private readonly fromEmail: string;

  /**
   * Tiny ring buffer of recent successful sends (last N). This is a
   * diagnostics aid for the staging verifier and is harmless in prod:
   * capped tightly, holds only to/subject/id/at (no bodies, no PII beyond
   * the recipient already in the send call), and is never persisted.
   */
  private static readonly RECENT_SENDS_CAP = 50;
  private readonly recentSends: RecentSend[] = [];

  constructor() {
    const apiKey = process.env.RESEND_API_KEY;
    // MAIL_FROM is the canonical sender env (the almyty.com domain is
    // verified in Resend). EMAIL_FROM is kept as a fallback for deploys
    // that already set it.
    this.fromEmail =
      process.env.MAIL_FROM ||
      process.env.EMAIL_FROM ||
      'almyty <notifications@almyty.com>';

    if (apiKey) {
      this.resend = new Resend(apiKey);
      this.logger.log('Mail service initialized with Resend');
    } else if (MailService.isProduction()) {
      // A production deploy with no mail provider cannot be allowed to
      // look like one that works. Every password reset and every invite
      // would report success and go nowhere, and the only clue would be
      // one warning at boot.
      this.logger.error(
        'RESEND_API_KEY is not set. Outbound email is DISABLED and every send will fail.',
      );
    } else {
      this.logger.warn(
        'RESEND_API_KEY not set — outbound email is disabled. Recipients and subjects ' +
          'are logged; bodies are not, because they carry password-reset and invite tokens.',
      );
    }
  }

  private static isProduction(): boolean {
    return (process.env.NODE_ENV ?? '').toLowerCase() === 'production';
  }

  /**
   * True when a mail provider is set up (RESEND_API_KEY), i.e. a
   * verification link can actually reach the person. Sign-up reads it: an
   * install that cannot send mail cannot ask its first user to confirm an
   * address (see AuthService.register).
   */
  isConfigured(): boolean {
    return this.resend !== null;
  }

  async send(options: SendEmailOptions): Promise<boolean> {
    if (!this.resend) {
      // The body is never logged.
      //
      // `options.text` for a password reset is literally
      // "Reset your almyty password: <url>?token=<live token>", and the
      // same shape carries org invite tokens. Logging it put single-use
      // credential material into stdout — readable by anyone with log
      // access, and valid for an hour — while `send()` returned true, so
      // nothing upstream ever failed. "I never got the email" then
      // looked like a delivery problem rather than a token on disk.
      this.logger.log(
        `[MAIL-DISABLED] Not sent (no RESEND_API_KEY). To: ${options.to} | Subject: ${options.subject}`,
      );

      // Outside production this is the ordinary local-dev path and
      // reporting success keeps the flow usable. In production it is a
      // misconfiguration, and a caller that believes the mail went out
      // will tell the user to check their inbox.
      if (MailService.isProduction()) return false;

      this.recordSend(options.to, options.subject, null);
      return true;
    }

    try {
      const { data, error } = await this.resend.emails.send({
        from: this.fromEmail,
        to: options.to,
        subject: options.subject,
        html: options.html,
        text: options.text,
      });

      if (error) {
        // Log only the shape we actually need (name + message). The
        // previous `JSON.stringify(error)` dumped the full Resend
        // error object including headers, request metadata, and any
        // fields a future SDK version decides to include. A future
        // error shape that echoes back a hint of the API key (e.g.
        // "auth failed for key re_xxxxxxxx...") would then land in
        // the logs verbatim.
        const name = (error as any)?.name ?? 'EmailError';
        const message = (error as any)?.message ?? 'Unknown error';
        this.logger.error(`Failed to send email to ${options.to}: ${name} — ${message}`);
        return false;
      }

      this.logger.log(`Email sent to ${options.to} (id: ${data?.id})`);
      this.recordSend(options.to, options.subject, data?.id ?? null);
      return true;
    } catch (err: any) {
      this.logger.error(`Email send error: ${err.message}`);
      return false;
    }
  }

  /** Append a successful send to the capped ring buffer. */
  private recordSend(to: string, subject: string, id: string | null): void {
    this.recentSends.push({ to, subject, id, at: new Date().toISOString() });
    if (this.recentSends.length > MailService.RECENT_SENDS_CAP) {
      this.recentSends.splice(
        0,
        this.recentSends.length - MailService.RECENT_SENDS_CAP,
      );
    }
  }

  /** Recent successful sends (newest last), for in-process verification. */
  getRecentSends(): RecentSend[] {
    return [...this.recentSends];
  }

  /** Return and clear the recent-sends buffer. */
  drainRecentSends(): RecentSend[] {
    return this.recentSends.splice(0, this.recentSends.length);
  }

  /**
   * Render a branded template (see email-templates.ts) and send it.
   * All notification/system emails go through here so every sender
   * gets the shared base layout + plain-text alternative for free.
   */
  async sendTemplate(
    to: string,
    template: string,
    params: Record<string, any> = {},
    subjectOverride?: string,
  ): Promise<boolean> {
    const rendered = renderEmailTemplate(template, params);
    return this.send({
      to,
      subject: subjectOverride ? subjectOverride.replace(/[\r\n]+/g, ' ') : rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  }

  /**
   * Invitation email — branded template. User-supplied values
   * (inviter/org names) are HTML-escaped inside the template layer;
   * see the stored-XSS note in email-templates.ts (an inviter named
   * `<a href="http://phishing.com">Click to verify</a>` must not be
   * able to rewrite the accept button into a phishing link).
   */
  async sendInvitation(params: {
    to: string;
    organizationName: string;
    inviterName: string;
    role: string;
    inviteToken: string;
    isNewUser: boolean;
  }): Promise<boolean> {
    const baseUrl = process.env.FRONTEND_URL || 'https://app.staging.almyty.com';
    // URL-encode the invite token before embedding it in a URL. Even
    // though the tokens are base64url (should be URL-safe), defensive
    // encoding costs nothing and prevents the `&` in a future token
    // format from fragmenting the query string.
    const encodedToken = encodeURIComponent(params.inviteToken);
    const acceptUrl = params.isNewUser
      ? `${baseUrl}/auth/register?invite=${encodedToken}`
      : `${baseUrl}/invite/accept?token=${encodedToken}`;

    return this.sendTemplate(params.to, 'invite.received', {
      organizationName: params.organizationName,
      inviterName: params.inviterName,
      role: params.role,
      isNewUser: params.isNewUser,
      acceptUrl,
    });
  }

  async sendPasswordReset(to: string, resetToken: string): Promise<boolean> {
    const baseUrl = process.env.FRONTEND_URL || 'https://app.staging.almyty.com';
    const encodedToken = encodeURIComponent(resetToken);
    const resetUrl = `${baseUrl}/auth/reset-password?token=${encodedToken}`;

    return this.sendTemplate(to, 'account.password_reset', { resetUrl });
  }

  /**
   * Email-address verification link. The token is a purpose-scoped
   * signed JWT minted by AuthService; the link lands on the frontend
   * page which calls GET /auth/verify-email?token=. `reminder` sends the
   * same link in the reminder wording (lifecycle sweep, +1 and +3 days).
   */
  async sendEmailVerification(
    to: string,
    verifyToken: string,
    firstName?: string,
    /** reminder: the lifecycle wording; final: the second (last) reminder. */
    options: { reminder?: boolean; unsubscribeUrl?: string; final?: boolean } = {},
  ): Promise<boolean> {
    const baseUrl = process.env.FRONTEND_URL || 'https://app.staging.almyty.com';
    const encodedToken = encodeURIComponent(verifyToken);
    const verifyUrl = `${baseUrl}/auth/verify-email?token=${encodedToken}`;

    if (options.reminder) {
      return this.sendTemplate(to, 'account.verify_email_reminder', {
        verifyUrl,
        firstName,
        unsubscribeUrl: options.unsubscribeUrl,
        final: options.final === true,
      });
    }
    return this.sendTemplate(to, 'account.verify_email', { verifyUrl, firstName });
  }
}