/**
 * Branded email layout (design system v1, white revision).
 *
 * One shared layout for every email almyty sends, plus the plain-text
 * alternative part. What each email SAYS lives in email-copy.ts; this
 * file only decides how it looks. Colours are the design-system tokens
 * (docs/brand/colors.md), copied here because email has no CSS
 * variables.
 *
 * Email-client rules this layout keeps to:
 *   - table layout and inline styles, so Gmail and Outlook (which drop or
 *     ignore <style>) still render it; the <style> block only adds dark
 *     mode and the narrow-screen padding for clients that read it,
 *   - no web fonts, scripts or stylesheets: Manrope is named first and
 *     clients without it fall back to Arial / Helvetica,
 *   - one image, the lightning mark, with an empty alt: the wordmark next
 *     to it is text, so a client that blocks images (or SVG) still shows
 *     "almyty",
 *   - the primary button is solid brand blue, never a gradient.
 */

import { EMAIL_COPY, GENERIC_COPY, LAYOUT_COPY, type EmailBlock, type EmailCopy } from './email-copy';
import { esc, escapeUrl, flattenText, sanitizeSubject } from './email-html';

export { escapeHtml, sanitizeSubject } from './email-html';
export { EMAIL_COPY } from './email-copy';

/** Design-system v1 tokens used by the email layout. */
export const EMAIL_TOKENS = {
  light: {
    page: '#FFFFFF',
    text: '#141E30',
    secondary: '#5C6980',
    rule: '#E6EBF2',
    primary: '#1469EC',
    onPrimary: '#FFFFFF',
    inset: '#EFF3F8',
  },
  dark: {
    page: '#101827',
    text: '#EDF3FC',
    secondary: '#ACBAD0',
    rule: '#354760',
    primary: '#7AB5FF',
    onPrimary: '#0D2440',
    inset: '#1D2B42',
  },
} as const;

const T = EMAIL_TOKENS.light;
const D = EMAIL_TOKENS.dark;

/**
 * The original lightning mark (frontend/public/favicon.svg), served by
 * almyty.com. Override with EMAIL_LOGO_URL (for example a PNG, which Gmail
 * and Outlook show where they skip SVG).
 */
export const DEFAULT_EMAIL_LOGO_URL = 'https://almyty.com/favicon.svg';

function logoUrl(): string {
  return (process.env.EMAIL_LOGO_URL || '').trim() || DEFAULT_EMAIL_LOGO_URL;
}

const FONT = "Manrope, Arial, Helvetica, sans-serif";
const MONO = "'JetBrains Mono', SFMono-Regular, Consolas, Menlo, monospace";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface BaseLayoutInput {
  /** Main heading under the wordmark. Plain text: it is escaped here. */
  heading: string;
  /** Pre-escaped HTML (use esc() on any user-supplied value). */
  bodyHtml: string;
  /** Optional call-to-action button. */
  button?: { label: string; url: string };
  /** Small print under the body (plain text, will be escaped). */
  footerNote?: string;
  /** Organization the email relates to: shown in the footer (plain text, escaped). */
  orgName?: string;
  /** Shows an Unsubscribe link in the footer. */
  unsubscribeUrl?: string;
  /** The <title> of the document; defaults to the heading. */
  title?: string;
}

const DARK_MODE_CSS = `
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  body { margin: 0 !important; padding: 0 !important; width: 100% !important; }
  a { color: ${T.primary}; }
  @media (prefers-color-scheme: dark) {
    .am-bg { background-color: ${D.page} !important; }
    .am-text { color: ${D.text} !important; }
    .am-muted { color: ${D.secondary} !important; }
    .am-rule { border-color: ${D.rule} !important; }
    .am-link { color: ${D.primary} !important; }
    .am-btn { background-color: ${D.primary} !important; }
    .am-btn-link { color: ${D.onPrimary} !important; }
    .am-code { background-color: ${D.inset} !important; color: ${D.text} !important; }
  }
  [data-ogsc] .am-text { color: ${D.text} !important; }
  [data-ogsc] .am-muted { color: ${D.secondary} !important; }
  [data-ogsc] .am-link { color: ${D.primary} !important; }
  [data-ogsb] .am-bg { background-color: ${D.page} !important; }
  @media only screen and (max-width: 620px) {
    .am-container { width: 100% !important; }
    .am-pad { padding: 28px 20px !important; }
  }`;

/** Inline style for <code> in body copy (clients drop the <style> block). */
function styleCode(html: string): string {
  return html.replace(
    /<code>/g,
    `<code class="am-code" style="font-family: ${MONO}; font-size: 13px; background-color: ${T.inset}; color: ${T.text}; padding: 1px 5px; border-radius: 4px;">`,
  );
}

