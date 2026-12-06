import express from 'express';
import * as http from 'http';
import request from 'supertest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { ROBOTS_TXT, X_ROBOTS_TAG, isHostedChatRequest, searchIndexingMiddleware } from '../search-indexing';
import { createSpaRootMiddleware } from '../../frontend/frontend-static';
import { serveOnLoopback } from '../../../test/http';
import { snapshotEnv } from '../../../test/env';

/**
 * Google must not index the API or the dashboard. A tenant's hosted chat app
 * is the one public page we serve and keeps its old behaviour: no header.
 */
describe('the API and the dashboard stay out of search results', () => {
  const restore = snapshotEnv('SERVE_FRONTEND', 'HOSTED_CHAT_BASE_DOMAIN');
  let dist: string;
  let server: http.Server;

  beforeAll(async () => {
    // The single all-in-one image: this process also serves the SPA.
    dist = mkdtempSync(join(tmpdir(), 'almyty-spa-'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>almyty</title>');
    process.env.SERVE_FRONTEND = 'true';
    delete process.env.HOSTED_CHAT_BASE_DOMAIN;

    const app = express();
    app.use(searchIndexingMiddleware);
    app.use(createSpaRootMiddleware(dist)!);
    app.get('/agents', (_req, res) => res.json([]));
    app.get('/public/chat/by-host', (_req, res) => res.json({ slug: 'acme' }));
    app.post('/v1/chat/completions', (_req, res) => res.json({ ok: true }));
    app.use(express.static(dist));
    app.use((_req, res) => res.status(404).json({ statusCode: 404 }));
    server = await serveOnLoopback(app);
  });

  afterAll(async () => {
    restore();
    rmSync(dist, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends noindex on API responses, success or error', async () => {
    const ok = await request(server).get('/agents').set('Host', 'api.almyty.com');
    expect(ok.headers['x-robots-tag']).toBe(X_ROBOTS_TAG);
    const post = await request(server).post('/v1/chat/completions').set('Host', 'api.staging.almyty.com').send({});
    expect(post.headers['x-robots-tag']).toBe('noindex, nofollow');
    const missing = await request(server).get('/nope').set('Host', 'api.dev.almyty.com');
    expect(missing.status).toBe(404);
    expect(missing.headers['x-robots-tag']).toBe(X_ROBOTS_TAG);
  });

  it('answers /robots.txt in plain text, allowing crawling so the noindex is seen', async () => {
    const res = await request(server).get('/robots.txt').set('Host', 'api.almyty.com');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toBe('User-agent: *\nAllow: /\n');
    expect(res.text).toBe(ROBOTS_TXT);
    expect(res.text).not.toMatch(/Disallow/);
    expect(res.headers['x-robots-tag']).toBe(X_ROBOTS_TAG);
    const head = await request(server).head('/robots.txt').set('Host', 'api.almyty.com');
    expect(head.status).toBe(200);
  });

  it('sends noindex on the dashboard the single image serves', async () => {
    const root = await request(server).get('/').set('Host', 'almyty.example.org').set('Accept', 'text/html');
    expect(root.status).toBe(200);
    expect(root.text).toContain('<title>almyty</title>');
    expect(root.headers['x-robots-tag']).toBe(X_ROBOTS_TAG);
    const file = await request(server).get('/index.html').set('Host', 'almyty.example.org');
    expect(file.status).toBe(200);
    expect(file.headers['x-robots-tag']).toBe(X_ROBOTS_TAG);
  });

  it('leaves a hosted chat host without the header', async () => {
    // Single image: the tenant host reaches this process directly.
    const page = await request(server).get('/').set('Host', 'acme.almyty.app').set('Accept', 'text/html');
    expect(page.status).toBe(200);
    expect(page.headers['x-robots-tag']).toBeUndefined();
    // Behind the ingress: /api on the tenant host, rewritten onto the API.
    const api = await request(server).get('/public/chat/by-host')
      .set('Host', 'almyty-api:3000')
      .set('X-Forwarded-Host', 'acme.almyty.app');
    expect(api.headers['x-robots-tag']).toBeUndefined();
  });

  it('leaves the public chat routes without the header on any host (a tenant domain)', async () => {
    const res = await request(server).get('/public/chat/by-host').set('Host', 'chat.acme.com');
    expect(res.status).toBe(200);
    expect(res.headers['x-robots-tag']).toBeUndefined();
  });

  it('does not take a reserved or nested host for a tenant', () => {
    for (const host of ['app.almyty.app', 'api.almyty.app', 'a.b.almyty.app', 'almyty.app', 'app.almyty.com', 'api.almyty.com']) {
      expect(isHostedChatRequest({ headers: { host }, path: '/' } as any)).toBe(false);
    }
    expect(isHostedChatRequest({ headers: { host: 'acme.almyty.app' }, path: '/' } as any)).toBe(true);
    expect(isHostedChatRequest({ headers: { host: 'api.almyty.com' }, path: '/public/chatty' } as any)).toBe(false);
  });

  it('is installed by main.ts, before the SPA root middleware', () => {
    const main = readFileSync(join(__dirname, '../../../main.ts'), 'utf8');
    const installed = main.indexOf('app.use(searchIndexingMiddleware);');
    expect(installed).toBeGreaterThan(-1);
    expect(installed).toBeLessThan(main.indexOf('app.use(frontendMiddleware);'));
  });
});
