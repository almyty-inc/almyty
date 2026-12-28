import {
  encodeTemplateSettings,
  isKnownAgentTemplateId,
  parseTemplateSettings,
  sanitizeTemplateSettings,
} from '../agents/agent-templates';
import { openHandoff } from '../gateways/channels/template-handoff';

/**
 * Where a sign-up came from, as the marketing site's link said it: the
 * `utm_*` keys (and `cta`) on a link into /auth/register. The register page
 * reads them from its own URL and sends them with the form; nothing stores
 * them in the browser. They are kept on the user and travel with the
 * sign-up and first-run analytics events.
 *
 * Only these keys, each at most SIGNUP_ATTRIBUTION_MAX_LENGTH characters of
 * a plain identifier alphabet. Anything else is dropped, never an error: a
 * mangled link must not cost anyone their sign-up. `@` is outside the
 * alphabet, so an email address pasted into a link cannot ride along.
 *
 * `template` is the example the link chose (`?template=<id>`, the
 * website's "Build this" buttons). Only an id in the agent template catalog
 * is kept, so the funnel can tell which example a sign-up came for.
 * `template_settings` is what the visitor changed on the try page before
 * signing up (`travelMinutes:60`): only settings that template declares,
 * as whole numbers within bounds, rebuilt from the parsed numbers.
 *
 * frontend/src/lib/signup-attribution.ts reads the same keys; keep the two
 * lists equal (signup-attribution.spec.ts checks it).
 */
export const SIGNUP_ATTRIBUTION_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'cta',
  'template',
  'template_settings',
] as const;

export type SignupAttributionKey = (typeof SIGNUP_ATTRIBUTION_KEYS)[number];
export type SignupAttribution = Partial<Record<SignupAttributionKey, string>>;

export const SIGNUP_ATTRIBUTION_MAX_LENGTH = 100;

/** Letters, digits, space and `_ - . + ~ : /`. */
const ALLOWED = /^[A-Za-z0-9 _.+~:/-]+$/;

/** The whitelisted, capped attribution in `raw`, or null when nothing usable is there. */
export function sanitizeSignupAttribution(raw: unknown): SignupAttribution | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: SignupAttribution = {};
  for (const key of SIGNUP_ATTRIBUTION_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim().slice(0, SIGNUP_ATTRIBUTION_MAX_LENGTH).trim();
    if (key === 'template_settings') {
      const settings = sanitizeTemplateSettings(out.template, parseTemplateSettings(trimmed));
      if (Object.keys(settings).length) out[key] = encodeTemplateSettings(settings);
      continue;
    }
    if (!trimmed || !ALLOWED.test(trimmed)) continue;
    if (key === 'template' && !isKnownAgentTemplateId(trimmed)) continue;
    out[key] = trimmed;
  }
  // A try page's sealed token (`template_handoff`, gateways/channels/
  // template-handoff.ts) is opened here and kept only as the settings it
  // carries, for the same template: the token itself is never stored.
  if (out.template && !out.template_settings) {
    const opened = openHandoff((raw as Record<string, unknown>).template_handoff);
    if (opened && opened.templateId === out.template) {
      const settings = sanitizeTemplateSettings(out.template, opened.settings);
      if (Object.keys(settings).length) out.template_settings = encodeTemplateSettings(settings);
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}