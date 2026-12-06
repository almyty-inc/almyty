// Fails when a docs page links to an address on the docs site that does not
// exist, or when a redirect points nowhere or hides a page.
//
//   node docs-site/scripts/check-links.mjs           the content tree (CI)
//   node docs-site/scripts/check-links.mjs --built   the built HTML in .next/
//
// The default reads content/ directly, so it needs no install and no build:
// every Markdown link, href="..." and _meta.ts href that starts with "/" must
// name a page, a file under public/, or a generated file (llms.txt,
// sitemap.xml). Links inside code are not links and are skipped. A link that
// only works through a redirect fails too: link the page itself.
//
// --built runs after `npm run build` and checks every internal href (and the
// theme's data-href on folder buttons) in the rendered HTML the same way,
// which also covers links the theme adds.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { contentFiles } from './llms.mjs'

const GENERATED = ['/llms.txt', '/llms-full.txt', '/sitemap.xml', '/robots.txt']

const routeOf = (file) => '/' + file.replace(/\.mdx$/, '').replace(/(^|\/)index$/, '')

/** The page addresses the content tree serves, "/" included. */
export function pageRoutes(contentDir) {
  return new Set(contentFiles(contentDir).map(routeOf).map((r) => (r.length > 1 ? r.replace(/\/$/, '') : r)))
}

/** A Next redirect source as a RegExp (":x" one segment, ":x*" zero or more, ":x+" one or more). */
export function sourcePattern(source) {
  const body = source
    .split('/')
    .slice(1)
    .map((seg) => {
      const m = /^:\w+([*+]?)$/.exec(seg)
      if (!m) return '/' + seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (m[1] === '*') return '(?:/.*)?'
      if (m[1] === '+') return '/.+'
      return '/[^/]+'
    })
    .join('')
  return new RegExp(`^${body}$`)
}

/** Drops fenced code, inline code and HTML comments, so only real links remain. */
export function stripCode(src) {
  return src
    .replace(/^(\s*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[^\n]*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(`+)[\s\S]*?\1/g, '')
}

/** Internal link targets in an .mdx source, in order. */
export function linksIn(src) {
  const text = stripCode(src)
  const out = []
  for (const m of text.matchAll(/\]\(\s*<?(\/[^)\s>]*)/g)) out.push(m[1])
  for (const m of text.matchAll(/\bhref\s*=\s*\{?\s*["'](\/[^"']*)["']/g)) out.push(m[1])
  return out
}

function pathOf(link) {
  const p = link.replace(/[?#].*$/, '')
  return p.length > 1 ? p.replace(/\/$/, '') : p || '/'
}

function makeResolver(siteRoot, redirects, { allowRedirects = false } = {}) {
  const routes = pageRoutes(join(siteRoot, 'content'))
  const publicDir = join(siteRoot, 'public')
  const patterns = redirects.map((r) => ({ ...r, re: sourcePattern(r.source) }))
  return {
    routes,
    patterns,
    /** null when the link is fine, else why it is not. */
    problem(link) {
      if (link.startsWith('//')) return null
      const path = pathOf(link)
      if (routes.has(path)) return null
      if (GENERATED.includes(path)) return null
      if (path.startsWith('/_next/') || path.startsWith('/_pagefind/')) return null
      let file
      try {
        file = join(publicDir, decodeURIComponent(path))
      } catch {
        file = join(publicDir, path)
      }
      if (existsSync(file) && statSync(file).isFile()) return null
      const via = patterns.find((r) => r.re.test(path))
      if (via) return allowRedirects ? null : `goes through a redirect; link ${via.destination} instead`
      return 'no such page or file'
    },
  }
}

/** Every broken link, missing redirect target and page-hiding redirect. */
export function checkLinks(siteRoot, redirects, { built = false } = {}) {
  const errors = []
  // The theme links folders by their address even when the folder has no
  // index page, so in the built site a link that lands through a redirect
  // is fine; in content/ it must name the page itself.
  const resolver = makeResolver(siteRoot, redirects, { allowRedirects: built })

  for (const r of resolver.patterns) {
    if (!resolver.routes.has(r.destination)) errors.push(`redirects.mjs: ${r.source} -> ${r.destination}, which is not a page`)
    for (const route of resolver.routes) {
      if (r.re.test(route)) errors.push(`redirects.mjs: ${r.source} would hide the page ${route}`)
    }
  }

  if (built) {
    const appDir = join(siteRoot, '.next', 'server', 'app')
    if (!existsSync(appDir)) {
      errors.push('.next/server/app is missing: run `npm run build` first')
      return { errors }
    }
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (name.endsWith('.html')) {
          const page = '/' + relative(appDir, full).replace(/\.html$/, '')
          const html = readFileSync(full, 'utf8')
          for (const m of html.matchAll(/\bhref="(\/[^"]*)"/g)) {
            const link = m[1].replace(/&amp;/g, '&')
            const why = resolver.problem(link)
            if (why) errors.push(`${page}: ${link} (${why})`)
          }
        }
      }
    }
    walk(appDir)
    return { errors: [...new Set(errors)] }
  }

  const contentDir = join(siteRoot, 'content')
  for (const file of contentFiles(contentDir)) {
    const src = readFileSync(join(contentDir, file), 'utf8')
    for (const link of linksIn(src)) {
      const why = resolver.problem(link)
      if (why) errors.push(`content/${file}: ${link} (${why})`)
    }
  }
  const metas = []
  const walkMeta = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walkMeta(full, `${rel}${name}/`)
      else if (name === '_meta.ts') metas.push([`content/${rel}_meta.ts`, readFileSync(full, 'utf8')])
    }
  }
  walkMeta(contentDir, '')
  // The sidebar links every folder by its own address, so a folder with no
  // index page needs a redirect to one of its pages.
  for (const [file] of metas) {
    const folder = '/' + file.replace(/^content\//, '').replace(/\/?_meta\.ts$/, '')
    if (folder === '/' || resolver.routes.has(folder)) continue
    if (!resolver.patterns.some((r) => r.re.test(folder))) {
      errors.push(`${file}: the folder ${folder} has no index page and no redirect in redirects.mjs`)
    }
  }
  for (const [file, src] of metas) {
    for (const m of src.matchAll(/\bhref\s*:\s*["'](\/[^"']*)["']/g)) {
      const why = resolver.problem(m[1])
      if (why) errors.push(`${file}: ${m[1]} (${why})`)
    }
  }
  return { errors }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const siteRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const { redirects } = await import(pathToFileURL(join(siteRoot, 'redirects.mjs')).href)
  const built = process.argv.includes('--built')
  const { errors } = checkLinks(siteRoot, redirects, { built })
  if (errors.length) {
    console.error(`check-links: ${errors.length} broken link(s)${built ? ' in the built site' : ''}:`)
    for (const e of errors) console.error(`  ${e}`)
    process.exit(1)
  }
  console.log(`check-links: every internal link resolves${built ? ' in the built site' : ''}.`)
}
