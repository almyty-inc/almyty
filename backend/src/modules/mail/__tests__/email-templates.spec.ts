import { readFileSync } from 'fs';
import { join } from 'path';

import {
  EMAIL_COPY,
  renderEmailTemplate,
  renderBaseLayout,
  hasEmailTemplate,
  escapeHtml,
} from '../email-templates';
import { APP_PATHS } from '../email-copy';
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
    expect(args.subject).toBe('Confirm your email for almyty');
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
    // White page, v1 text / secondary tokens (the rule: see the footer tests).
    expect(html).toContain('background-color: #FFFFFF');
    expect(html).toContain('color: #141E30');
    expect(html).toContain('color: #5C6980');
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

  it('the footer keeps the org line and carries no tagline, in any email', () => {
    const { html } = renderEmailTemplate('approval.pending', params);
    expect(html).toContain('Sent for Acme');
    expect(html).toContain('border-top: 1px solid #E6EBF2');
    for (const id of Object.keys(EMAIL_COPY)) {
      const rendered = renderEmailTemplate(id, params);
      expect(rendered.html).not.toMatch(/full-stack platform/i);
      expect(rendered.text).not.toMatch(/full-stack platform/i);
    }
  });

  it('the account welcome keeps its signature', () => {
    const { html, text } = renderEmailTemplate('account.welcome', params);
    expect(html).toContain('The almyty team');
    expect(text).toContain('The almyty team');
  });

  it('an email with nothing to put under the rule ends with its body: no rule, no empty footer', () => {
    expect(renderEmailTemplate('lifecycle.nudge-api', params).html).not.toContain('border-top: 1px solid');
    const reset = renderEmailTemplate('account.password_reset', { resetUrl: 'https://app.almyty.com/reset?t=1' });
    expect(reset.html).not.toContain('border-top: 1px solid');
  });

  it('a link that is not http(s) or mailto never reaches an href', () => {
    const { html } = renderEmailTemplate('account.password_reset', { resetUrl: 'javascript:alert(1)' });
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="#"');
  });

  it('a name in a heading is escaped once, not twice', () => {
    const { html } = renderEmailTemplate('invite.received', { ...params, organizationName: "O'Brien <b>" });
    expect(html).toContain('Join O&#x27;Brien &lt;b&gt; on almyty');
    expect(html).not.toContain('&amp;#x27;');
  });

  it('the verification reminders carry the fresh link and an unsubscribe; the verify email does not', () => {
    const verify = renderEmailTemplate('account.verify_email', params);
    for (const final of [false, true]) {
      const reminder = renderEmailTemplate('account.verify_email_reminder', { ...params, final });
      expect(reminder.subject).not.toBe(verify.subject);
      expect(reminder.html).toContain(`href="${params.verifyUrl}"`);
      expect(reminder.html).toContain(`href="${params.unsubscribeUrl}"`);
      expect(reminder.text).toContain(params.verifyUrl);
    }
    expect(verify.html).not.toContain('Unsubscribe');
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
    expect(args.subject).toBe('Your almyty confirmation link');
    expect(args.text).toContain('https://app.example.com/auth/verify-email?token=tok');
    expect(args.html).toContain('href="https://app.example.com/lifecycle/unsubscribe?token=x"');
  });

  it('final: the second reminder goes out in the last-reminder wording', async () => {
    const service = new MailService();
    const spy = jest.spyOn(service, 'send');
    await service.sendEmailVerification('u@example.com', 'tok', 'Ada', {
      reminder: true,
      final: true,
      unsubscribeUrl: 'https://app.example.com/lifecycle/unsubscribe?token=x',
    });
    expect(spy.mock.calls[0][0].subject).toBe('One last reminder to confirm your almyty email');
  });
});

/**
 * The signup and setup-series copy, line for line as the copywriter
 * delivered it, and the page each button opens.
 */
