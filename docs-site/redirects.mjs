// Addresses that are not docs pages but get requested anyway, each sent to
// the page that answers it. next.config.mjs serves these; the link check
// (scripts/check-links.mjs) fails when a destination is not a real page or a
// source would hide one, since Next runs redirects before the pages.
//
// Every destination is a literal page address, never a pattern, so the check
// can prove each one exists.
export const redirects = [
  // The API reference folder has no overview page, but the sidebar links
  // the folder itself.
  { source: '/api-reference', destination: '/api-reference/authentication' },

  // Pages that moved.
  { source: '/examples/give-claude-your-api', destination: '/examples/your-api-in-a-coding-assistant' },
  { source: '/apps', destination: '/channels' },
  { source: '/apps/builds', destination: '/channels/builds' },
  { source: '/apps/distributions', destination: '/channels/builds' },
  { source: '/apps/signing', destination: '/channels/signing' },
  { source: '/connections', destination: '/credentials' },
  { source: '/connections/grants', destination: '/credentials/grants' },
  { source: '/api-reference/connections-api', destination: '/api-reference/credentials-api' },
  { source: '/models/deployments', destination: '/models/your-cloud' },
  { source: '/examples/governed-production-agent', destination: '/examples' },
  { source: '/examples/multi-model-debate', destination: '/examples' },
  { source: '/examples/promote-run-to-skill', destination: '/examples' },
  { source: '/examples/self-checking-support-agent', destination: '/examples' },

  // API routes and app screens the pages mention as code. Crawlers pick
  // these strings out of the page data and request them on the docs host;
  // send each family to the page that documents it.
  { source: '/llm-providers/:path+', destination: '/api-reference/llm-providers-api' },
  { source: '/apis/:path*', destination: '/api-reference/apis' },
  { source: '/analytics/:path+', destination: '/analytics' },
  { source: '/runners/hosted/:path*', destination: '/hosted-machines' },
  { source: '/runners/:path*', destination: '/runner' },
  { source: '/organizations/:path+', destination: '/organizations' },
].map((r) => ({ ...r, permanent: true }))
