import 'reflect-metadata';

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as http from 'http';

import { All, Controller, Get, Module, Req } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import {
  API_ROUTE_ROOTS,
  buildExcludePatterns,
  createFrontendMiddleware,
  runtimeConfigScript,
  frontendStaticImports,
  resolveFrontendDist,
  shouldServeFrontend,
} from './frontend-static';

/**
 * The single self-host image (almyty/almyty) makes this backend also serve the
 * built React SPA. The default api-only image must be completely unaffected:
 * with SERVE_FRONTEND unset, ServeStaticModule is NOT wired and every route
 * behaves exactly as before. These tests lock both halves of that contract.
 */

function makeStubDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'almyty-dist-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>almyty spa</title>');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("app")');
  writeFileSync(join(dir, 'assets', 'app.css'), 'body{}');
  writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return dir;
}

describe('frontend-static gating', () => {
  const originalFlag = process.env.SERVE_FRONTEND;
  const originalDist = process.env.FRONTEND_DIST;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.SERVE_FRONTEND;
    else process.env.SERVE_FRONTEND = originalFlag;
    if (originalDist === undefined) delete process.env.FRONTEND_DIST;
    else process.env.FRONTEND_DIST = originalDist;
  });

  it('is OFF (api-only) when SERVE_FRONTEND is unset — current behavior preserved', () => {
    delete process.env.SERVE_FRONTEND;
    const dist = makeStubDist();
    try {
      expect(shouldServeFrontend(dist)).toBe(false);
      expect(frontendStaticImports()).toEqual([]);
      expect(createFrontendMiddleware(dist)).toBeNull();
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  it('stays OFF when SERVE_FRONTEND=true but no build exists (fails closed to api-only)', () => {
    process.env.SERVE_FRONTEND = 'true';
    const empty = mkdtempSync(join(tmpdir(), 'almyty-empty-'));
    try {
      expect(shouldServeFrontend(empty)).toBe(false);
      expect(createFrontendMiddleware(empty)).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('turns ON when SERVE_FRONTEND=true and a build is present', () => {
    process.env.SERVE_FRONTEND = 'true';
    const dist = makeStubDist();
    process.env.FRONTEND_DIST = dist;
    try {
      expect(resolveFrontendDist()).toBe(dist);
      expect(shouldServeFrontend()).toBe(true);
      const imports = frontendStaticImports();
      expect(imports).toHaveLength(1);
      expect(createFrontendMiddleware()).toBeInstanceOf(Function);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  it('exclude patterns cover every API root at the root and below', () => {
    const patterns = buildExcludePatterns();
    for (const root of API_ROUTE_ROOTS) {
      expect(patterns).toContain(`/${root}`);
      expect(patterns).toContain(`/${root}/{*rest}`);
    }
  });
});

/**
 * Behavioral proof against a standalone Nest app that mimics the real routing
 * shape: root-mounted API controllers plus the unified gateway `@All('/')`.
 * The full AppModule needs a DB to boot, so this reproduces just the routing
 * surface the static serving has to coexist with.
 */
describe('frontend-static serving behavior', () => {
  let dist: string;
  let app: any;
  let baseUrl: string;

  @Controller('agents')
  class AgentsController {
    @Get()
    list() {
      return { data: 'agents-json' };
    }

    @Get(':id')
    one(@Req() req: any) {
      return { agent: req.params.id };
    }
  }

  @Controller('health')
  class HealthController {
    @Get()
    health() {
      return { status: 'ok' };
    }
  }

  @Controller()
  class RootJsonRpcController {
    // Mirrors unified-endpoint.controller @All('/') — JSON-RPC at the root.
    @All('/')
    root(@Req() req: any) {
      return { rpc: true, method: req.method };
    }
  }

  // Mirrors unified-endpoint.controller: every two-segment path and below.
  @Controller()
  class GatewayController {
    @All(':orgSlug/:resourceSlug')
    gateway(@Req() req: any) {
      return { gateway: `${req.params.orgSlug}/${req.params.resourceSlug}` };
    }

    @All(':orgSlug/:resourceSlug/*rest')
    below(@Req() req: any) {
      return { gateway: `${req.params.orgSlug}/${req.params.resourceSlug}/...` };
    }
  }

  beforeAll(async () => {
    dist = makeStubDist();
    process.env.SERVE_FRONTEND = 'true';
    process.env.FRONTEND_DIST = dist;

    @Module({
      imports: [...frontendStaticImports()],
      controllers: [AgentsController, HealthController, RootJsonRpcController, GatewayController],
    })
    class TestAppModule {}

    app = await NestFactory.create(TestAppModule, { logger: false });
    const mw = createFrontendMiddleware();
    if (mw) app.getHttpAdapter().getInstance().use(mw);
    await app.listen(0);
    const port = app.getHttpServer().address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    if (app) await app.close();
    delete process.env.SERVE_FRONTEND;
    delete process.env.FRONTEND_DIST;
    if (dist) rmSync(dist, { recursive: true, force: true });
  });

  type Res = { status: number; body: string; contentType: string; cacheControl: string };

  function send(method: string, path: string, headers: Record<string, string>): Promise<Res> {
    return new Promise((resolve, reject) => {
      const r = http.request(`${baseUrl}${path}`, { method, headers }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body,
            contentType: String(res.headers['content-type'] ?? ''),
            cacheControl: String(res.headers['cache-control'] ?? ''),
          }),
        );
      });
      r.on('error', reject);
      r.end();
    });
  }

  const req = (path: string, accept: string, extra: Record<string, string> = {}) =>
    send('GET', path, { accept, ...extra });

  it('serves index.html for SPA client routes (no matching controller)', async () => {
    const r = await req('/dashboard', 'text/html');
    expect(r.status).toBe(200);
    expect(r.body).toContain('almyty spa');
  });

  it('serves static assets', async () => {
    const r = await req('/assets/app.js', '*/*');
    expect(r.status).toBe(200);
    expect(r.body).toContain('console.log');
  });

  // The real app has the unified gateway at /:orgSlug/:resourceSlug, which
  // Nest routes before ServeStaticModule: /assets/<file> answered as a JSON
  // 404 and the UI never ran.
  it('serves a built asset with its content type although a gateway route matches the path', async () => {
    const js = await req('/assets/app.js', '*/*', { 'sec-fetch-dest': 'script' });
    expect(js.status).toBe(200);
    expect(js.contentType).toMatch(/^(application|text)\/javascript/);
    expect(js.cacheControl).toContain('immutable');
    expect(js.body).not.toContain('gateway');

    const css = await req('/assets/app.css', 'text/css,*/*;q=0.1', { 'sec-fetch-dest': 'style' });
    expect(css.status).toBe(200);
    expect(css.contentType).toMatch(/^text\/css/);
  });

  it('serves top-level files of the build', async () => {
    const svg = await req('/favicon.svg', '*/*');
    expect(svg.status).toBe(200);
    expect(svg.contentType).toMatch(/^image\/svg\+xml/);
  });

  it('generates /runtime-config.js when the build has none', async () => {
    const r = await req('/runtime-config.js', '*/*');
    expect(r.status).toBe(200);
    expect(r.contentType).toMatch(/javascript/);
    expect(r.body).toContain('window.__ALMYTY_RUNTIME__');
  });

  it('answers a reload of an SPA route that shares a path with an API or gateway route with index.html', async () => {
    for (const path of ['/agents/abc', '/tools/new', '/settings/general', '/auth/login', '/models/providers/new']) {
      const r = await req(path, 'text/html,application/xhtml+xml', { 'sec-fetch-dest': 'document' });
      expect({ path, status: r.status, spa: r.body.includes('almyty spa') }).toEqual({ path, status: 200, spa: true });
    }
  });

  it('leaves API calls, non-SPA paths and writes to their controllers', async () => {
    const agent = await req('/agents/abc', 'application/json');
    expect(JSON.parse(agent.body)).toMatchObject({ agent: 'abc' });

    const gateway = await req('/acme/support', 'text/html');
    expect(JSON.parse(gateway.body)).toMatchObject({ gateway: 'acme/support' });

    const missingAsset = await req('/assets/nope.js', '*/*');
    expect(JSON.parse(missingAsset.body)).toMatchObject({ gateway: 'assets/nope.js' });

    const post = await send('POST', '/assets/app.js', { accept: '*/*' });
    expect(JSON.parse(post.body)).toMatchObject({ gateway: 'assets/app.js' });

    // A script fetch that happens to accept HTML is not a navigation.
    const fetchLike = await req('/agents/abc', 'text/html', { 'sec-fetch-dest': 'empty' });
    expect(JSON.parse(fetchLike.body)).toMatchObject({ agent: 'abc' });
  });

  it('serves index.html for a bare GET / HTML navigation', async () => {
    const r = await req('/', 'text/html');
    expect(r.status).toBe(200);
    expect(r.body).toContain('almyty spa');
  });

  it('still routes GET / (non-HTML) to the root JSON-RPC controller', async () => {
    const r = await req('/', 'application/json');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ rpc: true });
  });

  it('API routes still resolve to their controllers (not shadowed by the SPA)', async () => {
    const agents = await req('/agents', 'application/json');
    expect(agents.status).toBe(200);
    expect(JSON.parse(agents.body)).toMatchObject({ data: 'agents-json' });

    const health = await req('/health', 'application/json');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ status: 'ok' });
  });
});

describe('runtimeConfigScript', () => {
  it('keeps only a bare hostname', () => {
    expect(runtimeConfigScript({ HOSTED_CHAT_BASE_DOMAIN: 'apps.example.com' } as NodeJS.ProcessEnv)).toContain(
      'hostedChatBaseDomain: "apps.example.com"',
    );
    expect(runtimeConfigScript({ HOSTED_CHAT_BASE_DOMAIN: 'x";alert(1)//' } as NodeJS.ProcessEnv)).toContain(
      'hostedChatBaseDomain: "xalert1"',
    );
  });
});