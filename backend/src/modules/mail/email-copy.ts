/**
 * Every word almyty emails say, one entry per template.
 *
 * This file is copy only: no colours, no tables, no styles. The layout
 * (email-templates.ts) turns an entry into the HTML and plain-text parts.
 * To change what an email says, edit its entry here and nothing else:
 *
 *   subject     the Subject line
 *   heading     the title at the top of the email
 *   body        paragraphs, in order. A string is one paragraph (HTML:
 *               <strong>, <em>, <code> are fine). `{ html }` is a block
 *               that is not a paragraph (a list, a big code).
 *   button      the one call to action: label + url
 *   footerNote  small print under the body (plain text)
 *   unsubscribeUrl  shows an Unsubscribe link in the footer
 *   orgName     shows "Sent for <org>" in the footer
 *   text        the plain-text part, read by clients that show no HTML
 *
 * Every value a user or tenant typed (names, org names, error text) goes
 * through esc() before it lands in body HTML. heading, footerNote and the
 * button label are plain text: the layout escapes them.
 *
 * MARKETING: the lifecycle.* and account.* wording is placeholder copy,
 * owned by the marketing agent. Replace it here.
 */

import { esc } from './email-html';

export type EmailBlock = string | { html: string };

export interface EmailCopy {
  subject: string;
  heading: string;
  body: EmailBlock[];
  button?: { label: string; url: string };
  footerNote?: string;
  unsubscribeUrl?: string;
  orgName?: string;
  text: string;
  /** Keep line breaks in the plain-text part (default: one line). */
  keepTextLines?: boolean;
}

export type EmailCopyFn = (p: Record<string, any>) => EmailCopy;

/** Words the shared layout itself shows, around every email. */
export const LAYOUT_COPY = {
  tagline: 'almyty: the full-stack platform for AI agents',
  sentFor: (org: string) => `Sent for ${org}`,
  unsubscribe: 'Unsubscribe',
};

const NOTIFICATION_SETTINGS = 'Turn these emails off under Settings, Your account, Notifications.';

/** "gpt-4o - reason" list items for a model notice. */
function modelLines(items: Array<{ name: string; reason?: string | null }>): string {
  return items.map((m) => `<li><strong>${esc(m.name)}</strong>${m.reason ? ` - ${esc(m.reason)}` : ''}</li>`).join('');
}

function list(itemsHtml: string): { html: string } {
  return { html: `<ul style="margin: 0 0 12px; padding-left: 20px;">${itemsHtml}</ul>` };
}

// ── Account ───────────────────────────────────────────────────────────

const verifyEmail: EmailCopyFn = (p) => ({
  subject: 'Verify your email for almyty',
  heading: 'Verify your email address',
  body: [
    `${p.firstName ? `Hi ${esc(p.firstName)}, ` : ''}please confirm this email address so we know it's really you.`,
  ],
  button: { label: 'Verify email', url: p.verifyUrl },
  footerNote:
    "This link expires in 7 days. You can keep using almyty while unverified, but some features (like referral rewards) require a verified email.",
  text: `Verify your almyty email: ${p.verifyUrl} (expires in 7 days).`,
});

