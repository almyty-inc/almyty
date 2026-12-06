import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import fs from 'fs'
import type { IncomingMessage } from 'http'

const bypassHtmlGetRequests = (req: IncomingMessage) => {
  // Serve SPA for HTML GET requests, proxy API calls
  const acceptsHtml = req.headers.accept?.includes('text/html')
  if (req.method === 'GET' && acceptsHtml) {
    return '/index.html'
  }
}

/**
 * The body of /runtime-config.js, the same shape docker-entrypoint.sh
 * writes for nginx to serve. Only a bare hostname survives, so a bad
 * value cannot break out of the string literal.
 */
export function runtimeConfigScript(domain = ''): string {
  const safe = domain.replace(/[^A-Za-z0-9.-]/g, '')
  return `window.__ALMYTY_RUNTIME__ = { hostedChatBaseDomain: "${safe}" };\n`
}

/**
 * index.html loads /runtime-config.js before the app. nginx serves it in
 * a container; vite has no such file, and a 404 there is a console error
 * on every dev page load. This serves it from ALMYTY_HOSTED_CHAT_BASE_DOMAIN.
 */
const devRuntimeConfig: Plugin = {
  name: 'almyty-dev-runtime-config',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use('/runtime-config.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript')
      res.setHeader('Cache-Control', 'no-store')
      res.end(runtimeConfigScript(process.env.ALMYTY_HOSTED_CHAT_BASE_DOMAIN))
    })
  },
}

// https://vitejs.dev/config/
/**
 * Where the dev proxy sends API traffic.
 *
 * One constant rather than a port repeated per rule, so a developer
 * whose 4000 is already taken sets ALMYTY_API_TARGET once and every path
 * follows. Previously only /api honoured it and the rest were pinned,
 * which sent auth to whatever else was listening on 4000.
 */
const apiTarget = process.env.ALMYTY_API_TARGET || 'http://localhost:4000'

/**
 * First path segments vite serves itself, besides `@`-prefixed ones
 * (`/@vite/client`, `/@fs/...`), which the pattern below never matches.
 */
export const VITE_OWN_SEGMENTS = ['src', 'node_modules']

/** The folders of frontend/public: vite serves files under them as-is. */
function publicFolders(): string[] {
  try {
    const dir = path.resolve(__dirname, 'public')
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

/**
 * Gateway endpoints: `/<org>/<gateway>` and everything under it (MCP,
 * UTCP, A2A, skills, channel webhooks), served by the backend's
 * unified-endpoint.controller.ts. Neither segment is a fixed prefix, so
 * no '/<prefix>' rule can carry them: without this every MCP client
 * pointed at the dev server got index.html. Any path of two or more
 * segments whose first is not vite's own (or a public folder) goes to the
 * API; the rules above are tried first, and the SPA's own route segments
 * (/apis/new, /settings/...) are excluded, so its pages still load.
 */
export function gatewayPathPattern(reserved: string[]): string {
  const escaped = reserved.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const exclude = escaped.length ? `(?!(?:${escaped.join('|')})(?:/|$))` : ''
  return `^/${exclude}[^/@.?#][^/?#]*/[^/?#]+`
}

/**
 * The first segments of the SPA's own routes (src/App.tsx). A path under
 * one of them is a page, or an API call a '/<prefix>' rule above carries,
 * never a gateway; read from the router so a new page needs no edit here.
 */
export function spaRouteSegments(appSource: string): string[] {
  return [...new Set([...appSource.matchAll(/path="\/([^/"*:]+)/g)].map((m) => m[1]))]
}

function readSpaRouteSegments(): string[] {
  try {
    return spaRouteSegments(fs.readFileSync(path.resolve(__dirname, 'src', 'App.tsx'), 'utf8'))
  } catch {
    return []
  }
}

const GATEWAY_PATHS_RULE = gatewayPathPattern([...VITE_OWN_SEGMENTS, ...publicFolders(), ...readSpaRouteSegments()])

