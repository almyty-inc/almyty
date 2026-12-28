import { HANDOFF_TTL_MS, openHandoff, sealHandoff } from '../template-handoff';
import { handoffSettings } from '../../../agents/template-tools';
import { renderAgentTemplate, sanitizeTemplateSettings } from '../../../agents/agent-templates';
import { snapshotEnv } from '../../../../test/env';

/**
 * The token that carries a try-page visitor's rule into sign-up: opaque in
 * the URL, sealed (a changed byte is refused), short-lived, and only for
 * the template it was made for.
 */
const SECRET = 'test-secret-for-handoff';
const NOW = Date.parse('2026-12-28T12:00:00Z');

describe('template handoff token', () => {
  const token = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60, bufferMinutes: 10 } }, NOW, SECRET);

  it('opens to what was sealed, and shows none of it in the URL', () => {
    expect(openHandoff(token, NOW + 1000, SECRET)).toEqual({ templateId: 'ask-me-first', settings: { travelMinutes: 60, bufferMinutes: 10 } });
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token).not.toContain('travel');
    expect(Buffer.from(token, 'base64url').toString('utf8')).not.toContain('ask-me-first');
  });

  it('refuses a changed, foreign, expired or malformed token', () => {
    const raw = Buffer.from(token, 'base64url');
    raw[raw.length - 1] ^= 1;
    expect(openHandoff(raw.toString('base64url'), NOW, SECRET)).toBeNull();
    expect(openHandoff(token, NOW, 'another-server')).toBeNull();
    expect(openHandoff(token, NOW + HANDOFF_TTL_MS + 1, SECRET)).toBeNull();
    expect(openHandoff('short', NOW, SECRET)).toBeNull();
    expect(openHandoff(42, NOW, SECRET)).toBeNull();
  });

  it('will not seal without a server secret', () => {
    expect(() => sealHandoff({ templateId: 'x', settings: {} }, NOW, '')).toThrow('JWT_SECRET');
  });
});

describe('a handoff applied to the agent made from the template', () => {
  let restore: () => void;
  beforeAll(() => {
    restore = snapshotEnv('JWT_SECRET');
    process.env.JWT_SECRET = SECRET;
  });
  afterAll(() => restore());

  it('opens to the visitor numbers for the same template only', () => {
    const token = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60 } });
    expect(handoffSettings('ask-me-first', token)).toEqual({ travelMinutes: 60 });
    expect(handoffSettings('get-another-opinion', token)).toEqual({});
    expect(handoffSettings('ask-me-first', null)).toEqual({});
    expect(handoffSettings('ask-me-first', 'not-a-token-at-all-but-long-enough-to-try-0123456789')).toEqual({});
  });

  it('the draft gets only the declared settings within range, written into its instructions', () => {
    const token = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60, bufferMinutes: 999, isAdmin: 1 } });
    const carried = handoffSettings('ask-me-first', token);
    expect(sanitizeTemplateSettings('ask-me-first', carried)).toEqual({ travelMinutes: 60 });
    expect(renderAgentTemplate('ask-me-first', carried)!.instructions).toContain('travel time from landing to the first meeting is 60 minutes');
    const tooBig = handoffSettings('ask-me-first', sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 100000 } }));
    expect(renderAgentTemplate('ask-me-first', tooBig)!.instructions).toContain('is 30 minutes');
  });
});