export const EMAIL_COPY: Record<string, EmailCopyFn> = {
  'invite.received': (p) => {
    const inviter = p.inviterName || 'A team member';
    const org = p.organizationName || 'an organization';
    const role = p.role || 'member';
    return {
      subject: `You're invited to ${org} on almyty`,
      heading: `Join ${org} on almyty`,
      body: [
        `<strong>${esc(inviter)}</strong> invited you to join <strong>${esc(org)}</strong> as <strong>${esc(role)}</strong>.`,
      ],
      button: { label: p.isNewUser ? 'Create account and join' : 'Accept invitation', url: p.acceptUrl },
      footerNote: "This invitation expires in 7 days. If you didn't expect this, you can ignore it.",
      orgName: org,
      text: `${inviter} invited you to join ${org} as ${role}. Accept: ${p.acceptUrl} (expires in 7 days).`,
    };
  },

  'account.password_reset': (p) => ({
    subject: 'Reset your almyty password',
    heading: 'Reset your password',
    body: ['We received a request to reset your password. Click below to choose a new one.'],
    button: { label: 'Reset password', url: p.resetUrl },
    footerNote: "This link expires in 1 hour. If you didn't request a reset, you can safely ignore this email.",
    text: `Reset your almyty password: ${p.resetUrl} (expires in 1 hour). If you didn't request this, ignore this email.`,
  }),

  'account.verify_email': verifyEmail,

  // Sent by the lifecycle sweep to accounts still unverified one and
  // three days after signup, with a fresh link (see
  // LifecycleEmailService.runVerifyReminders).
  // MARKETING: placeholder copy. It is the verify email with "Reminder:"
  // in front; replace subject, heading and body with real reminder copy.
  'account.verify_email_reminder': (p) => {
    const base = verifyEmail(p);
    return {
      ...base,
      subject: `Reminder: ${base.subject}`,
      heading: `Reminder: ${base.heading}`,
      unsubscribeUrl: p.unsubscribeUrl,
      text: `Reminder: ${base.text}${p.unsubscribeUrl ? ` Unsubscribe: ${p.unsubscribeUrl}` : ''}`,
    };
  },

  // Sent to the address an account USED to have. The whole point is that
  // the person who owns it hears about the change even if it was not
  // them, so it names the new address only partially and never carries a
  // link that would act on the account.
  'account.email_changed': (p) => ({
    subject: 'Your almyty email address was changed',
    heading: 'Your email address was changed',
    body: [
      `The email address on your almyty account was changed${p.newEmailHint ? ` to <strong>${esc(p.newEmailHint)}</strong>` : ''}. Sign-in and account emails now go to the new address.`,
      'If you made this change, there is nothing else to do.',
    ],
    footerNote:
      "If you did not make this change, reply to this email or contact support right away: someone may have access to your account.",
    text: `The email address on your almyty account was changed${p.newEmailHint ? ` to ${p.newEmailHint}` : ''}. If you did not make this change, contact support right away.`,
  }),

  // A hosted-chat visitor's one-time sign-in code. The app name is the
  // tenant's, so it is escaped and kept out of anything that looks like a
  // link or a button: the code is the only thing to act on.
  'visitor.sign_in_code': (p) => {
    const app = String(p.appName || 'the chat').slice(0, 60);
    const minutes = Number(p.minutes) || 10;
    return {
      subject: `${p.code} is your sign-in code for ${app}`,
      heading: `Your sign-in code for ${app}`,
      body: [
        'Enter this code to continue:',
        {
          html: `<p class="am-text" style="font-size: 28px; line-height: 36px; font-weight: 700; letter-spacing: 6px; margin: 8px 0 16px; font-family: 'JetBrains Mono', SFMono-Regular, Consolas, monospace;">${esc(p.code)}</p>`,
        },
      ],
      footerNote: `The code expires in ${minutes} minutes and works once. If you did not ask for it, you can ignore this email.`,
      text: `Your sign-in code for ${app} is ${p.code}. It expires in ${minutes} minutes and works once. If you did not ask for it, ignore this email.`,
    };
  },

  'account.welcome': (p) => ({
    subject: 'Welcome to almyty',
    heading: `Welcome to almyty${p.firstName ? `, ${p.firstName}` : ''}`,
    body: [
      `Your organization <strong>${esc(p.organizationName || 'your workspace')}</strong> is ready. Connect an API, generate tools, and build your first agent in minutes.`,
      'If you get stuck, the in-app docs cover every step from schema import to agent deployment.',
    ],
    button: { label: 'Open your dashboard', url: p.dashboardUrl },
    orgName: p.organizationName,
    text: `Welcome to almyty. Your organization ${p.organizationName || ''} is ready: ${p.dashboardUrl}`,
  }),

  // ── Approvals, runs, always-on agents ─────────────────────────────────

  'approval.pending': (p) => ({
    subject: `Approval needed${p.agentName ? `: ${p.agentName}` : ''} on almyty`,
    heading: 'An agent run is waiting for your approval',
    body: [
      `${p.agentName ? `Agent <strong>${esc(p.agentName)}</strong>` : 'An agent'} paused a run and needs a decision before it can continue.`,
      ...(p.reason ? [`Reason: <em>${esc(p.reason)}</em>`] : []),
    ],
    button: { label: 'Review request', url: p.approvalUrl },
    footerNote: 'The run stays paused until someone approves or rejects, or the request expires.',
    orgName: p.organizationName,
    text: `Approval needed${p.agentName ? ` for agent ${p.agentName}` : ''}. Reason: ${p.reason || 'n/a'}. Review: ${p.approvalUrl}`,
  }),

  'approval.decided': (p) => {
    const outcome = p.status === 'approved' ? 'approved' : p.status === 'expired' ? 'expired' : 'rejected';
    return {
      subject: `Your approval request was ${outcome}`,
      heading: `Approval ${outcome}`,
      body: [
        `The approval on your run${p.agentName ? ` of <strong>${esc(p.agentName)}</strong>` : ''} was <strong>${esc(outcome)}</strong>${outcome === 'approved' ? ', the run is resuming' : ', the run was terminated'}.`,
        ...(p.decisionReason ? [`Note from the approver: <em>${esc(p.decisionReason)}</em>`] : []),
      ],
      button: p.runUrl ? { label: 'View run', url: p.runUrl } : undefined,
      orgName: p.organizationName,
      text: `Your approval request was ${outcome}${p.decisionReason ? ` (${p.decisionReason})` : ''}.${p.runUrl ? ` View: ${p.runUrl}` : ''}`,
    };
  },

  'run.failed': (p) => ({
    subject: `Run failed: ${p.agentName || 'agent'}`,
    heading:
      p.triggerType === 'always_on'
        ? 'An always-on run stopped'
        : `A ${p.triggerType === 'webhook' ? 'webhook-triggered' : 'scheduled'} run failed`,
    body: [
      `Agent <strong>${esc(p.agentName || 'unknown')}</strong> failed to complete a run.`,
      ...(p.error ? [`Error: <em>${esc(String(p.error).slice(0, 500))}</em>`] : []),
    ],
    button: p.agentUrl ? { label: 'Inspect agent', url: p.agentUrl } : undefined,
    footerNote: 'You are receiving this because run-failure emails are enabled in your notification preferences.',
    orgName: p.organizationName,
    text: `Run failed for agent ${p.agentName || 'unknown'}: ${p.error || 'unknown error'}.${p.agentUrl ? ` Inspect: ${p.agentUrl}` : ''}`,
  }),

  // An always-on agent's report: after a wake, or (digest) its daily summary, one line a paragraph.
  'agent.report': (p) => ({
    subject: p.digest ? `${p.agentName || 'Your agent'}: daily summary` : `${p.agentName || 'Your agent'} reported`,
    heading: p.digest
      ? `${p.agentName || 'Your always-on agent'}: the last 24 hours`
      : `${p.agentName || 'Your always-on agent'} finished a wake`,
    body: p.digest
      ? String(p.message || '')
          .slice(0, 3000)
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => esc(line))
      : [esc(String(p.message || 'It finished a wake.').slice(0, 1000))],
    button: p.agentUrl ? { label: p.digest ? 'Open its page' : 'See what it did', url: p.agentUrl } : undefined,
    footerNote: 'You are receiving this because agent report emails are enabled in your notification preferences.',
    orgName: p.organizationName,
    // The summary keeps its lines; a wake's report is one line.
    text: p.digest
      ? String(p.message || '').replace(/\r/g, '').slice(0, 3000).trim()
      : `${p.agentName || 'Your agent'} reported: ${p.message || 'it finished a wake'}.${p.agentUrl ? ` See: ${p.agentUrl}` : ''}`,
    keepTextLines: !!p.digest,
  }),

  // An always-on agent paused itself. A pause for plan room (resumesItself) ends on its own.
  'agent.paused': (p) => ({
    subject: `${p.agentName || 'Your agent'} was paused`,
    heading: p.resumesItself
      ? `${p.agentName || 'Your always-on agent'} was paused`
      : `${p.agentName || 'Your always-on agent'} stopped itself`,
    body: [
      esc(String(p.message || 'Always on was paused.').slice(0, 1000)),
      p.resumesItself
        ? 'It turns back on by itself when your plan has room again.'
        : 'Nothing runs until you look at it and turn Always on back on.',
    ],
    button: p.agentUrl ? { label: 'Open the agent', url: p.agentUrl } : undefined,
    orgName: p.organizationName,
    text: `${p.agentName || 'Your agent'} was paused: ${p.message || ''} ${p.resumesItself ? 'It turns back on by itself when your plan has room again.' : 'Nothing runs until you turn Always on back on.'}${p.agentUrl ? ` Open: ${p.agentUrl}` : ''}`,
  }),

  // ── Spend, referrals ──────────────────────────────────────────────────

  'budget.alert': (p) => {
    const hard = p.level === 'hard';
    return {
      subject: hard
        ? `almyty spend budget reached (${p.spent} of ${p.limit})`
        : `almyty spend at ${p.pct}% of budget (${p.spent} of ${p.limit})`,
      heading: hard ? 'Spend budget reached' : `Spend at ${p.pct}% of budget`,
      body: [
        `${hard ? 'The spend budget for' : `Spend has reached ${esc(p.pct)}% of the budget for`} <strong>${esc(p.scope || 'your organization')}</strong> this ${esc(p.periodType || 'period')}.`,
        `<strong>${esc(p.spent)}</strong> of <strong>${esc(p.limit)}</strong> used.${hard && p.behavior === 'reject' ? ' New runs are blocked until the budget resets.' : ''}`,
      ],
      button: p.budgetUrl ? { label: 'Review spend', url: p.budgetUrl } : undefined,
      orgName: p.organizationName,
      text: `${hard ? 'Spend budget reached' : `Spend at ${p.pct}% of budget`}: ${p.spent} of ${p.limit} used this ${p.periodType || 'period'} for ${p.scope || 'your organization'}.${hard && p.behavior === 'reject' ? ' New runs are blocked until the budget resets.' : ''}`,
    };
  },

  'referral.qualified': (p) => ({
    subject: 'Your referral qualified, reward on the way',
    heading: 'Your referral qualified',
    body: [
      'Someone you referred activated their almyty workspace.',
      ...(p.days
        ? [
            `<strong>${esc(p.days)} day${Number(p.days) === 1 ? '' : 's'}</strong> of pro ${p.banked ? 'have been banked to your account (applied when you upgrade to pro)' : 'have been added to your plan'}.`,
          ]
        : []),
    ],
    button: p.referralsUrl ? { label: 'View your referrals', url: p.referralsUrl } : undefined,
    orgName: p.organizationName,
    text: `Your referral qualified.${p.days ? ` ${p.days} pro day(s) ${p.banked ? 'banked' : 'applied'}.` : ''}${p.referralsUrl ? ` Details: ${p.referralsUrl}` : ''}`,
  }),

  'referral.rewarded': (p) => ({
    subject: 'Referral reward unlocked',
    heading: 'Your referral upgraded to a paid plan',
    body: [
      'An organization you referred converted to a paid plan. Thank you for spreading the word.',
      ...(p.days
        ? [
            `<strong>${esc(p.days)} day${Number(p.days) === 1 ? '' : 's'}</strong> of pro ${p.banked ? 'have been banked to your account' : 'have been added to your plan'}.`,
          ]
        : []),
    ],
    button: p.referralsUrl ? { label: 'View your referrals', url: p.referralsUrl } : undefined,
    orgName: p.organizationName,
    text: `Referral reward unlocked.${p.days ? ` ${p.days} pro day(s) ${p.banked ? 'banked' : 'applied'}.` : ''}${p.referralsUrl ? ` Details: ${p.referralsUrl}` : ''}`,
  }),

  // ── Security, retention ───────────────────────────────────────────────

  'security.sso_install': (p) => ({
    subject: `Security: ${p.kind === 'channel' ? 'new channel installation' : 'SSO configuration change'} in ${p.organizationName || 'your organization'}`,
    heading: p.kind === 'channel' ? 'New channel installation' : 'SSO configuration created',
    body: [
      p.kind === 'channel'
        ? `A chat channel integration was installed into an external workspace${p.detail ? `: <strong>${esc(p.detail)}</strong>` : ''}.`
        : `Single sign-on was configured for your organization${p.detail ? ` (<strong>${esc(p.detail)}</strong>)` : ''}.`,
      'If you or another admin made this change, no action is needed.',
    ],
    button: p.settingsUrl ? { label: 'Review settings', url: p.settingsUrl } : undefined,
    footerNote: 'You receive security notifications because you are an organization admin.',
    orgName: p.organizationName,
    text: `${p.kind === 'channel' ? 'New channel installation' : 'SSO configuration created'}${p.detail ? `: ${p.detail}` : ''}. If this was expected, no action is needed.${p.settingsUrl ? ` Review: ${p.settingsUrl}` : ''}`,
  }),

  'security.scim_deprovision': (p) => ({
    subject: `Security: member deprovisioned via SCIM in ${p.organizationName || 'your organization'}`,
    heading: 'Member deprovisioned via SCIM',
    body: [
      `Your identity provider deactivated <strong>${esc(p.memberEmail || 'a member')}</strong> in your organization via SCIM.`,
      'Their almyty access for this organization has been revoked.',
    ],
    button: p.membersUrl ? { label: 'Review members', url: p.membersUrl } : undefined,
    footerNote: 'You receive security notifications because you are an organization admin.',
    orgName: p.organizationName,
    text: `SCIM deprovisioned ${p.memberEmail || 'a member'} from your organization. Access revoked.${p.membersUrl ? ` Review: ${p.membersUrl}` : ''}`,
  }),

  'retention.sweep': (p) => ({
    subject: `Data retention sweep completed for ${p.organizationName || 'your organization'}`,
    heading: 'Retention sweep completed',
    body: [
      `Your data retention policy deleted <strong>${esc(p.totalDeleted ?? 0)}</strong> expired record${Number(p.totalDeleted) === 1 ? '' : 's'}.`,
      ...(p.summary ? [`Breakdown: ${esc(p.summary)}`] : []),
    ],
    button: p.settingsUrl ? { label: 'Review retention policy', url: p.settingsUrl } : undefined,
    footerNote: 'At most one sweep summary per day is sent per organization.',
    orgName: p.organizationName,
    text: `Retention sweep deleted ${p.totalDeleted ?? 0} expired records.${p.summary ? ` Breakdown: ${p.summary}.` : ''}`,
  }),

  // ── Credentials (key layer) ───────────────────────────────────────────

  'connections.expiring': (p) => ({
    subject: `A credential expires in ${p.daysLeft ?? 'a few'} day${Number(p.daysLeft) === 1 ? '' : 's'}`,
    heading: 'Credential expiring',
    body: [
      `The <strong>${esc(p.connectorName || p.connectorKey || 'service')}</strong> credential${p.connectionName ? ` <strong>${esc(p.connectionName)}</strong>` : ''} expires on <strong>${esc(p.expiresAt || 'soon')}</strong>.`,
      'Replace its key before then so agents that depend on it keep working.',
    ],
    button: p.connectionsUrl ? { label: 'Open credentials', url: p.connectionsUrl } : undefined,
    footerNote: 'You receive this because you own the credential or manage credentials for the organization.',
    orgName: p.organizationName,
    text: `The ${p.connectorName || p.connectorKey || 'service'} credential${p.connectionName ? ` ${p.connectionName}` : ''} expires on ${p.expiresAt || 'soon'}. Replace its key on the Credentials page.${p.connectionsUrl ? ` ${p.connectionsUrl}` : ''}`,
  }),

  'connections.expired': (p) => ({
    subject: `A credential has expired: ${p.connectorName || p.connectorKey || 'credential'}`,
    heading: 'Credential expired',
    body: [
      `The <strong>${esc(p.connectorName || p.connectorKey || 'service')}</strong> credential${p.connectionName ? ` <strong>${esc(p.connectionName)}</strong>` : ''} has expired.`,
      p.grantsPaused
        ? 'Who may use it was paused; agents using it will fail until its key is replaced.'
        : 'Agents using it will fail until its key is replaced.',
    ],
    button: p.connectionsUrl ? { label: 'Rotate now', url: p.connectionsUrl } : undefined,
    footerNote: 'You receive this because you own the credential or manage credentials for the organization.',
    orgName: p.organizationName,
    text: `The ${p.connectorName || p.connectorKey || 'service'} credential${p.connectionName ? ` ${p.connectionName}` : ''} has expired. Replace its key on the Credentials page.${p.connectionsUrl ? ` ${p.connectionsUrl}` : ''}`,
  }),

  // A provider refused a connection's key, and the connection was turned off.
  'connections.inactive': (p) => ({
    subject: `${p.connectionName || 'A connection'} is inactive: its key was refused`,
    heading: 'Connection inactive',
    body: [
      `The provider refused the key of <strong>${esc(p.connectionName || 'a connection')}</strong>, so it was turned off. Its models are not offered until the key works.`,
      ...(p.reason ? [`The provider said: ${esc(p.reason)}`] : []),
      'Replace the key, then Check again: a passing check turns it back on.',
    ],
    button: p.url ? { label: 'Open the connection', url: p.url } : undefined,
    footerNote: `You get this because you own the connection or run the organization. ${NOTIFICATION_SETTINGS}`,
    orgName: p.organizationName,
    text: `The provider refused the key of ${p.connectionName || 'a connection'}, so it was turned off.${p.reason ? ` The provider said: ${p.reason}` : ''} Replace the key, then Check again to turn it back on.${p.url ? ` ${p.url}` : ''}`,
  }),

  'connections.rotation_due': (p) => ({
    subject: `Rotation due: ${p.connectorName || p.connectorKey || 'a credential'}`,
    heading: 'Rotation due',
    body: [
      `The <strong>${esc(p.connectorName || p.connectorKey || 'service')}</strong> credential${p.connectionName ? ` <strong>${esc(p.connectionName)}</strong>` : ''} is <strong>${esc(p.ageDays ?? '')}</strong> days old, older than your rotation rule allows.`,
      p.automatic
        ? 'Automatic rotation is not available for this provider, so it needs a hand.'
        : 'Replace its key on the Credentials page.',
    ],
    button: p.connectionsUrl ? { label: 'Rotate now', url: p.connectionsUrl } : undefined,
    footerNote: 'Rotation rules are set by your organization admins under Credentials governance.',
    orgName: p.organizationName,
    text: `The ${p.connectorName || p.connectorKey || 'service'} credential${p.connectionName ? ` ${p.connectionName}` : ''} is ${p.ageDays ?? ''} days old and due for rotation.${p.connectionsUrl ? ` ${p.connectionsUrl}` : ''}`,
  }),

  // ── Hosted environments ───────────────────────────────────────────────

  // A suspended hosted workspace nobody used is about to be deleted.
  'environments.workspace_expiring': (p) => ({
    subject: 'A hosted workspace will be deleted soon',
    heading: 'Hosted workspace expiring',
    body: [
      `A hosted workspace of yours has not been used for <strong>${esc(p.days ?? '')}</strong> days. It will be deleted, with its files, on <strong>${esc(p.goneOn ?? '')}</strong>.`,
      'Run an agent in it, or open it, before then to keep it.',
    ],
    button: p.url ? { label: 'Open the environment', url: p.url } : undefined,
    footerNote: `You get this because the workspace is yours. ${NOTIFICATION_SETTINGS}`,
    orgName: p.organizationName,
    text: `A hosted workspace of yours has not been used for ${p.days ?? ''} days. It will be deleted, with its files, on ${p.goneOn ?? ''}. Use it before then to keep it.${p.url ? ` ${p.url}` : ''}`,
  }),

  // A member left; their hosted environments are now this admin's.
  'environments.handed_over': (p) => {
    const kept = Number(p.readOnlyKept);
    return {
      subject: Number(p.count) === 1 ? 'A hosted environment is now yours' : 'Hosted environments are now yours',
      heading: 'Hosted environments handed to you',
      body: [
        `A member left the organization, so these hosted environments are now yours to look after: <strong>${esc(p.environments ?? '')}</strong>.`,
        'Nothing was deleted. The workspaces and their files are still there, and who could use each environment has not changed.',
        ...(kept > 0
          ? [
              `${esc(p.readOnlyKept)} of their workspaces ${kept === 1 ? 'is' : 'are'} kept for you read-only, beside your own, to copy from or delete. Unused, ${kept === 1 ? 'it is' : 'they are'} deleted after the usual time.`,
            ]
          : []),
      ],
      button: p.url ? { label: 'Open hosted environments', url: p.url } : undefined,
      footerNote: `You get this because you are an owner or admin of the organization. ${NOTIFICATION_SETTINGS}`,
      orgName: p.organizationName,
      text: `A member left the organization, so these hosted environments are now yours to look after: ${p.environments ?? ''}. Nothing was deleted: the workspaces and their files are still there.${p.url ? ` ${p.url}` : ''}`,
    };
  },

  // A team was deleted; environments shared with it are private again.
  'environments.unshared': (p) => ({
    subject: Number(p.count) === 1 ? 'Your environment is private again' : 'Your environments are private again',
    heading: 'Environment no longer shared',
    body: [
      `${p.teamName ? `The team <strong>${esc(p.teamName)}</strong>` : 'A team'} was deleted, so <strong>${esc(p.environments ?? '')}</strong> is now private: only you can see and use it.`,
      'If others still need it, share it again from the environment page.',
    ],
    button: p.url ? { label: 'Open hosted environments', url: p.url } : undefined,
    footerNote: `You get this because the environment is yours. ${NOTIFICATION_SETTINGS}`,
    orgName: p.organizationName,
    text: `${p.teamName ? `The team ${p.teamName}` : 'A team'} was deleted, so ${p.environments ?? ''} is now private: only you can see and use it. Share it again from the environment page if others still need it.${p.url ? ` ${p.url}` : ''}`,
  }),

  // ── Hosted chat custom domains ────────────────────────────────────────

  'domains.unverified': (p) => ({
    subject: `${p.hostname || 'Your custom domain'} is no longer served`,
    heading: 'Custom domain stopped',
    body: [
      `<strong>${esc(p.hostname || 'A custom domain')}</strong>${p.gatewayName ? ` on <strong>${esc(p.gatewayName)}</strong>` : ''} is no longer served.`,
      esc(p.reason || 'Its DNS verification record could not be found.'),
    ],
    footerNote: 'You receive this because you administer the organization that owns this chat app.',
    orgName: p.organizationName,
    text: `${p.hostname || 'A custom domain'}${p.gatewayName ? ` on ${p.gatewayName}` : ''} is no longer served. ${p.reason || 'Its DNS verification record could not be found.'}`,
  }),

  // ── Models ────────────────────────────────────────────────────────────

  // New models on one connection, when sent on their own rather than in the digest.
  'models.new': (p) => {
    const connection = String(p.connectionName || 'a provider connection');
    const models: Array<{ name: string }> = Array.isArray(p.models) ? p.models : [];
    const subject =
      models.length === 1 ? `New model on ${connection}: ${models[0].name}` : `${models.length} new models on ${connection}`;
    return {
      subject,
      heading: subject,
      body: [list(modelLines(models)), 'They show up in every model chooser.'],
      button: p.url ? { label: 'See the models', url: p.url } : undefined,
      footerNote: NOTIFICATION_SETTINGS,
      text: `${subject}: ${models.map((m) => m.name).join(', ')}. ${p.url ?? ''}`,
    };
  },

  // A model an agent uses stopped being usable on its connection: sent at once.
  'models.unavailable': (p) => {
    const connection = String(p.connectionName || 'a provider connection');
    const models: Array<{ name: string; reason?: string | null }> = Array.isArray(p.models) ? p.models : [];
    const yours: Array<{ name: string; url?: string }> = Array.isArray(p.yourAgents) ? p.yourAgents : [];
    const others = Number(p.otherAgents) || 0;
    const it = models.length === 1 ? 'it' : 'them';
    const subject =
      models.length === 1
        ? `${models[0].name} is no longer available from ${connection}`
        : `${models.length} models are no longer available from ${connection}`;
    return {
      subject,
      heading: subject,
      body: [
        list(modelLines(models)),
        ...(yours.length
          ? [
              `Your agents that use ${it}: ${yours.map((a) => `<strong>${esc(a.name)}</strong>`).join(', ')}. Pick another model for each, or they fail on their next run.`,
            ]
          : []),
        ...(others ? [`${others === 1 ? '1 other agent uses' : `${others} other agents use`} ${it}.`] : []),
      ],
      button: p.url ? { label: yours.length === 1 ? 'Pick another model' : 'See the models', url: p.url } : undefined,
      footerNote: `You get this because you own the connection or an agent that uses the model, or you run the organization. ${NOTIFICATION_SETTINGS}`,
      text: `${subject}. ${models.map((m) => `${m.name}${m.reason ? `: ${m.reason}` : ''}`).join('; ')}. ${yours.length ? `Your agents that use it: ${yours.map((a) => a.name).join(', ')}.` : ''} ${p.url ?? ''}`,
    };
  },

  // Once a day: new models, and models no agent used that went away.
  'models.digest': (p) => {
    const fresh: Array<{ connection: string; models: string; count: number; notOffered?: string; notOfferedCount?: number }> =
      Array.isArray(p.fresh) ? p.fresh : [];
    const gone: Array<{ connection: string; models: string; count: number; reason?: string }> = Array.isArray(p.gone)
      ? p.gone
      : [];
    const freshLine = (f: (typeof fresh)[number]) =>
      [
        f.count ? esc(f.models) : '',
        f.notOfferedCount
          ? `not allowed on ${esc(f.connection)} until you tick ${f.notOfferedCount === 1 ? 'it' : 'them'}: ${esc(f.notOffered ?? '')}`
          : '',
      ]
        .filter(Boolean)
        .join('; ');
    return {
      subject: 'Changes to your models',
      heading: 'Changes to your models',
      body: [
        ...(fresh.length
          ? ['<strong>New models</strong>', list(fresh.map((f) => `<li>${esc(f.connection)}: ${freshLine(f)}</li>`).join(''))]
          : []),
        ...(gone.length
          ? [
              '<strong>No longer available</strong>',
              list(gone.map((g) => `<li>${esc(g.connection)}: ${esc(g.models)}${g.reason ? ` - ${esc(g.reason)}` : ''}</li>`).join('')),
              'No agent was using the models that went away.',
            ]
          : []),
      ],
      button: p.url ? { label: 'Open Models', url: p.url } : undefined,
      footerNote:
        'One email a day at most, at 08:00 your time (set your time zone under Settings, Your account, Profile). Turn it off under Settings, Your account, Notifications.',
      text: `Changes to your models. ${fresh.map((f) => `New on ${f.connection}: ${[f.count ? f.models : '', f.notOfferedCount ? `not allowed until ticked: ${f.notOffered}` : ''].filter(Boolean).join('; ')}.`).join(' ')} ${gone.map((g) => `No longer available on ${g.connection}: ${g.models}.`).join(' ')} ${p.url ?? ''}`,
    };
  },

  // ── Lifecycle activation emails (new-signup cadence) ──────────────────
  // Sent by the lifecycle module: welcome on verify, a state-aware T+2
  // nudge, a T+5 showcase, a T+10 last touch, and a post-activation
  // congrats. Every one carries an unsubscribe link (params.unsubscribeUrl)
  // in the footer. `appUrl` defaults to https://app.almyty.com in the
  // service. Cadence day thresholds are exported constants in
  // lifecycle-email.service.ts.
  // MARKETING: refine copy + cadence

  // Welcome: fires on email verification. Payoff-first, CLI-forward CTA.
  'lifecycle.welcome': (p) => ({
    subject: 'Your first agent is minutes away on almyty',
    heading: `Welcome to almyty${p.firstName ? `, ${p.firstName}` : ''}`,
    body: [
      'almyty turns any API into tools your agents can call, served over MCP, A2A, UTCP, and Agent Skills. No glue code.',
      'The fastest first win: connect a model, point almyty at an API, and call it from Claude Code, usually a few minutes. Install the CLI to start: <code>npm install -g @almyty/cli</code> then <code>almyty login</code>.',
    ],
    button: { label: 'Open your dashboard', url: p.appUrl },
    footerNote: 'You are getting almyty setup tips because you just signed up. Not useful right now?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Welcome to almyty${p.firstName ? `, ${p.firstName}` : ''}. almyty turns any API into tools your agents call over MCP, A2A, UTCP, and Agent Skills. Get started: ${p.appUrl} (CLI: npm install -g @almyty/cli, then almyty login). Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // State-aware nudge (T+2): no provider connected yet.
  'lifecycle.nudge-provider': (p) => ({
    subject: 'Connect a model and almyty comes alive',
    heading: `One step to a working workspace${p.firstName ? `, ${p.firstName}` : ''}`,
    body: [
      'Everything in almyty runs on a model provider. Add one and your agents can actually think: OpenAI, Anthropic, Mistral, or a local Ollama, whichever you already use.',
      'Ollama needs no key at all, so you can be running fully local in under a minute.',
    ],
    button: { label: 'Add a model provider', url: p.appUrl },
    footerNote: 'You are getting almyty setup tips because you signed up recently. Done, or not interested?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Connect a model provider and almyty comes alive: OpenAI, Anthropic, Mistral, or a keyless local Ollama. Add one: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // State-aware nudge (T+2): provider present but no API yet.
  'lifecycle.nudge-api': (p) => ({
    subject: 'Turn any API into agent tools on almyty',
    heading: 'Import an API, get tools for free',
    body: [
      'Paste an OpenAPI, GraphQL, SOAP, or Protobuf schema and almyty turns every operation into a typed tool. No code required.',
      'No schema handy? Load the sample workspace and watch the tools appear.',
    ],
    button: { label: 'Import an API', url: p.appUrl },
    footerNote: 'You are getting almyty setup tips because you signed up recently. Not for you?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Paste an OpenAPI, GraphQL, SOAP, or Protobuf schema and almyty turns every operation into a typed tool, no code. Import one: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // State-aware nudge: api present but no gateway yet.
  'lifecycle.nudge-gateway': (p) => ({
    subject: 'Publish a gateway and your tools go live',
    heading: 'One gateway away from callable tools',
    body: [
      'Your tools are generated. A gateway is what serves them: to your agents, over MCP, A2A, UTCP, or an OpenAI-compatible endpoint. Publish one and anything that speaks the protocol can call your tools.',
      'Pick the tools, name the gateway, and almyty gives you the connection string.',
    ],
    button: { label: 'Publish a gateway', url: p.appUrl },
    footerNote: 'You are getting almyty setup tips because you signed up recently. Not for you?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Your tools are generated. Publish a gateway to serve them over MCP, A2A, UTCP, or an OpenAI-compatible endpoint: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // State-aware nudge: gateway published but no external/first call yet.
  'lifecycle.nudge-first-call': (p) => ({
    subject: 'Give Claude your API in one command',
    heading: 'Make the first call: point an agent at your gateway',
    body: [
      'Your gateway is live but nothing has called it yet. The payoff moment is one command away: run <code>claude mcp add</code> with your gateway URL and Claude can use every tool you generated.',
      "The exact command, with your gateway URL and key, is on the gateway's Integrations tab.",
    ],
    button: { label: 'Make your first call', url: p.appUrl },
    footerNote: 'You are getting almyty setup tips because you signed up recently. Not for you?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Your gateway is live but nothing has called it. Run claude mcp add with your gateway URL (grab it from the gateway's Integrations tab). Details: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // Showcase (T+5, still not activated): one concrete ~5-min win + docs.
  'lifecycle.example-showcase': (p) => ({
    subject: 'Give Claude your API in about five minutes',
    heading: 'A concrete five-minute win',
    body: [
      'Here is the shortest path from zero to a working agent: take any API you already use, import its schema, publish a gateway, and run <code>claude mcp add</code> against it. Five minutes, no glue code, and Claude can call your API.',
      'The in-app docs walk the whole path step by step, from schema import to the first call.',
    ],
    button: { label: 'Try the five-minute path', url: p.appUrl },
    footerNote: 'You are getting almyty setup tips because you signed up recently. Not for you?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Give Claude your API in about five minutes: import a schema, publish a gateway, run claude mcp add. Start: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // Last touch (T+10, still not activated): show range, then stop.
  'lifecycle.last-touch': (p) => ({
    subject: 'What people build on almyty (last note)',
    heading: 'A few things people build on almyty',
    body: [
      'Teams use almyty to turn internal APIs into MCP tools their coding agents can call, to wire multi-model agent pipelines with the visual builder, and to run those agents on their own machines with the runner.',
      'This is the last setup email we will send. If almyty is not the right fit right now, no worries: everything is here when you come back.',
    ],
    button: { label: 'See what you can build', url: p.appUrl },
    footerNote: 'This is the final almyty setup email. Prefer none at all?',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `What people build on almyty: internal APIs as MCP tools, multi-model agent pipelines, agents running on their own machines via the runner. This is the last setup email we will send: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),

  // Post-activation congrats (fires ON first successful call, once). The
  // one lifecycle email that sends AFTER activation: the good moment.
  'lifecycle.activated-congrats': (p) => ({
    subject: 'Your first agent call landed on almyty',
    heading: `Nicely done${p.firstName ? `, ${p.firstName}` : ''}: you are live`,
    body: [
      'That was your first successful call through almyty. From here it only gets more useful: add verify panels to catch bad runs, give agents memory so they remember across calls, and use runners to execute on your own machines.',
      'The in-app docs cover each of these next steps whenever you are ready.',
    ],
    button: { label: 'Explore what is next', url: p.appUrl },
    footerNote: 'You are getting this because you just activated your almyty workspace.',
    unsubscribeUrl: p.unsubscribeUrl,
    text: `Your first almyty call landed. Next: verify panels, agent memory, and runners for on-machine execution. Explore: ${p.appUrl}. Unsubscribe: ${p.unsubscribeUrl}`,
  }),
};

/** Copy for an unknown template id: whatever title/body the caller passed. */
export const GENERIC_COPY: EmailCopyFn = (p) => {
  const title = String(p.title || 'Notification from almyty');
  const body = p.body || '';
  return {
    subject: title,
    heading: title,
    body: [esc(body)],
    button: p.url ? { label: p.buttonLabel || 'Open almyty', url: p.url } : undefined,
    orgName: p.organizationName,
    text: `${title}. ${body}${p.url ? ` ${p.url}` : ''}`,
  };
};
