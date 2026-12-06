import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkLinks, linksIn, sourcePattern } from './check-links.mjs'
import { redirects as siteRedirects } from '../redirects.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'links-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, value) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), value)
  }
  write('content/_meta.ts', "export default { index: 'Start', tools: 'Tools', ext: { title: 'CLI', href: '/tools/http' } }\n")
  write('content/index.mdx', '# Start\n\nSee [tools](/tools) and [HTTP](/tools/http#setup).\n\n![shot](/screenshots/a.png)\n')
  write('content/tools/index.mdx', '# Tools\n\n<a href="/">Home</a>\n')
  write('content/tools/http.mdx', '# HTTP\n\nGet the [index](/llms.txt).\n')
  write('public/screenshots/a.png', 'png')
  const redirects = [{ source: '/old', destination: '/tools' }]
  return { root, write, redirects, check: (r = redirects) => checkLinks(root, r).errors }
}

test('accepts a tree where every link resolves', (t) => {
  assert.deepEqual(fixture(t).check(), [])
})

test('flags a link to a page that does not exist', (t) => {
  const f = fixture(t)
  f.write('content/tools/http.mdx', '# HTTP\n\nSee [gone](/tools/grpc).\n')
  assert.deepEqual(f.check(), ['content/tools/http.mdx: /tools/grpc (no such page or file)'])
})

test('flags a missing image and a _meta.ts href', (t) => {
  const f = fixture(t)
  f.write('content/index.mdx', '# Start\n\n![shot](/screenshots/b.png)\n')
  f.write('content/_meta.ts', "export default { ext: { title: 'X', href: '/nowhere' } }\n")
  assert.deepEqual(f.check().sort(), [
    'content/_meta.ts: /nowhere (no such page or file)',
    'content/index.mdx: /screenshots/b.png (no such page or file)',
  ])
})

test('route paths in code are not links', (t) => {
  const f = fixture(t)
  f.write(
    'content/tools/http.mdx',
    '# HTTP\n\n| `GET` | `/apis/:id/import-status/:jobId` |\n\n```md\n[x](/nowhere)\n```\n\nInline `[y](/nowhere)` too.\n',
  )
  assert.deepEqual(f.check(), [])
})

test('a link that only works through a redirect names the page to link', (t) => {
  const f = fixture(t)
  f.write('content/tools/http.mdx', '# HTTP\n\n[old](/old)\n')
  assert.deepEqual(f.check(), ['content/tools/http.mdx: /old (goes through a redirect; link /tools instead)'])
})

test('a redirect must land on a page and must not hide one', (t) => {
  const f = fixture(t)
  const errors = f.check([
    { source: '/old', destination: '/gone' },
    { source: '/tools/:path*', destination: '/' },
  ])
  assert.deepEqual(errors.sort(), [
    'redirects.mjs: /old -> /gone, which is not a page',
    'redirects.mjs: /tools/:path* would hide the page /tools',
    'redirects.mjs: /tools/:path* would hide the page /tools/http',
  ])
})

test('a folder without an index page needs a redirect, since the sidebar links it', (t) => {
  const f = fixture(t)
  f.write('content/ref/_meta.ts', "export default { auth: 'Auth' }\n")
  f.write('content/ref/auth.mdx', '# Auth\n')
  assert.deepEqual(f.check(), ['content/ref/_meta.ts: the folder /ref has no index page and no redirect in redirects.mjs'])
  assert.deepEqual(f.check([...f.redirects, { source: '/ref', destination: '/ref/auth' }]), [])
})

test('redirect source patterns match the way Next matches them', () => {
  assert.ok(sourcePattern('/apis/:path*').test('/apis'))
  assert.ok(sourcePattern('/apis/:path*').test('/apis/:id/import-status/:jobId/stream'))
  assert.ok(!sourcePattern('/analytics/:path+').test('/analytics'))
  assert.ok(sourcePattern('/analytics/:path+').test('/analytics/llm-usage'))
  assert.ok(sourcePattern('/a/:id').test('/a/1'))
  assert.ok(!sourcePattern('/a/:id').test('/a/1/2'))
})

test('linksIn reads Markdown links and href attributes, not code', () => {
  assert.deepEqual(linksIn('[a](/x) <a href="/y">b</a> <Link href={"/z"} /> `[c](/no)`'), ['/x', '/y', '/z'])
})

test('the real docs tree and redirects pass', () => {
  const siteRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  assert.deepEqual(checkLinks(siteRoot, siteRedirects).errors, [])
})

test('the addresses Search Console reported land on a page', () => {
  const reported = [
    '/llm-providers/provider-types',
    '/llm-providers/models/by-type',
    '/analytics/llm-usage',
    '/analytics/tools',
    '/analytics/budgets',
    '/analytics/gateway-usage',
    '/apis/:id/import-status/:jobId/stream',
    '/organizations/{orgId}/tools/:id/execute',
    '/runners/hosted/:id',
  ]
  for (const path of reported) {
    const hit = siteRedirects.find((r) => sourcePattern(r.source).test(path))
    assert.ok(hit, `${path} has no redirect`)
  }
})
