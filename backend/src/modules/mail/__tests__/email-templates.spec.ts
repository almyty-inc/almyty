import {
  EMAIL_COPY,
  renderEmailTemplate,
  renderBaseLayout,
  hasEmailTemplate,
  escapeHtml,
} from '../email-templates';
import { NOTIFICATION_EVENT_TYPES } from '../../notifications/notification-types';
import { MailService } from '../mail.service';
import { snapshotEnv } from '../../../test/env';

describe('email templates', () => {
  it('has a dedicated template for every notification event type', () => {
    // account.welcome etc. are all covered; nothing falls back to the
    // generic renderer for the known event set.
    for (const type of NOTIFICATION_EVENT_TYPES) {
      expect(hasEmailTemplate(type)).toBe(true);
    }
  });

  it('every template renders subject, branded html, and a plain-text part', () => {
    const params = {
      organizationName: 'Acme',
      inviterName: 'Ada',
      role: 'member',
      acceptUrl: 'https://app.example.com/invite/accept?token=t',
      resetUrl: 'https://app.example.com/reset?token=t',
      verifyUrl: 'https://app.example.com/verify?token=t',
      dashboardUrl: 'https://app.example.com/dashboard',
      approvalUrl: 'https://app.example.com/approvals/1',
      runUrl: 'https://app.example.com/approvals/1',
      agentUrl: 'https://app.example.com/agents/1',
      firstName: 'Ada',
      reason: 'because',
      status: 'approved',
      agentName: 'My Agent',
      error: 'boom',
      level: 'soft',
      spent: '$5.00',
      limit: '$10.00',
      pct: 50,
      scope: 'your organization',
      periodType: 'month',
      behavior: 'warn_log',
      days: 14,
      banked: false,
      kind: 'sso',
      detail: 'saml',
      memberEmail: 'left@example.com',
      totalDeleted: 42,
      summary: '42 runs',
    };

    for (const type of NOTIFICATION_EVENT_TYPES) {
      const rendered = renderEmailTemplate(type, params);
      expect(rendered.subject.length).toBeGreaterThan(0);
      expect(rendered.subject).not.toMatch(/[\r\n]/);
      // Branded base layout: wordmark + brand-blue primary, inline CSS only.
      expect(rendered.html).toContain('almyty');
      expect(rendered.html).toContain('#1469EC');
      expect(rendered.html).not.toMatch(/<link|<script|https?:\/\/(fonts|cdn)\./);
      // Plain-text alternative present and single-line safe.
      expect(rendered.text.length).toBeGreaterThan(0);
      expect(rendered.text).not.toMatch(/[\r\n]/);
    }
  });

  it('escapes user-supplied values (stored-XSS defense)', () => {
    const rendered = renderEmailTemplate('invite.received', {
      inviterName: '<a href="http://phishing.example">Click to verify</a>',
      organizationName: 'Acme<script>alert(1)</script>',
      role: 'member',
      acceptUrl: 'https://app.example.com/invite?token=t',
    });
    expect(rendered.html).not.toContain('<a href="http://phishing.example">');
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).toContain('&lt;script&gt;');
  });

  it('renders the CTA button with the target URL', () => {
    const rendered = renderEmailTemplate('account.password_reset', {
      resetUrl: 'https://app.example.com/auth/reset-password?token=abc',
    });
    // The href carries the URL as itself (only attribute-breaking characters are escaped).
    expect(rendered.html).toContain('href="https://app.example.com/auth/reset-password?token=abc"');
    expect(rendered.text).toContain('https://app.example.com/auth/reset-password?token=abc');
  });

  it('unknown templates fall back to a generic branded email', () => {
    const rendered = renderEmailTemplate('future.event', {
      title: 'Something happened',
      body: 'details',
    });
    expect(rendered.subject).toBe('Something happened');
    expect(rendered.html).toContain('almyty');
  });

  it('renderBaseLayout shows the org context in the footer', () => {
    const html = renderBaseLayout({
      heading: 'H',
      bodyHtml: '<p>b</p>',
      orgName: 'Acme & Co',
    });
    expect(html).toContain('Sent for Acme &amp; Co');
  });

  it('escapeHtml handles null/undefined', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
  });
});

