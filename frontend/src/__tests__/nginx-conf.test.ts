import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { RESERVED_SLUGS, slugFromHost } from '@/lib/tenant-host';

/**
 * nginx add_header is not inherited by a block that declares its own
 * add_header, so the security headers must be re-included wherever a
 * location (or nested `if`) sets Cache-Control / CORS / Content-Type.
 * This test walks the config and fails the moment a block sets an
 * add_header without also pulling in the shared include.
 */
const root = resolve(__dirname, '../..');
const conf = readFileSync(resolve(root, 'nginx.conf'), 'utf8');
const inc = readFileSync(resolve(root, 'nginx-security-headers.inc'), 'utf8');
const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');

const INCLUDE = 'include /etc/nginx/conf.d/security-headers.inc;';

/** Split nginx config into { header, body } blocks by brace matching. */
function blocks(src: string): Array<{ header: string; body: string }> {
  const out: Array<{ header: string; body: string }> = [];
  const lines = src.split('\n');
  const stack: Array<{ header: string; lines: string[] }> = [];
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '');
    if (/\{\s*$/.test(line)) {
      stack.push({ header: line.trim().replace(/\{\s*$/, '').trim(), lines: [] });
      continue;
    }
    if (/^\s*\}\s*$/.test(line)) {
      const done = stack.pop();
      if (done) out.push({ header: done.header, body: done.lines.join('\n') });
      continue;
    }
    if (stack.length) stack[stack.length - 1].lines.push(line);
  }
  return out;
}

describe('frontend nginx.conf security headers', () => {
  const all = blocks(conf);

  it('ships the include file into the image', () => {
    expect(dockerfile).toContain('COPY nginx-security-headers.inc /etc/nginx/conf.d/security-headers.inc');
  });

  it('applies the include at server level', () => {
    const server = all.find((b) => b.header.startsWith('server'));
    expect(server?.body).toContain(INCLUDE);
  });

  it('re-applies the include in every block that sets its own add_header', () => {
    const offenders = all
      .filter((b) => /^\s*add_header\b/m.test(b.body))
      .filter((b) => !b.body.includes(INCLUDE))
      .map((b) => b.header);
    expect(offenders).toEqual([]);
  });

  it('keeps the essential headers in the include', () => {
    for (const h of ['X-Frame-Options', 'X-Content-Type-Options', 'Referrer-Policy', 'Content-Security-Policy']) {
      expect(inc).toMatch(new RegExp(`add_header ${h} .* always;`));
    }
    expect(inc).toMatch(/frame-ancestors 'self'/);
  });
});

/**
 * Search engines. The dashboard must stay out of the index; a tenant's
 * hosted chat app, served by this same container from the same index.html,
 * must not change. The header value comes from a per-host map the entrypoint
 * writes; robotsTagFor runs the real script and resolves the map the way
 * nginx does (exact names first, then regexes in order, then the default).
 */
function robotsMap(baseDomain: string | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), 'almyty-robots-'))
  try {
    const env: Record<string, string | undefined> = { ...process.env, ALMYTY_RUNTIME_DIR: dir }
    if (baseDomain === undefined) delete env.HOSTED_CHAT_BASE_DOMAIN
    else env.HOSTED_CHAT_BASE_DOMAIN = baseDomain
    execFileSync('sh', [resolve(root, 'docker-entrypoint.sh')], { env })
    const out = readFileSync(join(dir, 'almyty-csp.conf'), 'utf8')
    return out.match(/map \$host \$almyty_robots_tag \{\n([\s\S]*?)\n\}/)![1]
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function robotsTagFor(host: string, map: string): string {
  const entries = [...map.matchAll(/^\s*(?:"([^"]+)"|(\S+))\s+"([^"]*)";$/gm)].map((m) => ({
    key: m[1] ?? m[2],
    value: m[3],
  }))
  const exact = entries.find((e) => e.key === host)
  if (exact) return exact.value
  const regex = entries.find((e) => e.key.startsWith('~') && new RegExp(e.key.slice(1)).test(host))
  if (regex) return regex.value
  return entries.find((e) => e.key === 'default')!.value
}

describe('frontend nginx keeps the dashboard out of search results', () => {
  const all = blocks(conf)

  it('sends X-Robots-Tag from the per-host map on every response', () => {
    expect(inc).toMatch(/^add_header X-Robots-Tag \$almyty_robots_tag always;$/m)
  })

  it('is noindex on the dashboard hosts and on any host not a tenant', () => {
    const map = robotsMap('almyty.app')
    for (const host of ['app.almyty.com', 'app.staging.almyty.com', 'app.dev.almyty.com', 'localhost', 'almyty.example.org']) {
      expect(robotsTagFor(host, map)).toBe('noindex, nofollow')
    }
  })

  it('sends nothing on a hosted chat host, exactly where the SPA renders the chat app', () => {
    const map = robotsMap('almyty.app')
    expect(robotsTagFor('acme.almyty.app', map)).toBe('')
    expect(slugFromHost('acme.almyty.app', 'almyty.app')).toBe('acme')
    // Not tenants for the SPA, so not exempt here either.
    for (const host of ['a.b.almyty.app', 'almyty.app', 'acme.almyty.app.evil.com']) {
      expect(slugFromHost(host, 'almyty.app')).toBeNull()
      expect(robotsTagFor(host, map)).toBe('noindex, nofollow')
    }
    for (const label of RESERVED_SLUGS) {
      expect(robotsTagFor(`${label}.almyty.app`, map)).toBe('noindex, nofollow')
    }
  })

  it('follows the configured base domain, defaulting like the SPA', () => {
    const staging = robotsMap('staging.almyty.app')
    expect(robotsTagFor('acme.staging.almyty.app', staging)).toBe('')
    expect(robotsTagFor('acme.almyty.app', staging)).toBe('noindex, nofollow')
    expect(robotsTagFor('app.staging.almyty.com', staging)).toBe('noindex, nofollow')
    expect(robotsTagFor('acme.almyty.app', robotsMap(undefined))).toBe('')
  })

  it('reserves exactly the labels the SPA reserves', () => {
    const map = robotsMap('almyty.app')
    const reserved = [...map.matchAll(/^\s*([a-z0-9-]+)\.almyty\.app "noindex, nofollow";$/gm)].map((m) => m[1])
    expect(reserved.sort()).toEqual([...RESERVED_SLUGS].sort())
  })

  it('serves a robots.txt that allows crawling, so crawlers see the noindex', () => {
    const robots = all.find((b) => b.header === 'location = /robots.txt')
    expect(robots).toBeDefined()
    expect(robots!.body).toMatch(/default_type text\/plain;/)
    expect(robots!.body).toContain('return 200 "User-agent: *\\nAllow: /\\n";')
    expect(robots!.body).not.toMatch(/Disallow/)
    expect(robots!.body).toContain(INCLUDE)
  })

  it('keeps a robots meta tag out of index.html, which the hosted chat app shares', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf8')
    expect(html).not.toMatch(/<meta[^>]+name=["']robots["']/i)
  })
})