import { readFileSync } from 'fs';
import { join } from 'path';

import {
  SPA_ROUTES,
  avoidReservedOrgSlug,
  isReservedOrgSlug,
  isSpaRoute,
  spaRouteRegExp,
} from './spa-routes';

/**
 * The single image answers an HTML navigation to an SPA route with
 * index.html before Nest routes it. The list is a copy of App.tsx's routes,
 * so these read App.tsx and fail when a page is added there and not here.
 */
const appTsx = readFileSync(join(__dirname, '../../../../frontend/src/App.tsx'), 'utf8');
const routePaths = [...appTsx.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]);

describe('SPA_ROUTES', () => {
  it('reads the routes from App.tsx', () => {
    expect(routePaths.length).toBeGreaterThan(50);
  });

  it('covers every absolute route in App.tsx', () => {
    const missing = routePaths
      .filter((p) => p.startsWith('/') && p !== '/auth/*')
      .filter((p) => !SPA_ROUTES.includes(p));
    expect(missing).toEqual([]);
  });

  it('covers every page under /auth, child by child', () => {
    const children = routePaths.filter((p) => !p.startsWith('/') && p !== '*');
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(SPA_ROUTES).toContain(`/auth/${child}`);
    }
  });

  it('matches params, wildcards and a trailing slash, and nothing past a route', () => {
    expect(spaRouteRegExp('/agents/:id').test('/agents/abc')).toBe(true);
    expect(spaRouteRegExp('/agents/:id').test('/agents/abc/')).toBe(true);
    expect(spaRouteRegExp('/agents/:id').test('/agents/abc/def')).toBe(false);
    expect(spaRouteRegExp('/settings/*').test('/settings')).toBe(true);
    expect(spaRouteRegExp('/settings/*').test('/settings/a/b')).toBe(true);
    expect(spaRouteRegExp('/settings/*').test('/settingsx')).toBe(false);
  });

  it('leaves the backend browser routes alone', () => {
    for (const path of [
      '/auth/google',
      '/auth/google/callback',
      '/credentials/oauth/callback',
      '/gateways/abc/install/slack',
      '/acme/support/authorize',
      '/public/chat/x/auth/oauth/login',
      '/assets/index-abc.js',
      '/health',
    ]) {
      expect({ path, spa: isSpaRoute(path) }).toEqual({ path, spa: false });
    }
  });
});

describe('reserved organization slugs', () => {
  it('reserves the static directory and every SPA top-level segment', () => {
    for (const slug of ['assets', 'settings', 'tools', 'agents', 'auth', 'dashboard', 'r']) {
      expect(isReservedOrgSlug(slug)).toBe(true);
    }
    expect(isReservedOrgSlug('acme')).toBe(false);
  });

  it('moves a generated slug off a reserved word', () => {
    expect(avoidReservedOrgSlug('assets')).toBe('assets-org');
    expect(avoidReservedOrgSlug('acme')).toBe('acme');
  });
});
