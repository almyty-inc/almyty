import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from '@/components/ui/card'
import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { OptionList } from '@/components/ui/option-list'
import { apiGet, apiPost } from '@/lib/api'

interface ConsentInfo {
  clientName: string
  // The host of a Client ID Metadata Document client's URL. Its name is
  // self-asserted, so the host is shown next to it.
  clientHost?: string | null
  gatewayName: string
  scopes: string[]
  // RFC 9207: sent back to the client as `iss` on every outcome.
  issuer?: string
  // Connector requests only: the organizations the user can connect.
  organizations?: { id: string; name: string; slug?: string | null; role?: string | null }[]
}

// Schemes that run or read something in the browser that follows them.
// The redirect is assigned to window.location from this origin, so none of
// them is ever a redirect target, whatever the server registered.
const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'about:',
  'blob:',
  'filesystem:',
  'view-source:',
])

// Plain words for the scopes we issue: the person approving should never
// have to read a scope string. Every scope in MCP_OAUTH_SCOPES (backend
// mcp-oauth-scopes.ts) has an entry; anything else still gets a sentence
// from scopeLabel below rather than the raw string on its own.
const SCOPE_LABELS: Record<string, string> = {
  'mcp:*': 'Use everything this gateway offers: its tools, resources and prompts',
  'mcp:tools': 'Use its tools',
  'mcp:resources': 'Read its resources',
  'mcp:prompts': 'Use its prompts',
  offline_access: 'Stay connected without asking you again',
}

// The same scopes on a connector request, which reaches the organization
// picked below rather than one gateway.
const CONNECTOR_SCOPE_LABELS: Record<string, string> = {
  'mcp:*': 'Use almyty for the organization you pick',
  'mcp:tools': 'Use almyty’s tools for the organization you pick',
  'mcp:resources': 'Read resources in the organization you pick',
  'mcp:prompts': 'Use prompts in the organization you pick',
  offline_access: 'Stay connected without asking you again',
}

/**
 * The sentence shown for one scope. A scope this page has no entry for is
 * still worded (`mcp:widgets` reads "Use its widgets"), and one that is not
 * an `mcp:` scope at all reads "Access: <scope>" so it is never hidden.
 */
function scopeLabel(scope: string, connector = false): string {
  const known = (connector ? CONNECTOR_SCOPE_LABELS : SCOPE_LABELS)[scope]
  if (known) return known
  const mcp = /^mcp:([a-z0-9_-]+)$/i.exec(scope)
  if (mcp) {
    const what = mcp[1].replace(/[_-]+/g, ' ').toLowerCase()
    return connector ? `Use ${what} in the organization you pick` : `Use its ${what}`
  }
  return `Access: ${scope}`
}

/**
 * The scopes worth a line each: `mcp:*` covers every other `mcp:` scope,
 * so beside it they are left out ("Use everything this gateway offers"
 * next to "Use its tools" said the same twice). Scopes it does not cover
 * (offline_access) stay.
 */
export function shownScopes(scopes: string[]): string[] {
  const unique = Array.from(new Set(scopes))
  if (!unique.includes('mcp:*')) return unique
  return unique.filter((s) => s === 'mcp:*' || !s.startsWith('mcp:'))
}

/**
 * OAuth 2.1 consent screen for the MCP authorization-code flow.
 *
 * The backend authorize endpoint redirects an authenticated user here
 * instead of silently issuing a code. We validate the request server-side
 * (GET .../oauth-consent), show the client + requested scopes, and only
 * issue a code after the user explicitly approves (POST .../authorize).
 */