describe('always-on emails', () => {
  it('a daily summary keeps its lines, one paragraph each, and is titled as a summary', () => {
    const message = 'Support agent, the last 24 hours:\n- It was woken twice by its timer.\n- Waiting for your OK: issue_refund <b>.';
    const rendered = renderEmailTemplate('agent.report', { agentName: 'Support agent', message, agentUrl: 'https://app.example.com/a', digest: true });
    expect(rendered.subject).toBe('Support agent: daily summary');
    expect(rendered.html).toContain('the last 24 hours');
    expect(rendered.html).toContain('- It was woken twice by its timer.');
    expect(rendered.html).toContain('issue_refund &lt;b&gt;.');
    expect(rendered.text.split('\n')).toEqual(message.split('\n'));
    // A wake's report reads as before.
    expect(renderEmailTemplate('agent.report', { agentName: 'Support agent', message: 'Done.' }).subject).toBe('Support agent reported');
  });

  it('a pause for plan room says it ends by itself; any other says nothing runs until you look', () => {
    const capacity = renderEmailTemplate('agent.paused', { agentName: 'Support agent', message: 'Your plan includes 3.', resumesItself: true });
    expect(capacity.text).toContain('It turns back on by itself when your plan has room again.');
    expect(capacity.text).not.toContain('Nothing runs until');
    const loop = renderEmailTemplate('agent.paused', { agentName: 'Support agent', message: 'It woke too often.' });
    expect(loop.text).toContain('Nothing runs until you turn Always on back on.');
  });
});

