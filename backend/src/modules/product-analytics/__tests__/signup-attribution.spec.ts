import * as fs from 'fs';
import * as path from 'path';

import {
  SIGNUP_ATTRIBUTION_KEYS,
  SIGNUP_ATTRIBUTION_MAX_LENGTH,
  sanitizeSignupAttribution,
} from '../signup-attribution';
import { sealHandoff } from '../../gateways/channels/template-handoff';
import { snapshotEnv } from '../../../test/env';

describe('sanitizeSignupAttribution', () => {
  it('keeps the whitelisted keys only', () => {
    expect(
      sanitizeSignupAttribution({
        utm_source: 'almyty.com',
        utm_medium: 'website',
        utm_campaign: 'launch-2026',
        utm_content: 'pricing_table',
        cta: 'hero',
        utm_term: 'agents',
        gclid: 'abc',
        email: 'x',
      }),
    ).toEqual({
      utm_source: 'almyty.com',
      utm_medium: 'website',
      utm_campaign: 'launch-2026',
      utm_content: 'pricing_table',
      cta: 'hero',
    });
  });

  it('caps every value at the maximum length', () => {
    const out = sanitizeSignupAttribution({ utm_campaign: 'a'.repeat(5000) });
    expect(out?.utm_campaign).toHaveLength(SIGNUP_ATTRIBUTION_MAX_LENGTH);
  });

  it('drops values that are not plain identifiers, so no email address or markup rides along', () => {
    expect(
      sanitizeSignupAttribution({
        utm_source: 'dana@example.com',
        utm_medium: '<script>alert(1)</script>',
        utm_campaign: 'line\nbreak',
        utm_content: '   ',
        cta: 'docs nav',
      }),
    ).toEqual({ cta: 'docs nav' });
  });

  it.each([null, undefined, 'utm_source=x', 42, ['utm_source'], { utm_source: 7 }, {}])(
    'returns null for %p',
    (raw) => {
      expect(sanitizeSignupAttribution(raw)).toBeNull();
    },
  );
  it('keeps what the visitor changed before signing up, only settings the template declares, within bounds', () => {
    expect(sanitizeSignupAttribution({ template: 'ask-me-first', template_settings: 'travelMinutes:60' })).toEqual({
      template: 'ask-me-first',
      template_settings: 'travelMinutes:60',
    });
    expect(sanitizeSignupAttribution({ template: 'ask-me-first', template_settings: 'travelMinutes:60,evil:1' })?.template_settings).toBe('travelMinutes:60');
    expect(sanitizeSignupAttribution({ template: 'ask-me-first', template_settings: 'travelMinutes:99999' })).toEqual({ template: 'ask-me-first' });
    expect(sanitizeSignupAttribution({ template: 'ask-me-first', template_settings: 'travelMinutes:<b>' })).toEqual({ template: 'ask-me-first' });
    // Without a template there is nothing for settings to belong to.
    expect(sanitizeSignupAttribution({ template_settings: 'travelMinutes:60' })).toBeNull();
  });

  // The try page's sign-up link carries a sealed token, not the numbers:
  // the register form sends it as template_handoff, and what is kept is
  // only the settings it opens to, for the same template.
  describe('a try page handoff token', () => {
    let restore: () => void;
    beforeAll(() => {
      restore = snapshotEnv('JWT_SECRET');
      process.env.JWT_SECRET = 'attribution-handoff-secret';
    });
    afterAll(() => restore());

    it('is kept as the declared settings it carries, never as the token', () => {
      const token = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60, isAdmin: 1 } });
      const kept = sanitizeSignupAttribution({ template: 'ask-me-first', template_handoff: token });
      expect(kept).toEqual({ template: 'ask-me-first', template_settings: 'travelMinutes:60' });
      expect(JSON.stringify(kept)).not.toContain(token);
    });

    it('carries nothing for another template, a changed token, or no template', () => {
      const token = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60 } });
      expect(sanitizeSignupAttribution({ template: 'get-another-opinion', template_handoff: token })).toEqual({ template: 'get-another-opinion' });
      const changed = Buffer.from(token, 'base64url');
      changed[changed.length - 1] ^= 1;
      expect(sanitizeSignupAttribution({ template: 'ask-me-first', template_handoff: changed.toString('base64url') })).toEqual({ template: 'ask-me-first' });
      expect(sanitizeSignupAttribution({ template_handoff: token })).toBeNull();
    });

    it('plain settings on the link come first', () => {
      const token = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60 } });
      expect(
        sanitizeSignupAttribution({ template: 'ask-me-first', template_settings: 'travelMinutes:45', template_handoff: token })?.template_settings,
      ).toBe('travelMinutes:45');
    });
  });

  it('keeps template only when it is an id in the agent template catalog', () => {
    expect(sanitizeSignupAttribution({ template: 'ask-me-first', cta: 'build-this' })).toEqual({ template: 'ask-me-first', cta: 'build-this' });
    expect(sanitizeSignupAttribution({ template: 'get-another-opinion' })).toEqual({ template: 'get-another-opinion' });
    expect(sanitizeSignupAttribution({ template: 'not-in-the-catalog' })).toBeNull();
    expect(sanitizeSignupAttribution({ template: 'ask-me-first/../x' })).toBeNull();
  });


  it('accepts exactly the keys the register page reads (frontend/src/lib/signup-attribution.ts)', () => {
    const frontend = fs.readFileSync(
      path.join(__dirname, '../../../../../frontend/src/lib/signup-attribution.ts'),
      'utf8',
    );
    const list = frontend.match(/SIGNUP_ATTRIBUTION_KEYS\s*=\s*\[([^\]]*)\]/);
    expect(list).not.toBeNull();
    const keys = [...list![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(keys).toEqual([...SIGNUP_ATTRIBUTION_KEYS]);
    expect(frontend).toContain(`SIGNUP_ATTRIBUTION_MAX_LENGTH = ${SIGNUP_ATTRIBUTION_MAX_LENGTH}`);
  });
});