describe('signup and setup-series copy', () => {
  const p = {
    appUrl: 'https://app.example.com',
    unsubscribeUrl: 'https://app.example.com/lifecycle/unsubscribe?token=u1.sig',
    verifyUrl: 'https://app.example.com/auth/verify-email?token=t',
    dashboardUrl: 'https://app.example.com/dashboard',
    organizationName: 'Acme',
    firstName: 'Ada',
  };
  const SETUP_FOOTER = 'You’re receiving setup tips for your almyty account.';
  const EXPIRY = 'This link expires in seven days.';

  const cases: Array<{
    id: string;
    params?: Record<string, any>;
    subject: string;
    heading: string;
    body: string;
    button: [string, string];
    footer: string;
    unsubscribe: boolean;
  }> = [
    {
      id: 'account.verify_email',
      subject: 'Confirm your email for almyty',
      heading: 'Is this the right address?',
      body: 'Confirm this address to finish setting up your almyty account.',
      button: ['Confirm my email', p.verifyUrl],
      footer: `${EXPIRY} If you didn’t sign up, you can ignore this email.`,
      unsubscribe: false,
    },
    {
      id: 'account.verify_email_reminder',
      subject: 'Your almyty confirmation link',
      heading: 'Finish confirming your email',
      body: 'Here’s a fresh link for the almyty account you started yesterday.',
      button: ['Confirm my email', p.verifyUrl],
      footer: EXPIRY,
      unsubscribe: true,
    },
    {
      id: 'account.verify_email_reminder',
      params: { final: true },
      subject: 'One last reminder to confirm your almyty email',
      heading: 'Still want to try almyty?',
      body: 'You can confirm your address below. This is the last confirmation reminder.',
      button: ['Confirm my email', p.verifyUrl],
      footer: EXPIRY,
      unsubscribe: true,
    },
    {
      id: 'account.welcome',
      subject: 'Your almyty workspace is ready',
      heading: 'Welcome to almyty',
      body: 'Your workspace is where you build agents and decide which tools they can use. Open it whenever you’re ready to make your first one.',
      button: ['Open my workspace', 'https://app.example.com/dashboard'],
      footer: 'The almyty team',
      unsubscribe: false,
    },
    {
      id: 'lifecycle.welcome',
      subject: 'Give your first agent a small job',
      heading: 'What do you find yourself doing twice?',
      body: 'Start with something you already know how to check. If you review meeting notes, for example, give your agent one instruction: “Pull out every promise and who made it.” Save it, open Try it and paste a few lines of notes. You’ll know right away whether it missed one.',
      button: ['Build my first agent', 'https://app.example.com/agents/new'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.nudge-first-call',
      subject: 'Try your agent on one real example',
      heading: 'See what it does',
      body: 'Open your agent, choose Try it and give it a small task. If the answer misses something, change one instruction and try the same example again.',
      button: ['Open my agents', 'https://app.example.com/agents'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.nudge-api',
      subject: 'Give your agent a way to look things up',
      heading: 'Connect one tool',
      body: 'Pick a question your agent can’t answer from the conversation alone. Connect the system that has the answer and give your agent one lookup it may use. Ask the question again and open the run to see what came back.',
      button: ['Connect a tool', 'https://app.example.com/apis/new'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.nudge-gateway',
      subject: 'Let a teammate try your agent',
      heading: 'Give it a chat link',
      body: 'Open the agent’s Channels tab and add a web chat. Choose who can use it, set its limits and share the link. Your teammate can ask a question without opening the builder.',
      button: ['Open my agents', 'https://app.example.com/agents'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.nudge-provider',
      subject: 'Choose the model for your agent’s next runs',
      heading: 'Bring your own model',
      body: 'If you plan to keep using your agent beyond the starter allowance, connect your model provider. Select its model on the agent and rerun a familiar task to check the result.',
      button: ['Connect a model', 'https://app.example.com/models/providers/new'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.example-showcase',
      subject: 'The customer says the files will arrive Monday',
      heading: 'The reminder can wait',
      body: 'In this onboarding example, the agent picks up the customer’s reply and waits. When the files arrive in Drive, it shows the proposed kickoff invite to the person who can approve it. The walkthrough shows how to give an agent that responsibility.',
      button: ['See the onboarding example', 'https://docs.almyty.com/tutorials/customer-onboarding'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.last-touch',
      subject: 'Keep this guide for your next idea',
      heading: 'When you’re ready to build',
      body: 'Here’s the getting-started guide for the next time you have a job in mind. It walks you from choosing a model to trying your agent. This is the last email in this setup series.',
      button: ['Open the guide', 'https://docs.almyty.com/'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
    {
      id: 'lifecycle.activated-congrats',
      subject: 'Your first almyty call went through',
      heading: 'Try it with a different input',
      body: 'Your first call succeeded. Try a case where you already know the answer. Open the result and check what came back before you give someone else access.',
      button: ['Open my workspace', 'https://app.example.com/dashboard'],
      footer: SETUP_FOOTER,
      unsubscribe: true,
    },
  ];

  it('covers every variant: three confirm emails, the account welcome and eight setup emails', () => {
    expect(cases).toHaveLength(12);
  });

  it.each(cases.map((c) => [`${c.id}${c.params?.final ? ' (final)' : ''}`, c] as const))('%s', (_name, c) => {
    const copy = EMAIL_COPY[c.id]({ ...p, ...(c.params ?? {}) });
    expect(copy.subject).toBe(c.subject);
    expect(copy.heading).toBe(c.heading);
    expect(copy.body).toEqual([c.body]);
    expect(copy.button).toEqual({ label: c.button[0], url: c.button[1] });
    expect(copy.footerNote).toBe(c.footer);
    expect(copy.unsubscribeUrl).toBe(c.unsubscribe ? p.unsubscribeUrl : undefined);

    // Plain text: the same words, then "<button>: <url>", then the footer and its link.
    const rendered = renderEmailTemplate(c.id, { ...p, ...(c.params ?? {}) });
    const expected = [c.body, `${c.button[0]}: ${c.button[1]}`, c.footer, c.unsubscribe ? `Unsubscribe: ${p.unsubscribeUrl}` : '']
      .filter(Boolean)
      .join(' ');
    expect(rendered.text).toBe(expected);
    expect(rendered.subject).toBe(c.subject);
    expect(rendered.html).toContain(`href="${c.button[1]}"`);
  });

  it('every app button opens a page the frontend routes', () => {
    const app = readFileSync(join(__dirname, '../../../../../frontend/src/App.tsx'), 'utf8');
    for (const path of Object.values(APP_PATHS)) {
      expect(app).toContain(`<Route path="${path}"`);
    }
  });
});