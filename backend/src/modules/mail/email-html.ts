/**
 * Escaping and small text helpers shared by the email layout
 * (email-templates.ts) and the email copy (email-copy.ts).
 *
 * All user-supplied values are HTML-escaped before interpolation (see
 * the stored-XSS note on MailService.escapeHtml: an inviter named
 * `<a href="http://evil">...</a>` must not rewrite the email body).
 */

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');
}

export const esc = escapeHtml;

/**
 * A URL for an href attribute: only http(s) and mailto links pass, and
 * only the characters that matter inside a double-quoted attribute are
 * escaped, so the link reads as itself in the HTML source (the staging
 * verifier looks for the raw unsubscribe URL). Anything else becomes "#".
 */
export function escapeUrl(value: unknown): string {
  const url = String(value ?? '').trim();
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return '#';
  return url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#x27;');
}

/** Strip CR/LF so interpolated values can't break the Subject header. */
export function sanitizeSubject(value: string): string {
  return String(value).replace(/[\r\n]+/g, ' ');
}

/** Collapse newlines in plain-text parts (MIME-boundary defense). */
export function flattenText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}