export function OAuthConsentPage() {
  const [params] = useSearchParams()

  const org = params.get('org') || ''
  const gateway = params.get('gateway') || ''
  const clientId = params.get('client_id') || ''
  const redirectUri = params.get('redirect_uri') || ''
  const scope = params.get('scope') || ''
  const state = params.get('state') || ''
  const responseType = params.get('response_type') || 'code'
  const codeChallenge = params.get('code_challenge') || ''
  const codeChallengeMethod = params.get('code_challenge_method') || ''
  // RFC 8707 resource indicator: the gateway the token is for. It has to
  // reach the code, or the token carries no audience the client asked for.
  const resource = params.get('resource') || ''

  // No org and gateway in the request: it came from the connector, the one
  // MCP URL (`/mcp`) for every organization, and the user picks which.
  const connector = !org && !gateway

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<ConsentInfo | null>(null)
  const [orgId, setOrgId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // Kept apart from `error`: a rejected approval must leave the consent UI
  // (scopes + Approve/Deny) on screen so the user can retry or deny.
  const [submitError, setSubmitError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    async function load() {
      if ((!connector && (!org || !gateway)) || !clientId || !redirectUri) {
        setError('This authorization request is missing required parameters.')
        setLoading(false)
        return
      }
      try {
        const data = await apiGet<ConsentInfo>(
          connector
            ? '/oauth/consent-info'
            : `/${encodeURIComponent(org)}/${encodeURIComponent(gateway)}/oauth-consent`,
          { params: { client_id: clientId, redirect_uri: redirectUri, scope } },
        )
        if (!cancelled) {
          setInfo(data)
          // One organization: nothing to pick.
          if (data.organizations?.length === 1) setOrgId(data.organizations[0].id)
          setLoading(false)
        }
      } catch (err: any) {
        if (cancelled) return
        const status = err?.response?.status
        if (status === 401) {
          // Not logged in — bounce through login and come straight back.
          const returnTo = window.location.pathname + window.location.search
          window.location.href = `/auth/login?returnTo=${encodeURIComponent(returnTo)}`
          return
        }
        setError(
          err?.response?.data?.error_description ||
            'This authorization request could not be validated.',
        )
        setLoading(false)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [connector, org, gateway, clientId, redirectUri, scope])

  // Build a redirect back to the client, preserving `state`. Used for both
  // the approved (code) and denied (error) outcomes. Returns false when the
  // client's redirect URI is unusable so the caller can re-enable the buttons.
  function redirectToClient(extra: Record<string, string>): boolean {
    let url: URL
    try {
      url = new URL(redirectUri)
    } catch {
      setSubmitError('The client supplied an invalid redirect URI.')
      setSubmitting(false)
      return false
    }
    // A redirect may be http(s) or a native app's private-use scheme
    // (`cursor://...`): the server only shows this page for a redirect URI
    // the client registered. Never a scheme that runs in this origin --
    // `javascript://localhost/...` parses fine and has host localhost.
    if (FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol)) {
      setSubmitError('The client supplied an invalid redirect URI.')
      setSubmitting(false)
      return false
    }
    for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v)
    if (state) url.searchParams.set('state', state)
    // RFC 9207: name the authorization server that answered, on success and
    // on denial alike, so a client talking to several can tell them apart.
    if (info?.issuer) url.searchParams.set('iss', info.issuer)
    window.location.href = url.toString()
    return true
  }

  async function approve() {
    if (connector && !orgId) {
      setSubmitError('Pick an organization first.')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const res = await apiPost<{ code: string }>(
        connector
          ? '/oauth/authorize'
          : `/${encodeURIComponent(org)}/${encodeURIComponent(gateway)}/authorize`,
        {
          response_type: responseType,
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          scope,
          state,
          ...(resource ? { resource } : {}),
          ...(connector ? { organization_id: orgId } : {}),
        },
      )
      redirectToClient({ code: res.code })
    } catch (err: any) {
      setSubmitting(false)
      // A failed approval is recoverable, so it must not land in `error`:
      // that flag hides the scopes and both buttons, which would strand the
      // user and leave the MCP client waiting on a redirect forever.
      setSubmitError(
        err?.response?.data?.error_description ||
          'Authorization failed. Please try again.',
      )
    }
  }

  function deny() {
    redirectToClient({ error: 'access_denied' })
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2 flex h-11 w-11 items-center justify-center rounded-lg bg-selection text-selection-foreground">
            <ShieldCheck className="h-6 w-6" />
          </div>
          <CardTitle>Authorize access</CardTitle>
          <CardDescription>
            {info
              ? connector
                ? `${info.clientName} wants to connect to almyty.`
                : `${info.clientName} is requesting access to ${info.gatewayName}.`
              : 'Review this authorization request.'}
            {info?.clientHost && (
              <span className="mt-1 block text-xs" data-testid="consent-client-host">
                This client described itself from <span className="font-medium text-foreground">{info.clientHost}</span>. Approve only if you recognize it.
              </span>
            )}
          </CardDescription>
        </CardHeader>

        <CardContent>
          {loading && (
            <div className="flex items-center gap-3 py-6 text-sm text-muted-foreground">
              <LoadingSpinner /> Validating request…
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {error}
            </div>
          )}

          {info && !error && (
            <div className="space-y-3">
              {/*
                A rejected approval (expired PKCE, revoked client, any 5xx) is
                recoverable: it is reported through `submitError`, never through
                the fatal `error` that gates this block and the footer below.
                Folding the two together used to strip the scope list AND both
                buttons, leaving "Please try again." with nothing to try and the
                MCP client hanging on a redirect that never carried access_denied.
              */}
              {submitError && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
                >
                  {submitError}
                </div>
              )}
              {connector && (
                <div className="space-y-2" data-testid="consent-org-picker">
                  {info.organizations && info.organizations.length > 0 ? (
                    <OptionList
                      label="Organization"
                      value={orgId}
                      onChange={setOrgId}
                      disabled={submitting}
                      testIdPrefix="consent-org"
                      options={info.organizations.map((o) => ({ value: o.id, label: o.name }))}
                    />
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      You are not a member of any organization yet.
                    </p>
                  )}
                </div>
              )}
              <p className="text-sm font-medium text-foreground">
                This will allow it to:
              </p>
              <ul className="space-y-2">
                {shownScopes(info.scopes).map((s) => (
                  <li key={s} className="flex items-start gap-2 text-sm text-muted-foreground">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                    <span>
                      {scopeLabel(s, connector)}
                      <span className="ml-1.5 font-mono text-[11px] text-muted-foreground/70">{s}</span>
                    </span>
                  </li>
                ))}
              </ul>
              {!connector && (
                <p className="pt-1 text-xs text-muted-foreground">
                  You can revoke this access at any time from your gateway settings.
                </p>
              )}
            </div>
          )}
        </CardContent>

        {info && !error && (
          <CardFooter className="flex gap-3">
            <Button variant="outline" className="flex-1" onClick={deny} disabled={submitting}>
              Deny
            </Button>
            <Button className="flex-1" onClick={approve} disabled={submitting || (connector && !orgId)}>
              {submitting ? 'Authorizing…' : submitError ? 'Try again' : 'Approve'}
            </Button>
          </CardFooter>
        )}
      </Card>
    </div>
  )
}