export function renderBaseLayout(input: BaseLayoutInput): string {
  const button = input.button
    ? `
              <tr>
                <td style="padding: 12px 0 4px;">
                  <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                      <td class="am-btn" bgcolor="${T.primary}" style="border-radius: 8px; background-color: ${T.primary};">
                        <a class="am-btn-link" href="${escapeUrl(input.button.url)}" target="_blank" style="display: inline-block; padding: 12px 24px; font-family: ${FONT}; font-size: 15px; line-height: 20px; font-weight: 600; color: ${T.onPrimary}; text-decoration: none; border-radius: 8px;">${esc(input.button.label)}</a>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>`
    : '';

  // The Unsubscribe link follows the footer note ("... Not for you?
  // Unsubscribe"), or sits in the footer when there is no note.
  const unsubscribeLink = input.unsubscribeUrl
    ? `<a class="am-link" href="${escapeUrl(input.unsubscribeUrl)}" target="_blank" style="color: ${T.primary}; text-decoration: underline;">${esc(LAYOUT_COPY.unsubscribe)}</a>`
    : '';

  const footerNote = input.footerNote
    ? `
              <tr>
                <td class="am-muted" style="padding: 24px 0 0; font-family: ${FONT}; font-size: 13px; line-height: 20px; color: ${T.secondary};">${esc(input.footerNote)}${unsubscribeLink ? ` ${unsubscribeLink}` : ''}</td>
              </tr>`
    : '';

  const orgLine = input.orgName
    ? `<p class="am-muted" style="margin: 0; font-size: 12px; line-height: 18px; color: ${T.secondary};">${esc(LAYOUT_COPY.sentFor(input.orgName))}</p>`
    : '';

  const unsubscribe =
    unsubscribeLink && !input.footerNote
      ? `<p style="margin: ${orgLine ? '8px' : '0'} 0 0; font-size: 12px; line-height: 18px;">${unsubscribeLink}</p>`
      : '';

  // The rule and what sits under it: who it was sent for and the
  // unsubscribe link. An email with neither ends with its body.
  const footer =
    orgLine || unsubscribe
      ? `
          <tr>
            <td style="height: 40px; line-height: 40px; font-size: 0;">&nbsp;</td>
          </tr>
          <tr>
            <td class="am-rule am-muted" style="padding: 20px 0 0; border-top: 1px solid ${T.rule}; font-family: ${FONT}; font-size: 12px; line-height: 18px; color: ${T.secondary};">
              ${orgLine}${unsubscribe}
            </td>
          </tr>`
      : '';

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(input.title ?? input.heading)}</title>
<style>${DARK_MODE_CSS}
</style>
</head>
<body class="am-bg" style="margin: 0; padding: 0; background-color: ${T.page};">
  <table role="presentation" class="am-bg" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${T.page}" style="background-color: ${T.page};">
    <tr>
      <td align="center" class="am-pad" style="padding: 40px 16px;">
        <table role="presentation" class="am-container" width="560" cellpadding="0" cellspacing="0" border="0" style="width: 560px; max-width: 560px;">
          <tr>
            <td style="padding: 0 0 32px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="padding: 0 10px 0 0; vertical-align: middle;"><img src="${escapeUrl(logoUrl())}" width="28" height="28" alt="" style="display: block; width: 28px; height: 28px; border: 0; border-radius: 6px;"></td>
                  <td class="am-text" style="vertical-align: middle; font-family: ${FONT}; font-size: 22px; line-height: 28px; font-weight: 600; letter-spacing: -1px; color: ${T.text};">almyty</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td class="am-text" style="padding: 0 0 16px; font-family: ${FONT}; font-size: 24px; line-height: 32px; font-weight: 700; letter-spacing: -0.5px; color: ${T.text};">${esc(input.heading)}</td>
              </tr>
              <tr>
                <td class="am-text" style="font-family: ${FONT}; font-size: 16px; line-height: 24px; color: ${T.text};">${styleCode(input.bodyHtml)}</td>
              </tr>${button}${footerNote}
              </table>
            </td>
          </tr>${footer}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function para(html: string): string {
  return `<p style="margin: 0 0 12px;">${html}</p>`;
}

function blocksToHtml(blocks: EmailBlock[]): string {
  return blocks.map((b) => (typeof b === 'string' ? para(b) : b.html)).join('');
}

/** Turn one copy entry into the HTML and plain-text parts. */
export function renderEmailCopy(copy: EmailCopy): RenderedEmail {
  return {
    subject: sanitizeSubject(copy.subject),
    html: renderBaseLayout({
      title: copy.subject,
      heading: copy.heading,
      bodyHtml: blocksToHtml(copy.body),
      button: copy.button && copy.button.url ? copy.button : undefined,
      footerNote: copy.footerNote,
      orgName: copy.orgName,
      unsubscribeUrl: copy.unsubscribeUrl,
    }),
    text: copy.keepTextLines ? copy.text : flattenText(copy.text),
  };
}

export function renderEmailTemplate(
  template: string,
  params: Record<string, any> = {},
): RenderedEmail {
  const copy = EMAIL_COPY[template] ?? GENERIC_COPY;
  return renderEmailCopy(copy(params));
}

export function hasEmailTemplate(template: string): boolean {
  return !!EMAIL_COPY[template];
}