describe('MailService (template integration, dev mode: no RESEND_API_KEY)', () => {
  const restore = snapshotEnv('RESEND_API_KEY', 'MAIL_FROM', 'EMAIL_FROM');

  beforeEach(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.MAIL_FROM;
    delete process.env.EMAIL_FROM;
  });

  afterAll(() => {
    restore();
  });

  it('defaults the sender to MAIL_FROM > EMAIL_FROM > notifications@almyty.com', () => {
    expect((new MailService() as any).fromEmail).toBe('almyty <notifications@almyty.com>');

    process.env.EMAIL_FROM = 'almyty <legacy@almyty.com>';
    expect((new MailService() as any).fromEmail).toBe('almyty <legacy@almyty.com>');

    process.env.MAIL_FROM = 'almyty <notifications@almyty.com>';
    expect((new MailService() as any).fromEmail).toBe('almyty <notifications@almyty.com>');
  });

  it('sendTemplate renders the template and delegates to send()', async () => {
    const service = new MailService();
    const spy = jest.spyOn(service, 'send');

    await service.sendTemplate('to@example.com', 'account.verify_email', {
      verifyUrl: 'https://app.example.com/auth/verify-email?token=t',
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const args = spy.mock.calls[0][0];
    expect(args.to).toBe('to@example.com');
    expect(args.subject).toBe('Verify your email for almyty');
    expect(args.html).toContain('#1469EC');
    expect(args.text).toContain('https://app.example.com/auth/verify-email?token=t');
  });

  it('sendInvitation keeps its signature and routes through the branded template', async () => {
    const service = new MailService();
    const spy = jest.spyOn(service, 'send');

    const ok = await service.sendInvitation({
      to: 'invitee@example.com',
      organizationName: 'Acme',
      inviterName: 'Ada',
      role: 'member',
      inviteToken: 'tok&en',
      isNewUser: false,
    });

    expect(ok).toBe(true);
    const args = spy.mock.calls[0][0];
    expect(args.subject).toContain("You're invited to Acme");
    // Token URL-encoded into the accept link.
    expect(args.text).toContain('token=tok%26en');
    expect(args.html).toContain('#1469EC');
  });

  it('sendPasswordReset keeps its signature and routes through the branded template', async () => {
    const service = new MailService();
    const spy = jest.spyOn(service, 'send');

    await service.sendPasswordReset('u@example.com', 'reset-token');

    const args = spy.mock.calls[0][0];
    expect(args.subject).toBe('Reset your almyty password');
    expect(args.text).toContain('reset-password?token=reset-token');
  });

  it('sendEmailVerification builds the frontend link with the encoded token', async () => {
    const service = new MailService();
    const spy = jest.spyOn(service, 'send');

    await service.sendEmailVerification('u@example.com', 'a b', 'Ada');

    const args = spy.mock.calls[0][0];
    expect(args.text).toContain('verify-email?token=a%20b');
  });
});

describe('email layout: design system v1', () => {
  const ALL = Object.keys(EMAIL_COPY);
  const LIFECYCLE = ALL.filter((id) => id.startsWith('lifecycle.'));
  const params = {
    firstName: 'Ada',
    organizationName: 'Acme',
    appUrl: 'https://app.example.com',
    unsubscribeUrl: 'https://app.example.com/lifecycle/unsubscribe?token=u1.sig',
    verifyUrl: 'https://app.example.com/auth/verify-email?token=t',
    resetUrl: 'https://app.example.com/reset?token=t',
    acceptUrl: 'https://app.example.com/invite?token=t',
    dashboardUrl: 'https://app.example.com/dashboard',
    approvalUrl: 'https://app.example.com/approvals/1',
    agentName: 'Agent',
    code: '123456',
    models: [{ name: 'm1' }],
    url: 'https://app.example.com/models',
  };

  it('covers the whole journey, including the new verification reminder', () => {
    for (const id of [
      'account.verify_email',
      'account.verify_email_reminder',
      'account.welcome',
      'lifecycle.welcome',
      'lifecycle.nudge-provider',
      'lifecycle.nudge-api',
      'lifecycle.nudge-gateway',
      'lifecycle.nudge-first-call',
      'lifecycle.example-showcase',
      'lifecycle.last-touch',
      'lifecycle.activated-congrats',
    ]) {
      expect(hasEmailTemplate(id)).toBe(true);
    }
  });

  it.each(ALL)('%s is a full, email-safe document in the v1 colours', (id) => {
    const { html } = renderEmailTemplate(id, params);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain('role="presentation"');
    // White page, v1 text / secondary / rule tokens.
    expect(html).toContain('background-color: #FFFFFF');
    expect(html).toContain('color: #141E30');
    expect(html).toContain('color: #5C6980');
    expect(html).toContain('border-top: 1px solid #E6EBF2');
    // Manrope first, with email-safe fallbacks.
    expect(html).toContain('font-family: Manrope, Arial, Helvetica, sans-serif');
    // The lightning mark from almyty.com and the lowercase wordmark.
    expect(html).toContain('<img src="https://almyty.com/favicon.svg"');
    expect(html).toMatch(/>almyty<\/td>/);
    expect(html).not.toMatch(/>Almyty</);
    // Dark-mode tolerant: the v1 dark tokens behind prefers-color-scheme.
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(html).toContain('#101827');
    // Old identity gone; no gradient, no violet, no web font or script.
    expect(html).not.toMatch(/#7C3AED|#8b5cf6|#a78bfa|violet|gradient/i);
    expect(html).not.toMatch(/<link|<script|https?:\/\/(fonts|cdn)\./);
    expect(html).not.toContain('—'); // em-dash
  });

  it('the primary button is solid brand blue', () => {
    const { html } = renderEmailTemplate('account.password_reset', params);
    expect(html).toContain('bgcolor="#1469EC" style="border-radius: 8px; background-color: #1469EC;"');
    expect(html).toMatch(/class="am-btn-link" href="https:\/\/app\.example\.com\/reset\?token=t"[^>]*color: #FFFFFF/);
  });

  it('EMAIL_LOGO_URL swaps the mark (e.g. for a PNG)', () => {
    const restore = snapshotEnv('EMAIL_LOGO_URL');
    process.env.EMAIL_LOGO_URL = 'https://almyty.com/mark.png';
    try {
      expect(renderEmailTemplate('account.password_reset', params).html).toContain('<img src="https://almyty.com/mark.png"');
    } finally {
      restore();
    }
  });

  it.each(LIFECYCLE)('%s keeps its unsubscribe link in the HTML footer and in the text part', (id) => {
    const rendered = renderEmailTemplate(id, params);
    expect(rendered.html).toContain(`href="${params.unsubscribeUrl}"`);
    expect(rendered.html).toContain('>Unsubscribe</a>');
    expect(rendered.text).toContain(`Unsubscribe: ${params.unsubscribeUrl}`);
  });

  it('transactional emails carry no unsubscribe link', () => {
    for (const id of ['account.verify_email', 'account.password_reset', 'invite.received', 'approval.pending']) {
      expect(renderEmailTemplate(id, params).html).not.toContain('Unsubscribe');
    }
  });

  it('the footer keeps the org line and the tagline', () => {
    const { html } = renderEmailTemplate('approval.pending', params);
    expect(html).toContain('Sent for Acme');
    expect(html).toContain('almyty: the full-stack platform for AI agents');
  });

  it('a link that is not http(s) or mailto never reaches an href', () => {
    const { html } = renderEmailTemplate('account.password_reset', { resetUrl: 'javascript:alert(1)' });
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="#"');
  });

  it('a name in a heading is escaped once, not twice', () => {
    const { html } = renderEmailTemplate('lifecycle.welcome', { ...params, firstName: "O'Brien <b>" });
    expect(html).toContain('Welcome to almyty, O&#x27;Brien &lt;b&gt;');
    expect(html).not.toContain('&amp;#x27;');
  });

  it('the verification reminder is the verify email marked as a reminder, with a fresh link and an unsubscribe', () => {
    const reminder = renderEmailTemplate('account.verify_email_reminder', params);
    const verify = renderEmailTemplate('account.verify_email', params);
    expect(reminder.subject).toBe(`Reminder: ${verify.subject}`);
    expect(reminder.html).toContain('Reminder: Verify your email address');
    expect(reminder.html).toContain(`href="${params.verifyUrl}"`);
    expect(reminder.html).toContain(`href="${params.unsubscribeUrl}"`);
    expect(reminder.text).toContain(params.verifyUrl);
  });

  it('copy and layout are separate: copy entries carry no colours', () => {
    for (const id of ALL) {
      const copy = EMAIL_COPY[id](params);
      const all = JSON.stringify(copy);
      expect(all).not.toMatch(/#[0-9A-Fa-f]{6}/);
    }
  });

  it('layout snapshot', () => {
    const restore = snapshotEnv('EMAIL_LOGO_URL');
    delete process.env.EMAIL_LOGO_URL;
    try {
      expect(
        renderBaseLayout({
          heading: 'Heading',
          bodyHtml: '<p style="margin: 0 0 12px;">Body with <code>code</code></p>',
          button: { label: 'Do it', url: 'https://app.example.com/x' },
          footerNote: 'Small print.',
          orgName: 'Acme',
          unsubscribeUrl: 'https://app.example.com/u',
        }),
      ).toMatchSnapshot();
    } finally {
      restore();
    }
  });
});

describe('MailService verification reminder', () => {
  const restore = snapshotEnv('RESEND_API_KEY', 'FRONTEND_URL');
  beforeEach(() => {
    delete process.env.RESEND_API_KEY;
    process.env.FRONTEND_URL = 'https://app.example.com';
  });
  afterAll(() => restore());

  it('sends the reminder template with the same verify link', async () => {
    const service = new MailService();
    const spy = jest.spyOn(service, 'send');
    await service.sendEmailVerification('u@example.com', 'tok', 'Ada', {
      reminder: true,
      unsubscribeUrl: 'https://app.example.com/lifecycle/unsubscribe?token=x',
    });
    const args = spy.mock.calls[0][0];
    expect(args.subject).toBe('Reminder: Verify your email for almyty');
    expect(args.text).toContain('https://app.example.com/auth/verify-email?token=tok');
    expect(args.html).toContain('href="https://app.example.com/lifecycle/unsubscribe?token=x"');
  });
});
