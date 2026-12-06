import { Controller, Get, Header, Query } from '@nestjs/common';

import { Public } from '../../common/decorators/public.decorator';
import { DEFAULT_EMAIL_LOGO_URL, EMAIL_TOKENS, escapeHtml } from '../mail/email-templates';

const T = EMAIL_TOKENS.light;
const D = EMAIL_TOKENS.dark;
import { LifecycleEmailService } from './lifecycle-email.service';

/**
 * Public unsubscribe endpoint for activation lifecycle emails. Reachable
 * without a session (the recipient may not be logged in) — the signed
 * token in the query string is the only credential. A valid token opts
 * the user out; anything else renders the same neutral confirmation so we
 * never leak whether a token maps to a real account.
 */
@Controller('lifecycle')
export class LifecycleController {
  constructor(private readonly lifecycleEmails: LifecycleEmailService) {}

  @Public()
  @Get('unsubscribe')
  @Header('Content-Type', 'text/html; charset=utf-8')
  async unsubscribe(@Query('token') token?: string): Promise<string> {
    const userId = this.lifecycleEmails.verifyUnsubToken(token ?? '');
    if (userId) {
      await this.lifecycleEmails.setOptOut(userId, true);
    }
    // Same page whether or not the token resolved: no account-existence
    // oracle, and a stale/expired link still feels like it worked.
    return this.renderConfirmation();
  }

  private renderConfirmation(): string {
    const heading = escapeHtml("You're unsubscribed");
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Unsubscribed from almyty</title>
<meta name="color-scheme" content="light dark" />
<style>
  @media (prefers-color-scheme: dark) {
    body { background:${D.page} !important; }
    .am-text { color:${D.text} !important; }
    .am-muted { color:${D.secondary} !important; }
  }
</style>
</head>
<body style="margin:0;background:${T.page};font-family:Manrope,Arial,Helvetica,sans-serif;">
  <div style="max-width:520px;margin:0 auto;padding:64px 20px;">
    <div style="margin:0 0 32px;"><img src="${escapeHtml(DEFAULT_EMAIL_LOGO_URL)}" width="28" height="28" alt="" style="vertical-align:middle;border-radius:6px;margin-right:10px;" /><span class="am-text" style="vertical-align:middle;font-size:22px;font-weight:600;letter-spacing:-1px;color:${T.text};">almyty</span></div>
    <h1 class="am-text" style="font-size:24px;line-height:32px;font-weight:700;letter-spacing:-0.5px;color:${T.text};margin:0 0 12px;">${heading}</h1>
    <p class="am-text" style="font-size:16px;line-height:24px;color:${T.text};margin:0;">You're unsubscribed from almyty activation emails. You'll still get essential account emails like password resets and security notices.</p>
    <p class="am-muted" style="font-size:12px;line-height:18px;color:${T.secondary};margin:32px 0 0;padding-top:20px;border-top:1px solid ${T.rule};">almyty, the open platform for AI agents</p>
  </div>
</body>
</html>`;
  }
}
