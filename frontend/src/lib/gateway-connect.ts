/**
 * How an outside client reaches a gateway. One place for the address and
 * the copy-paste commands, so the gateway's Integrations tab and the
 * guide never show two different commands for the same gateway.
 */

export interface ConnectableGateway {
  name?: string | null
  type?: string | null
  endpoint?: string | null
  accessScope?: string
  authConfigs?: { type: string; isActive?: boolean }[]
}

/** Lowercase a-z and 0-9 with single dashes between words, none at either end. */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * The name a client registers the gateway under (`claude mcp add <name>`,
 * the mcpServers key): the gateway's address slug when it has one, else its
 * name, both slugified. "Acme Shop - OpenAPI 3.0" becomes
 * "acme-shop-openapi-3-0".
 */
export function gatewayClientName(gateway: ConnectableGateway): string {
  const fromEndpoint = slugify(gateway.endpoint?.replace(/^\/+/, '') ?? '')
  return fromEndpoint || slugify(gateway.name ?? '') || 'gateway'
}

/** The API origin the gateway is served from. */
export function gatewayBackendUrl(): string {
  return import.meta.env.ALMYTY_API_BASE_URL || window.location.origin
}

/** `<api origin>/<org slug>/<gateway endpoint>`, the MCP JSON-RPC address. */
export function mcpEndpointFor(gateway: ConnectableGateway, orgSlug: string, backendUrl = gatewayBackendUrl()): string {
  const gwSlug = gateway.endpoint?.replace(/^\//, '') || ''
  return `${backendUrl}/${orgSlug}/${gwSlug}`
}

/** The one-line `mcp add` command a command-line assistant takes for an MCP gateway. */
export function mcpAddCommand(gateway: ConnectableGateway, orgSlug: string, backendUrl = gatewayBackendUrl()): string {
  return `claude mcp add ${gatewayClientName(gateway)} --transport http ${mcpEndpointFor(gateway, orgSlug, backendUrl)}`
}

/** The install command for a Skills gateway. The server resolves the ref by the gateway's address, so the address slug is what goes in it. */
export function skillsInstallCommand(gateway: ConnectableGateway, orgSlug: string): string {
  return `almyty skills install @${orgSlug}/${gatewaySlugOf(gateway)}`
}

/**
 * The single command a coding harness needs for this gateway, or null
 * when its protocol has no one-line install (A2A, UTCP: see the
 * gateway's Integrations tab).
 */
export function connectCommandFor(gateway: ConnectableGateway, orgSlug: string, backendUrl = gatewayBackendUrl()): string | null {
  const type = (gateway.type || 'mcp').toLowerCase()
  if (type === 'mcp') return mcpAddCommand(gateway, orgSlug, backendUrl)
  if (type === 'skills') return skillsInstallCommand(gateway, orgSlug)
  return null
}

/** Same slug the gateway detail page derives for the org. */
export function orgSlugOf(org: { slug?: string | null; name?: string | null } | null | undefined): string {
  return org?.slug || org?.name?.toLowerCase().replace(/\s+/g, '-') || 'org'
}

/** The header an MCP or UTCP gateway reads its access key from. */
export const ACCESS_KEY_HEADER = 'x-api-key'

/** Stands in for the key once it has been shown and can't be again. */
export const ACCESS_KEY_PLACEHOLDER = '<your-access-key>'

export interface ClientSnippet {
  /** Stable id, for tabs and tests. */
  id: 'terminal' | 'editor' | 'desktop' | 'mcp' | 'utcp' | 'skills'
  label: string
  /** One line: where the snippet goes. */
  hint: string
  value: string
  language: 'bash' | 'json' | 'text'
}

/** The address slug of a gateway: its endpoint without the leading slash. */
export function gatewaySlugOf(gateway: ConnectableGateway): string {
  return gateway.endpoint?.replace(/^\/+/, '') || gatewayClientName(gateway)
}

/** The protocols a tools gateway can be created for, in the order the create page offers them. */
export const GATEWAY_PROTOCOLS = ['mcp', 'utcp', 'skills'] as const
export type GatewayProtocol = (typeof GATEWAY_PROTOCOLS)[number]

/** A tools gateway (MCP, UTCP, Skills), as opposed to a channel's gateway. */
export function isToolGatewayType(type: string | undefined | null): type is GatewayProtocol {
  return (GATEWAY_PROTOCOLS as readonly string[]).includes(type ?? '')
}

/** Which client snippets each protocol serves. */
const SNIPPETS_BY_PROTOCOL: Record<GatewayProtocol, ClientSnippet['id'][]> = {
  mcp: ['terminal', 'editor', 'desktop', 'mcp'],
  utcp: ['utcp'],
  skills: ['skills'],
}

/** A Skills gateway is read by the almyty CLI, signed in as you: it has no access key. */
export function gatewayUsesAccessKey(type: string | null | undefined): boolean {
  return (type || '').toLowerCase() !== 'skills'
}

/**
 * How an MCP client is let in, by the gateway's access:
 * - `oauth`: only you, a team or the organization. The client signs in
 *   with almyty over OAuth: paste the address, and it opens the sign-in.
 * - `key`: outside, protected, with access keys: an `x-api-key` header.
 * - `signin`: outside, protected, by another method set up on the gateway.
 * - `open`: outside and open: anyone with the address.
 */
export type McpAuthKind = 'oauth' | 'key' | 'signin' | 'open'

export function mcpAuthKind(gateway: ConnectableGateway): McpAuthKind {
  const scope = gateway.accessScope
  if (scope === 'external_open') return 'open'
  const activeKey = (gateway.authConfigs ?? []).some((auth) => auth.type === 'api_key' && auth.isActive !== false)
  if (scope === 'external_protected') return activeKey ? 'key' : 'signin'
  // A gateway saved before access scopes, with keys: still the key.
  if (!scope && activeKey) return 'key'
  return 'oauth'
}

/**
 * The client snippets for one gateway: the ones its protocol serves. With
 * no key in hand (it is shown once, at creation) they carry a placeholder.
 */
export function gatewaySnippets(
  gateway: ConnectableGateway,
  orgSlug: string,
  key?: string | null,
  backendUrl = gatewayBackendUrl(),
): ClientSnippet[] {
  const type = (gateway.type || '').toLowerCase() as GatewayProtocol
  const ids = SNIPPETS_BY_PROTOCOL[type] ?? SNIPPETS_BY_PROTOCOL.mcp
  return clientSnippets(gateway, orgSlug, key, backendUrl).filter((s) => ids.includes(s.id))
}

/**
 * Every client snippet there is, one entry per client: MCP clients POST to
 * an MCP gateway's address, UTCP reads a UTCP gateway's `/manual`, and the
 * almyty CLI installs a Skills gateway's skills. `gatewaySnippets` picks the
 * ones a gateway's protocol serves. With no key in hand (it is shown once,
 * at creation) the snippets carry a placeholder instead.
 */
export function clientSnippets(
  gateway: ConnectableGateway,
  orgSlug: string,
  key?: string | null,
  backendUrl = gatewayBackendUrl(),
): ClientSnippet[] {
  const url = mcpEndpointFor(gateway, orgSlug, backendUrl)
  const name = gatewayClientName(gateway)
  const secret = key || ACCESS_KEY_PLACEHOLDER
  const usesKey = gatewayUsesAccessKey(gateway.type) && (!gateway.accessScope || gateway.accessScope === 'external_protected') && (!gateway.authConfigs || gateway.authConfigs.some(auth => auth.type === 'api_key' && auth.isActive !== false))
  const headers = usesKey ? { [ACCESS_KEY_HEADER]: secret } : undefined
  const headerArgument = usesKey ? ` --header "${ACCESS_KEY_HEADER}: ${secret}"` : ''
  const json = (value: unknown) => JSON.stringify(value, null, 2)
  // Labelled by the kind of client, never by product: the app names no
  // other product (no-product-names-in-copy.test.ts).
  return [
    {
      id: 'terminal',
      label: 'Command-line assistant',
      hint: 'Run in your terminal, for a command-line assistant that adds MCP servers with mcp add.',
      value: `claude mcp add ${name} --transport http ${url}${headerArgument}`,
      language: 'bash',
    },
    {
      id: 'editor',
      label: 'Code editor (mcp.json)',
      hint: 'Add to the mcp.json your editor reads: in the project for that project, in your home folder for all of them.',
      value: json({ mcpServers: { [name]: { url, ...(headers ? { headers } : {}) } } }),
      language: 'json',
    },
    {
      id: 'desktop',
      label: 'Desktop assistant',
      hint: "Add to your desktop assistant's MCP config file, then restart it. mcp-remote connects it to the gateway's address.",
      value: json({
        mcpServers: {
          [name]: {
            command: 'npx',
            args: ['-y', 'mcp-remote', url, ...(usesKey ? ['--header', `${ACCESS_KEY_HEADER}:\${ALMYTY_KEY}`] : [])],
            ...(usesKey ? { env: { ALMYTY_KEY: secret } } : {}),
          },
        },
      }),
      language: 'json',
    },
    {
      id: 'mcp',
      label: 'Any MCP client',
      hint: 'Any client that speaks MCP over HTTP.',
      value: `URL: ${url}${usesKey ? `\nHeader: ${ACCESS_KEY_HEADER}: ${secret}` : ''}`,
      language: 'text',
    },
    {
      id: 'utcp',
      label: 'UTCP',
      hint: `The manual lists every tool; POST to ${url}/execute to run one.`,
      value: `curl${usesKey ? ` -H "${ACCESS_KEY_HEADER}: ${secret}"` : ''} ${url}/manual`,
      language: 'bash',
    },
    {
      id: 'skills',
      label: 'Skills',
      hint: 'Installs one SKILL.md per tool into your coding agent. Sign in first with almyty login.',
      value: `almyty skills install @${orgSlug}/${gatewaySlugOf(gateway)}`,
      language: 'bash',
    },
  ]
}
