/**
 * The SPA's client routes, mirroring `frontend/src/App.tsx` (a spec reads that
 * file and fails when the two drift). `:param` matches one path segment, a
 * trailing `/*` any depth below.
 *
 * Several of these share a root with an API controller (`/agents/:id` is both
 * a page and `GET /agents/:id`), and the two- and three-segment ones look like
 * a gateway address (`/tools/new` matches `/:orgSlug/:resourceSlug`). In the
 * split deployment the page and the API live on different origins; on one
 * origin a reload of such a page reached the controller and showed JSON. So an
 * HTML navigation to one of these paths is answered with `index.html` before
 * Nest routes it. `/auth/*` is listed child by child: the backend has its own
 * browser routes under `/auth` (the OAuth sign-in redirects), which must keep
 * reaching their controllers.
 */
export const SPA_ROUTES: string[] = [
  '/',
  '/dashboard',
  '/guide',
  '/gateways',
  '/gateways/new',
  '/gateways/:id/edit',
  '/gateways/:id',
  '/apis',
  '/apis/new',
  '/apis/new/sdk',
  '/apis/new/http',
  '/apis/new/provider/:key',
  '/apis/new/:type',
  '/apis/:id',
  '/apis/:id/edit',
  '/apis/:id/import',
  '/apis/:id/setup',
  '/tools',
  '/tools/new',
  '/tools/mcp-servers/new',
  '/tools/:id',
  '/tools/:id/publish',
  '/tool-hub',
  '/agents',
  '/agents/new',
  '/start/:templateId',
  '/agents/import',
  '/agents/:id',
  '/agents/:id/runs/:runId',
  '/agents/:id/channels/new',
  '/agents/:id/schedule',
  '/agents/:id/always-on',
  '/agents/:id/channels/settings',
  '/agents/:id/channels/visitor-data',
  '/agents/:id/channels/:channelId',
  '/agents/:id/channels/:channelId/signing/new',
  '/agents/:id/edit',
  '/runners',
  '/runners/new',
  '/runners/hosted/new',
  '/runners/hosted/:id',
  '/runners/:id',
  '/runners/:runnerId/workspaces/:id',
  '/approvals',
  '/chat',
  '/models',
  '/models/providers/new',
  '/models/providers/:id',
  '/models/hosting/:deploymentId',
  '/analytics/budgets/new',
  '/analytics/budgets/:budgetId/edit',
  '/analytics/*',
  '/memories',
  '/memories/new',
  '/memories/move',
  '/memories/moves/:id',
  '/memories/accounts/new',
  '/settings/approvals/policies/new',
  '/settings/approvals/policies/:policyId',
  '/settings/approvals/rules/new',
  '/settings/approvals/rules/:ruleId',
  '/settings/credential-rules/new',
  '/settings/credential-rules/:policyId',
  '/settings/*',
  '/credentials',
  '/credentials/new',
  '/credentials/:id',
  '/organizations',
  '/organizations/new',
  '/organizations/:id',
  '/docs',
  '/notifications',
  '/shortcuts',
  '/invite/accept',
  '/cli-login',
  '/r/:code',
  '/auth/login',
  '/auth/register',
  '/auth/verify-email',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/sso-error',
  '/oauth/consent',
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `/agents/:id` -> /^\/agents\/[^/]+\/?$/, `/settings/*` -> /^\/settings(?:\/.*)?$/ */
export function spaRouteRegExp(route: string): RegExp {
  if (route === '/') return /^\/$/;
  const wildcard = route.endsWith('/*');
  const base = wildcard ? route.slice(0, -2) : route;
  const body = base
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '[^/]+' : escapeRegExp(segment)))
    .join('/');
  return new RegExp(wildcard ? `^${body}(?:/.*)?$` : `^${body}/?$`);
}

const SPA_ROUTE_PATTERNS = SPA_ROUTES.map(spaRouteRegExp);

/** True when `path` is one of the SPA's client routes. */
export function isSpaRoute(path: string): boolean {
  return SPA_ROUTE_PATTERNS.some((pattern) => pattern.test(path));
}

/**
 * Organization slugs a new organization may not take on a single-image
 * install: a gateway lives at `/<orgSlug>/<gatewaySlug>`, so an organization
 * called `assets` (or `settings`, `tools`, ...) would put its gateways under a
 * path the frontend answers first. `assets` is the build's static directory;
 * the rest are the first segments of the SPA routes.
 */
export const RESERVED_ORG_SLUGS: ReadonlySet<string> = new Set([
  'assets',
  ...SPA_ROUTES.map((route) => route.split('/')[1]).filter(Boolean),
]);

/** True when `slug` may not be an organization slug. */
export function isReservedOrgSlug(slug: string | null | undefined): boolean {
  return !!slug && RESERVED_ORG_SLUGS.has(slug.toLowerCase());
}

/**
 * A generated slug that landed on a reserved word gets `-org` appended
 * (`Assets` -> `assets-org`). Anything else is returned unchanged.
 */
export function avoidReservedOrgSlug(slug: string): string {
  return isReservedOrgSlug(slug) ? `${slug}-org` : slug;
}

