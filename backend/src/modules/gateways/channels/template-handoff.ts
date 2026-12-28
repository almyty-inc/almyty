import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

/**
 * Carrying a visitor's own rule from a no-signup web chat into the agent
 * they get when they sign up.
 *
 * The web chat hands the visitor a short-lived opaque token
 * (GET /public/chat/:slug/handoff) that holds the template id of the agent
 * behind the chat and the visitor's settings, sealed with AES-256-GCM
 * under a key derived from the server's JWT secret. The sign-up page puts
 * it in the register link (`?template=ask-me-first&handoff=<token>`), and
 * POST /agents/templates/:id/agents takes it as `handoff`: only for the
 * same template, only before it expires, only the settings that template
 * declares, each within its min and max.
 *
 * What it carries is numbers the visitor chose, never a conversation, an
 * email or anything else about them, and the URL never shows even those.
 */
export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

export interface HandoffContents {
  templateId: string;
  settings: Record<string, number>;
}

function key(secret: string | undefined): Buffer {
  if (!secret) throw new Error('Handoff tokens need JWT_SECRET to be set');
  return createHash('sha256').update(`template-handoff:${secret}`).digest();
}

/** Seal what carries over; base64url, safe in a query string. */
export function sealHandoff(contents: HandoffContents, now = Date.now(), secret = process.env.JWT_SECRET): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ t: contents.templateId, s: contents.settings, e: now + HANDOFF_TTL_MS }), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** What a token carries, or null when it is not one of ours, was changed, or has expired. */
export function openHandoff(token: unknown, now = Date.now(), secret = process.env.JWT_SECRET): HandoffContents | null {
  if (typeof token !== 'string' || token.length < 40 || token.length > 2048) return null;
  try {
    const raw = Buffer.from(token, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(text);
    if (typeof parsed?.t !== 'string' || typeof parsed?.e !== 'number' || parsed.e < now) return null;
    const settings: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.s ?? {})) if (typeof v === 'number' && Number.isFinite(v)) settings[k] = v;
    return { templateId: parsed.t, settings };
  } catch {
    return null;
  }
}

/**
 * The dashboard's sign-up page for this template, carrying the token
 * (`<FRONTEND_URL>/auth/register?template=<id>&handoff=<token>`), or null
 * when the dashboard's address is unknown.
 */
export function handoffSignUpUrl(frontendUrl: string | undefined, templateId: string, token: string): string | null {
  let base = frontendUrl?.trim() ?? '';
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (!base.startsWith('https://') && !base.startsWith('http://')) return null;
  return `${base}/auth/register?template=${encodeURIComponent(templateId)}&handoff=${encodeURIComponent(token)}`;
}