export default defineConfig({
  // Client-exposed env vars carry the product's name, not the build
  // tool's. Only ALMYTY_-prefixed vars reach the bundle.
  envPrefix: 'ALMYTY_',
  plugins: [react(), devRuntimeConfig],

  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: '0.0.0.0',
    port: parseInt(process.env.PORT || '3000'),
    proxy: {
      // Same-origin API for the hosted chat app, mirroring the ingress
      // rule that routes /api on a tenant host to the API service. The
      // hosted chat client must be same-origin or the anonymous session
      // cookie lands on the wrong host and every visitor looks new on
      // every request. ALMYTY_API_TARGET overrides the port for anyone
      // whose 3000 is already taken.
      //
      // A regex key, anchored on the slash: a plain '/api' key is a prefix
      // match, so it also caught '/apis' -- the APIs page's own list call
      // -- and rewrote it to '/s', and a reload of /apis proxied the page
      // itself to the backend.
      '^/api(/|$)': {
        target: apiTarget,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
      // PostHog reverse proxy for local dev — mirrors the nginx /ingest
      // proxy that runs in production (frontend/nginx.conf). Events go to
      // the same-origin /ingest path so ad blockers can't drop them, and
      // dev forwards them on to PostHog Cloud EU. /ingest/static/* serves
      // the SDK asset bundle; /ingest/array/* is SDK remote config;
      // everything else is ingestion. Keep more-specific paths first.
      '/ingest/static': {
        target: 'https://eu-assets.i.posthog.com',
        changeOrigin: true,
        secure: true,
        rewrite: (p) => p.replace(/^\/ingest\/static/, '/static'),
      },
      '/ingest/array': {
        target: 'https://eu-assets.i.posthog.com',
        changeOrigin: true,
        secure: true,
        rewrite: (p) => p.replace(/^\/ingest\/array/, '/array'),
      },
      '/ingest': {
        target: 'https://eu.i.posthog.com',
        changeOrigin: true,
        secure: true,
        rewrite: (p) => p.replace(/^\/ingest/, ''),
      },
      // Browser redirects and callbacks must reach the API, including HTML GETs.
      '/company-signin': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/auth': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/users': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/organizations': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      // NOTE: no bypassHtmlGetRequests here — the referral attribution
      // flow navigates the BROWSER to /referrals/attribute/:code (an HTML
      // GET) and that must reach the backend so it can set the cookie.
      '/referrals': {
        target: apiTarget,
        changeOrigin: true,
      },
      // The widget preview is an HTML page the API serves (the channel page
      // frames it), so its GET must reach the API, unlike the SPA's /gateways
      // routes below. A regex key, and before '/gateways', which would win.
      '^/gateways/[^/]+/widget-preview': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/gateways': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/tools': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/apis': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/llm-providers': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/models': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/strategies': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/model-adapters': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/model-deployments': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/ee': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/connectors': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/connections': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/model-versions': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/memory': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/monitoring': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/analytics': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      // The connector's OAuth routes (/oauth/authorize, /oauth/consent-info,
      // ...). The consent page itself is the SPA's /oauth/consent, an HTML GET.
      '/oauth': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      // Enterprise surfaces. These live in backend/ee rather than
      // backend/src, which is why they had no rule for so long: the
      // dev-proxy check only walked backend/src and reported everything
      // covered while every EE screen answered index.html in local dev.
      '/rbac': { target: apiTarget, changeOrigin: true },
      '/compliance': { target: apiTarget, changeOrigin: true },
      '/approval-policies': { target: apiTarget, changeOrigin: true },
      '/approval-rules': { target: apiTarget, changeOrigin: true },
      '/audit-export': { target: apiTarget, changeOrigin: true },
      '/chargeback': { target: apiTarget, changeOrigin: true },
      '/billing': { target: apiTarget, changeOrigin: true },
      '/byo-kms': { target: apiTarget, changeOrigin: true },
      '/scim': { target: apiTarget, changeOrigin: true },
      '/sso': { target: apiTarget, changeOrigin: true },
      '/mcp': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/utcp': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/a2a': {
        target: apiTarget,
        changeOrigin: true,
      },
      '/docs': {
        target: apiTarget,
        changeOrigin: true,
      },

      // The rest of the API. Each of these is a controller prefix the
      // dashboard calls; without a rule the request reaches vite and
      // comes back as index.html, so the page fails on a page it cannot
      // parse. bypassHtmlGetRequests keeps the SPA routes that share a
      // name (/agents, /apps, /credentials) serving HTML.
      '/agents': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/approvals': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/audit-logs': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/budgets': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/channels': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/credentials': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      // Served by the credentials controller, which has no prefix of its own.
      '/access-keys': { target: apiTarget, changeOrigin: true },
      '/environments': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/external-agents': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/files': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/health': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/invites': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/kms': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/licensing': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/lifecycle': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/notifications': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/promoted-skills': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/provider-usage': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/push-wakes': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/public': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/runners': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/tool-hub': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/v1': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/versions': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/workspaces': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      '/.well-known': {
        target: apiTarget,
        changeOrigin: true,
        bypass: bypassHtmlGetRequests,
      },
      // Gateway endpoints, /<org>/<gateway>/... (see gatewayPathPattern).
      // Last: every fixed prefix above is tried first. No HTML bypass: the
      // SPA's routes are excluded from the pattern, and a gateway's browser
      // pages (the MCP sign-in at .../authorize) are the API's.
      [GATEWAY_PATHS_RULE]: {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: parseInt(process.env.PORT || '3000'),
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rolldownOptions: {
      treeshake: {
        // Tree-shake debug-level console calls out of production bundles.
        // Marking them pure tells the bundler their return values are
        // side-effect-free and can be dropped when unused (which they
        // always are: console.log/debug/info return void). This used to
        // be `esbuild.pure`, which Vite 8 no longer passes to anything,
        // so every console.log shipped.
        //
        // We deliberately keep console.warn and console.error alive so
        // the browser dev tools still surface real problems in prod.
        manualPureFunctions: ['console.log', 'console.debug', 'console.info', 'console.trace'],
      },
      output: {
        // Ensure content hashes in filenames for cache busting
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },
})
