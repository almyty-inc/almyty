import express from 'express';
import helmet from 'helmet';
import request from 'supertest';
import { helmetOptions } from '../content-security-policy';
import { allowInsecureHttp, secureCookies } from '../insecure-http';
import { accessTokenCookieOptions } from '../../../modules/auth/auth.controller';
import { serveOnLoopback } from '../../../test/http';

/**
 * A self-hosted install on http://<lan-ip>:3000 could not be used: HSTS and
 * `upgrade-insecure-requests` sent the browser to https, and the session
 * cookie was `Secure`. ALLOW_INSECURE_HTTP=true drops those three, and only
 * those; unset, the headers and cookie are exactly what hosted almyty sends.
 */
async function headersFor(env: NodeJS.ProcessEnv) {
  const app = express();
  app.use(helmet(helmetOptions(env)));
  app.get('/', (_req, res) => res.send('<!doctype html>'));
  const server = await serveOnLoopback(app);
  try {
    const res = await request(server).get('/');
    return {
      csp: String(res.headers['content-security-policy'] ?? ''),
      hsts: res.headers['strict-transport-security'] as string | undefined,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('ALLOW_INSECURE_HTTP', () => {
  const original = { NODE_ENV: process.env.NODE_ENV, ALLOW_INSECURE_HTTP: process.env.ALLOW_INSECURE_HTTP };
  afterEach(() => {
    process.env.NODE_ENV = original.NODE_ENV;
    if (original.ALLOW_INSECURE_HTTP === undefined) delete process.env.ALLOW_INSECURE_HTTP;
    else process.env.ALLOW_INSECURE_HTTP = original.ALLOW_INSECURE_HTTP;
  });

  it('reads only explicit yes values', () => {
    expect(allowInsecureHttp({} as NodeJS.ProcessEnv)).toBe(false);
    expect(allowInsecureHttp({ ALLOW_INSECURE_HTTP: 'false' } as NodeJS.ProcessEnv)).toBe(false);
    expect(allowInsecureHttp({ ALLOW_INSECURE_HTTP: '' } as NodeJS.ProcessEnv)).toBe(false);
    for (const v of ['true', 'TRUE', '1', 'yes']) {
      expect(allowInsecureHttp({ ALLOW_INSECURE_HTTP: v } as NodeJS.ProcessEnv)).toBe(true);
    }
  });

  it('default: HSTS and upgrade-insecure-requests are sent', async () => {
    const { csp, hsts } = await headersFor({ NODE_ENV: 'production' } as NodeJS.ProcessEnv);
    expect(csp).toContain('upgrade-insecure-requests');
    expect(hsts).toMatch(/max-age=\d+/);
  });

  it('set: neither is sent, and the rest of the policy is unchanged', async () => {
    const on = await headersFor({ NODE_ENV: 'production', ALLOW_INSECURE_HTTP: 'true' } as NodeJS.ProcessEnv);
    const off = await headersFor({ NODE_ENV: 'production' } as NodeJS.ProcessEnv);
    expect(on.csp).not.toContain('upgrade-insecure-requests');
    expect(on.hsts).toBeUndefined();
    expect(on.csp).toBe(off.csp.replace(/;?upgrade-insecure-requests/, ''));
  });

  it('session cookie is Secure in production by default', () => {
    expect(secureCookies({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe(true);
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_INSECURE_HTTP;
    expect(accessTokenCookieOptions()).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });
  });

  it('session cookie drops Secure in production only when the install opts in', () => {
    expect(secureCookies({ NODE_ENV: 'production', ALLOW_INSECURE_HTTP: 'true' } as NodeJS.ProcessEnv)).toBe(false);
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_INSECURE_HTTP = 'true';
    expect(accessTokenCookieOptions()).toMatchObject({ httpOnly: true, secure: false, sameSite: 'lax' });
  });

  it('outside production the cookie is never Secure, as before', () => {
    expect(secureCookies({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBe(false);
  });
});
