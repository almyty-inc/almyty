import nextra from 'nextra'
import { redirects } from './redirects.mjs'

// Nextra 4 no longer takes a theme config here — the theme is
// applied in app/layout.tsx as a React component tree. All the
// nextra() call needs is the MDX-compilation config, or can
// even be called with no args.
const withNextra = nextra({
  // Nextra 4 search is powered by Pagefind: the `postbuild` script
  // indexes the built HTML into public/_pagefind, which the search
  // component loads at runtime. codeHighlight is for the API samples.
  codeHighlight: true,
})

export default withNextra({
  // Produce a standalone server bundle so the docs image can run
  // with `node server.js` — matches the docs-site Dockerfile.
  output: 'standalone',
  reactStrictMode: true,
  // Pages that moved, and API addresses crawlers pick out of the pages,
  // keep landing somewhere real. The list lives in redirects.mjs so the
  // link check can read it without loading Next.
  async redirects() {
    return redirects
  },
  // The Northwind help center under public/demo/northwind-help is a static
  // demo API that almyty imports by URL: articles live as .json files and are
  // served at extensionless paths, so /api/articles and /api/articles/KB-118
  // answer with application/json. It is a fixture, not a docs page: keep it
  // out of search engines and let any origin read it.
  async rewrites() {
    return {
      beforeFiles: [
        { source: '/demo/northwind-help/api/articles', destination: '/demo/northwind-help/api/articles.json' },
        { source: '/demo/northwind-help/api/articles/:id([A-Za-z0-9-]+)', destination: '/demo/northwind-help/api/articles/:id.json' },
      ],
    }
  },
  async headers() {
    return [
      {
        source: '/demo/northwind-help/:path*',
        headers: [
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          { key: 'Access-Control-Allow-Origin', value: '*' },
        ],
      },
    ]
  },
})