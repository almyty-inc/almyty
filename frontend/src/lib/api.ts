import axios, { AxiosResponse, AxiosError } from 'axios'
import { isHostedChatHost } from '@/lib/tenant-host'
import { timeZoneHeaders } from '@/lib/browser-time-zone'
import {
  clearOrganizationSelection,
  isStaleOrganizationContext,
  readCurrentOrgId,
  recoverFromStaleOrganizationContext,
} from '@/store/organization-selection'
import type { ApiKeyView, ConnectApiInput, ConnectApiResult, SetApiKeyInput, SharedSignIn } from '@/types/api-connect'
import type { Agent, AgentExecution, AgentModels, AgentRun, OperationOutline } from '@/types'
import type { DeliveryOptions, SchedulePreview, ScheduleRequest, ScheduleView } from '@/lib/schedule'
import type { AgentWakeRow, AlwaysOnInput, AlwaysOnView } from '@/lib/always-on'
import type { SignupAttribution } from '@/lib/signup-attribution'

const API_BASE_URL = import.meta.env.ALMYTY_API_BASE_URL || ''

// Retry configuration
const MAX_RETRIES = 3
const RETRY_DELAY = 1000
const RETRYABLE_STATUS_CODES = [408, 429, 500, 502, 503, 504]
const RETRYABLE_ERROR_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENETUNREACH']
// Only retry methods that are safe to replay. A POST / PATCH / DELETE
// that returns a transient 500 might still have executed the
// state-changing work on the server — retrying blindly would turn a
// single user action into a double-charge / double-create / double-
// delete. Confined to HTTP methods that RFC 9110 declares idempotent.
const IDEMPOTENT_METHODS = new Set(['get', 'head', 'options', 'put', 'delete'])
// Cap an honoured Retry-After header so a broken backend can't stall the UI.
const MAX_RETRY_AFTER_MS = 30_000

/**
 * Pure retry-decision helper — extracted so unit tests can exercise
 * it without having to unmock axios (which is globally mocked in the
 * frontend test setup for component isolation).
 *
 * Decides whether a failed request should be retried given its
 * method, error code, HTTP status, and error message. The rules:
 *
 * - The HTTP method must be idempotent (RFC 9110): GET / HEAD /
 *   OPTIONS / PUT / DELETE. POST and PATCH are NEVER retried, even
 *   on transient 5xx — the state-changing work may have partially
 *   run on the server.
 * - The error must look transient: one of the retryable Node error
 *   codes, a retryable HTTP status, or the specific "socket hang up"
 *   message.
 */
export function shouldRetryRequest(params: {
  method: string | undefined
  errorCode: string | undefined
  statusCode: number | undefined
  message: string | undefined
}): boolean {
  const method = (params.method || 'get').toLowerCase()
  if (!IDEMPOTENT_METHODS.has(method)) return false

  if (params.errorCode && RETRYABLE_ERROR_CODES.includes(params.errorCode)) return true
  if (params.statusCode && RETRYABLE_STATUS_CODES.includes(params.statusCode)) return true
  if (params.message && params.message.includes('socket hang up')) return true

  return false
}

/**
 * Pure delay-computation helper for the retry interceptor. Honours
 * Retry-After (seconds or HTTP-date) with a hard cap so a buggy or
 * hostile upstream can't freeze the UI; falls back to exponential
 * backoff when no header is present.
 */
export function computeRetryDelay(
  retryAfterHeader: string | undefined,
  attempt: number,
  now: number = Date.now(),
): number {
  if (retryAfterHeader) {
    const asNumber = Number(retryAfterHeader)
    if (!Number.isNaN(asNumber) && asNumber > 0) {
      return Math.min(asNumber * 1000, MAX_RETRY_AFTER_MS)
    }
    const whenMs = Date.parse(String(retryAfterHeader))
    if (!Number.isNaN(whenMs)) {
      return Math.min(Math.max(0, whenMs - now), MAX_RETRY_AFTER_MS)
    }
  }
  return RETRY_DELAY * Math.pow(2, attempt)
}

// Guard against multiple concurrent 401 redirects
let isRedirectingToLogin = false

export const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
    // The browser's time zone: a run started here is told the date on this clock.
    ...timeZoneHeaders(),
  },
  timeout: 30000,
  withCredentials: true, // Send cookies for httpOnly JWT auth
})

/**
 * How long the browser waits for a tool run. Longer than the longest
 * timeout a tool may have (5 minutes, MAX_TOOL_TIMEOUT_MS on the server),
 * so the server's own timeout answer always arrives first.
 */
export const TOOL_RUN_CLIENT_TIMEOUT_MS = 330_000

/**
 * Base URL of the API host as configured on the axios instance.
 *
 * Used to build user-facing URLs that live on the API host (the unified
 * channel endpoint `https://<api-host>/<orgSlug>/<gatewaySlug>`, the chat
 * widget script `/gateways/:id/widget.js`). When the frontend is served
 * behind the same origin as the API (local dev proxy, single-host
 * deploys) the baseURL is empty and we fall back to the page origin.
 */
export function getApiBaseUrl(): string {
  const base = api.defaults.baseURL || ''
  if (/^https?:\/\//.test(base)) return base.replace(/\/+$/, '')
  if (typeof window !== 'undefined' && window.location?.origin) {
    const origin = window.location.origin.replace(/\/+$/, '')
    const path = base.replace(/^\/+|\/+$/g, '')
    return path ? `${origin}/${path}` : origin
  }
  return base.replace(/\/+$/, '')
}

// Auth is carried entirely by the httpOnly cookie (withCredentials: true
// above). We do NOT read a token out of localStorage anymore — that used
// to be an XSS-vulnerable fallback, any script running in the page could
// read the token and impersonate the user. The cookie is
// httpOnly+SameSite=lax and is set by the backend on login/register/
// refresh; axios sends it automatically because withCredentials is on.
api.interceptors.request.use((config) => {
  // Send the user's selected org on every request so multi-org users
  // don't get silently scoped to whichever membership happens to be
  // first. The reader lives in store/organization-selection.ts, which
  // imports nothing, because the org store imports this module and a
  // direct import back would be a cycle. It reads the persisted copy so
  // it also answers on the first request after a hard refresh.
  // Read lazily at request time (not module-load time) so we always
  // reflect the user's latest selection.
  if (!config.headers['X-Organization-Id']) {
    const orgId = readCurrentOrgId()
    if (orgId) {
      config.headers['X-Organization-Id'] = orgId
    }
  }

  // Add retry counter
  config.headers['X-Retry-Count'] = (config.headers['X-Retry-Count'] as number || 0)

  return config
})

// All backend controllers return { success: true, data: <payload>, message?: string }
// This helper extracts the payload from any API response.
// Use it in React Query: queryFn: () => apiGet('/gateways')
export function extractData<T = any>(response: AxiosResponse): T {
  const body = response.data
  if (body && typeof body === 'object' && 'data' in body) {
    return body.data as T
  }
  return body as T
}

/** What running a tool answers: the outcome, kept whole so a failed run reads as failed. */
export interface ToolRunEnvelope {
  success: boolean
  data?: unknown
  error?: string
  message?: string
  metadata?: { executionTime?: number; httpStatus?: number; url?: string; method?: string; [key: string]: unknown }
}

/** One page of a list and how many there are in all. */
export interface PageOf<T> {
  items: T[]
  /** Every item the list holds, across pages; the page's length when the response gives no pagination. */
  total: number
}

/**
 * A paged list response, `{ success, data: [...], pagination: { total } }`,
 * as its items and total. extractData keeps only `data`, so a count shown
 * from it was the page size ("20 runs" for an agent with 70).
 */
export function pageOf<T>(body: any): PageOf<T> {
  const items: T[] = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : []
  const total = Number(body?.pagination?.total)
  return { items, total: Number.isFinite(total) && total >= items.length ? total : items.length }
}

/**
 * Message for the permission-denied toast the response interceptor
 * emits. The global exception filter answers every error as
 * `{ error: { code, message, ... } }`; this used to read a flat
 * `data.message` the backend never sends, so the toast always said the
 * generic sentence and never the backend's reason -- an access policy's
 * decision.reason, a 402 entitlement refusal, a publish blocker.
 *
 * Exported as a pure function because the interceptor itself cannot be
 * exercised under the global axios mock, the same reason the retry
 * decision lives in shouldRetryRequest.
 */
export function forbiddenToastMessage(data: unknown): string {
  const body = data as any
  const message = body?.error?.message ?? body?.message
  return typeof message === 'string' && message.length > 0
    ? message
    : "You don't have permission to perform this action."
}

// Convenience: api call + extract in one step
export const apiGet = <T = any>(url: string, config?: any): Promise<T> =>
  api.get(url, config).then(extractData)
export const apiPost = <T = any>(url: string, data?: any, config?: any): Promise<T> =>
  api.post(url, data, config).then(extractData)
export const apiPatch = <T = any>(url: string, data?: any, config?: any): Promise<T> =>
  api.patch(url, data, config).then(extractData)
export const apiPut = <T = any>(url: string, data?: any, config?: any): Promise<T> =>
  api.put(url, data, config).then(extractData)
export const apiDel = <T = any>(url: string, config?: any): Promise<T> =>
  api.delete(url, config).then(extractData)

// Handle auth errors and retries
api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const config = error.config as any

    // Handle auth errors — redirect to login once, not per-request.
    //
    // Critical: skip the redirect when we're ALREADY on /auth/login (or
    // any other unauthenticated page). Otherwise the bootstrap
    // checkAuth() call → 401 → window.location.href = '/auth/login'
    // → full page reload → module re-evaluates so isRedirectingToLogin
    // resets to false → checkAuth() runs again → infinite loop
    // (~5 requests/sec, observed on staging). The guard above only
    // protects within a single page load, not across the reload it
    // causes itself.
    if (error.response?.status === 401 && !isRedirectingToLogin) {
      const path = typeof window !== 'undefined' ? window.location.pathname : ''
      const isOnAuthPage = path.startsWith('/auth/') || path === '/cli-login'
      const isTenantHost = typeof window !== 'undefined' && isHostedChatHost()
      if (isOnAuthPage || isTenantHost) {
        // Auth pages and hosted-chat tenant hosts: surface the 401.
        // A tenant host must never bounce to dashboard /auth/login.
        return Promise.reject(error)
      }
      isRedirectingToLogin = true
      // Legacy cleanup for users upgrading from a build that
      // wrote the token into localStorage. Remove any residue
      // regardless of whether it exists — removeItem is a no-op
      // for missing keys.
      localStorage.removeItem('token')
      localStorage.removeItem('user')
      localStorage.removeItem('auth-storage')
      // The organization selection belongs to the session that just
      // ended. Left behind, it is still there when the next user signs
      // in on this browser and gets stamped into their first request.
      clearOrganizationSelection()
      // Clear httpOnly cookie via backend (best-effort, don't block redirect)
      api.post('/auth/logout').catch(() => {})
      window.location.href = '/auth/login'
      return Promise.reject(error)
    }

    // Permission-denied feedback. Before this the UI would silently
    // swallow 403s on queries (no mutation onError handler fires for
    // a GET), leaving the user staring at a blank screen wondering
    // what they did wrong. Emit a window event the top-level layout
    // picks up and surfaces as a toast, carrying the backend's own
    // reason when it sent one (see forbiddenToastMessage) and the
    // generic sentence otherwise.
    // EMAIL_NOT_VERIFIED is a 403 the login page handles inline (verify-email
    // prompt + resend). Suppress the generic "no permission" toast for it so
    // the two don't fight.
    const errCode = (error.response?.data as any)?.error?.code ?? (error.response?.data as any)?.code

    // A stale X-Organization-Id is the client's own state gone bad, not a
    // dead session, and the backend now says which by answering 403
    // ORGANIZATION_CONTEXT_INVALID instead of 401. Drop the refused
    // selection and reload so the app re-derives it from the profile.
    // Handled before the generic 403 toast below: the user does not need
    // to be told they lack a permission they never asked for.
    if (isStaleOrganizationContext(error.response?.status, errCode)) {
      recoverFromStaleOrganizationContext()
      return Promise.reject(error)
    }

    if (error.response?.status === 403 && errCode !== 'EMAIL_NOT_VERIFIED') {
      const detail = {
        url: config?.url as string | undefined,
        method: (config?.method as string | undefined)?.toUpperCase(),
        message: forbiddenToastMessage(error.response.data),
      }
      // Only dispatch from a browser context — the unit tests mount
      // this module in jsdom, which has window, so this is safe.
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('almyty:api-forbidden', { detail }))
      }
    }

    // Determine if error is retryable — idempotent method + transient
    // error. Delegates to the pure helper that the unit tests exercise.
    const isRetryable = shouldRetryRequest({
      method: config?.method,
      errorCode: (error as any).code,
      statusCode: error.response?.status,
      message: error.message,
    })

    // Retry logic
    const retryCount = config?.headers?.['X-Retry-Count'] || 0
    if (config && isRetryable && retryCount < MAX_RETRIES) {
      config.headers['X-Retry-Count'] = retryCount + 1

      const retryAfterHeader =
        (error.response?.headers as any)?.['retry-after'] ??
        (error.response?.headers as any)?.['Retry-After']
      const delay = computeRetryDelay(retryAfterHeader, retryCount)
      await new Promise(resolve => setTimeout(resolve, delay))

      console.warn(`Retrying request (attempt ${retryCount + 1}/${MAX_RETRIES}):`, config.url)
      return api.request(config)
    }

    // Log error for debugging
    console.error('API Error:', {
      url: config?.url,
      status: error.response?.status,
      code: (error as any).code,
      message: error.message,
      retries: retryCount
    })

    return Promise.reject(error)
  }
)

// Auth API
export const authApi = {
  /** Creates the account and emails a confirmation link. Sets no session cookie. */
  register: (data: { email: string; password: string; firstName: string; lastName: string; organizationName: string; captchaToken?: string; attribution?: SignupAttribution }) =>
    apiPost<{ email: string; verificationRequired: boolean }>('/auth/register', data),
  
  login: (data: { email: string; password: string }) =>
    apiPost('/auth/login', data),
  
  logout: () => apiPost('/auth/logout'),

  /** Whether this address signs in through its organization's single sign-on, and where that starts. */
  discoverSso: (email: string) =>
    apiGet<{ sso: boolean; protocol?: 'saml' | 'oidc'; loginUrl?: string }>(
      `/sso/discover?email=${encodeURIComponent(email)}`,
    ),
  
  getProfile: () => apiGet('/auth/profile'),
  
  /** A changed email needs `currentPassword`; the server refuses without it. */
  updateProfile: (data: Partial<{ name: string; email: string; currentPassword: string; timezone: string | null }>) =>
    apiPatch('/auth/profile', data),
  
  changePassword: (data: { currentPassword: string; newPassword: string }) =>
    apiPatch('/auth/change-password', data),

  /**
   * Sign out every other browser and device. This browser stays signed in:
   * the server re-issues its httpOnly cookie; the body carries no token.
   */
  revokeOtherSessions: () =>
    apiPost<{ signedOut: number; expiresIn: number }>('/auth/sessions/revoke-others'),

  createApiKey: (data: { name: string; organizationId?: string; scopes?: string[]; expiresAt?: string }) =>
    apiPost('/auth/api-keys', data),

  /** Your own API keys, newest first; only the first characters of each. */
  listApiKeys: () => apiGet('/auth/api-keys'),

  /** Revoke one of your own keys; it stops working right away. */
  revokeApiKey: (keyId: string) => apiDel(`/auth/api-keys/${encodeURIComponent(keyId)}`),

  resendVerification: () => apiPost('/auth/resend-verification'),
  // Unauthenticated resend, keyed off the email — used by the login page
  // when a login attempt is refused with EMAIL_NOT_VERIFIED (no token yet
  // to reach the authenticated resend route). Enumeration-safe: the backend
  // always returns 200, so the UI shows a neutral confirmation.
  resendVerificationByEmail: (email: string) =>
    apiPost('/auth/resend-verification-email', { email }),
  /** `template`: the example the sign-up link chose, if any (a catalog id). */
  verifyEmail: (token: string) =>
    apiPost<{ template?: string | null; settings?: string | null } | null>('/auth/verify-email', { token }),

  // Enumeration-safe: the backend always returns 200 regardless of whether
  // the email maps to an account, so the UI must not reveal the outcome.
  forgotPassword: (email: string) => apiPost('/auth/forgot-password', { email }),
  resetPassword: (token: string, password: string) =>
    apiPost('/auth/reset-password', { token, password }),
}

// Notifications API
export const notificationsApi = {
  list: (params?: { unreadOnly?: boolean; page?: number; limit?: number }) =>
    apiGet('/notifications', { params }),

  markRead: (id: string) => apiPost(`/notifications/${id}/read`),

  markAllRead: () => apiPost('/notifications/read-all'),

  getPreferences: () => apiGet('/notifications/preferences'),

  updatePreferences: (matrix: Record<string, { inApp: boolean; email: boolean }>) =>
    apiPut('/notifications/preferences', { matrix }),
}

// Organizations API
export const organizationsApi = {
  getAll: () => apiGet('/organizations'),
  
  getById: (id: string) => apiGet(`/organizations/${id}`),
  
  create: (data: { name: string; description?: string }) =>
    apiPost('/organizations', data),
  
  update: (id: string, data: Partial<{ name: string; description: string; agentDefaults: any }>) =>
    apiPatch(`/organizations/${id}`, data),
  
  delete: (id: string) => apiDel(`/organizations/${id}`),
  
  getMembers: (id: string) => apiGet(`/organizations/${id}/members`),
  
  addMember: (id: string, data: { email: string; role: string }) =>
    apiPost(`/organizations/${id}/members`, data),
  
  updateMemberRole: (id: string, userId: string, data: { role: string }) =>
    apiPut(`/organizations/${id}/members/${userId}`, data),
  
  removeMember: (id: string, userId: string) =>
    apiDel(`/organizations/${id}/members/${userId}`),

  // Pending invites
  getPendingInvites: (id: string) =>
    apiGet(`/organizations/${id}/invites`),

  revokePendingInvite: (id: string, inviteId: string) =>
    apiDel(`/organizations/${id}/invites/${inviteId}`),

  // Teams
  getTeams: (id: string) => apiGet(`/organizations/${id}/teams`),
  
  createTeam: (id: string, data: { name: string; description?: string }) =>
    apiPost(`/organizations/${id}/teams`, data),
    
  updateTeam: (id: string, teamId: string, data: { name: string; description?: string }) =>
    apiPut(`/organizations/${id}/teams/${teamId}`, data),

  deleteTeam: (id: string, teamId: string) =>
    apiDel(`/organizations/${id}/teams/${teamId}`),
    
  addTeamMember: (orgId: string, teamId: string, data: { userId: string; role?: string }) =>
    apiPost(`/organizations/${orgId}/teams/${teamId}/members`, data),

  updateTeamMemberRole: (orgId: string, teamId: string, userId: string, data: { role: string }) =>
    apiPut(`/organizations/${orgId}/teams/${teamId}/members/${userId}`, data),
    
  removeTeamMember: (orgId: string, teamId: string, userId: string) =>
    apiDel(`/organizations/${orgId}/teams/${teamId}/members/${userId}`),

  // Data retention
  getRetention: (id: string) => apiGet(`/organizations/${id}/retention`),

  updateRetention: (
    id: string,
    data: Partial<{
      enabled: boolean
      agentRunsDays: number | null
      conversationsDays: number | null
      requestLogsDays: number | null
      usageMetricsDays: number | null
      auditLogDays: number | null
      toolExecutionsDays: number | null
      notificationsDays: number | null
      runnerUsageDays: number | null
    }>,
  ) => apiPut(`/organizations/${id}/retention`, data),
}

// Hosted subscription billing (P6). Admin-only; drives the Stripe checkout /
// portal handoff and reflects the org's plan/seat/dunning state.
export const billingApi = {
  getStatus: (orgId: string) => apiGet(`/billing/${orgId}`),

  getInvoices: (orgId: string) => apiGet(`/billing/${orgId}/invoices`),

  createCheckout: (
    orgId: string,
    data: { plan: string; seats?: number; interval?: 'month' | 'year' },
  ) => apiPost<{ url: string }>(`/billing/${orgId}/checkout`, data),

  createPortal: (orgId: string) =>
    apiPost<{ url: string }>(`/billing/${orgId}/portal`, {}),
}

// Gateways API
export const gatewaysApi = {
  getAll: (params?: { kind?: string; agentId?: string }) => {
    const qs = params ? '?' + new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null) as [string, string][]
    ).toString() : ''
    return apiGet(`/gateways${qs}`)
  },

  getById: (id: string) => apiGet(`/gateways/${id}`),

  create: (data: any) => apiPost('/gateways', data),

  update: (id: string, data: any) => apiPatch(`/gateways/${id}`, data),

  delete: (id: string) => apiDel(`/gateways/${id}`),

  // Hosted chat custom domain: claim, publish the TXT record, verify.
  // Served only once verified; see CustomDomainService on the backend.
  getCustomDomain: (id: string) => apiGet(`/gateways/${id}/custom-domain`),
  setCustomDomain: (id: string, hostname: string) => apiPut(`/gateways/${id}/custom-domain`, { hostname }),
  verifyCustomDomain: (id: string) => apiPost(`/gateways/${id}/custom-domain/verify`),
  removeCustomDomain: (id: string) => apiDel(`/gateways/${id}/custom-domain`),
  getVisitorOAuth: (id: string) => apiGet(`/gateways/${id}/visitor-oauth`),
  setVisitorOAuth: (id: string, body: Record<string, unknown>) => apiPut(`/gateways/${id}/visitor-oauth`, body),
  removeVisitorOAuth: (id: string) => apiDel(`/gateways/${id}/visitor-oauth`),
  // What to register at the org's IdP for hosted-chat SSO visitor sign-in (EE).
  getHostedChatSso: (id: string) => apiGet(`/gateways/${id}/hosted-chat-sso`),

  // Tool association endpoints
  getTools: (id: string) => apiGet(`/gateways/${id}/tools`),

  assignTool: (gatewayId: string, toolId: string) =>
    apiPost(`/gateways/${gatewayId}/tools`, { toolId }),

  removeTool: (gatewayId: string, toolId: string) =>
    apiDel(`/gateways/${gatewayId}/tools/${toolId}`),

  bulkAssignTools: (gatewayId: string, toolIds: string[]) =>
    apiPost(`/gateways/${gatewayId}/tools/bulk`, { toolIds }),

  removeAllTools: (gatewayId: string) =>
    apiDel(`/gateways/${gatewayId}/tools`),

  updateToolConfig: (gatewayId: string, gatewayToolId: string, data: any) =>
    apiPatch(`/gateways/${gatewayId}/tools/${gatewayToolId}`, data),

  // Gateway operations
  activate: (id: string) => apiPost(`/gateways/${id}/activate`),

  deactivate: (id: string) => apiPost(`/gateways/${id}/deactivate`),

  // Multi-workspace channel installations (e.g. Slack OAuth installs)
  getInstallations: (id: string) => apiGet(`/gateways/${id}/installations`),

  revokeInstallation: (gatewayId: string, installationId: string) =>
    apiPost(`/gateways/${gatewayId}/installations/${installationId}/revoke`),

  // Auth configuration
  getAuthConfigs: (gatewayId: string) => apiGet(`/gateways/${gatewayId}/auth`),
  createAuthConfig: (gatewayId: string, data: any) => apiPost(`/gateways/${gatewayId}/auth`, data),
  updateAuthConfig: (gatewayId: string, authId: string, data: any) => apiPatch(`/gateways/${gatewayId}/auth/${authId}`, data),
  getCompanySignInMetadata: (gatewayId: string) => apiGet(`/gateways/${gatewayId}/auth/company-signin-metadata`),

  // API key management
  generateApiKey: (gatewayId: string, data: { name: string; scopes?: string[]; expiresAt?: string }) =>
    apiPost(`/gateways/${gatewayId}/auth/api-keys`, data),
  listApiKeys: (gatewayId: string) => apiGet(`/gateways/${gatewayId}/auth/api-keys`),
  revokeApiKey: (gatewayId: string, keyId: string) => apiDel(`/gateways/${gatewayId}/auth/api-keys/${keyId}`),

  // Export formats
  getSkills: (id: string) => apiGet(`/gateways/${id}/skills`),

  // Channel events log (per-gateway observability surface)
  listEvents: (gatewayId: string, limit?: number) =>
    apiGet(`/gateways/${gatewayId}/events${limit ? `?limit=${limit}` : ''}`),
}

// External Agents API
export const externalAgentsApi = {
  preview: (url: string) => apiPost('/external-agents/preview', { url }),
  getAll: () => apiGet('/external-agents'),
  create: (data: any) => apiPost('/external-agents', data),
}

// APIs API
export const apisApi = {
  getAll: () => apiGet('/apis'),
  
  getById: (id: string) => apiGet(`/apis/${id}`),
  
  update: (id: string, data: any) => apiPut(`/apis/${id}`, data),
  
  delete: (id: string) => apiDel(`/apis/${id}`),
  
  importSchema: (id: string, data: {
    schemaContent?: string;
    schemaUrl?: string;
    description?: string;
    generateTools?: boolean;
  }, file?: File) => {
    if (file) {
      const formData = new FormData()
      formData.append('schema', file)
      if (data.description) formData.append('description', data.description)
      if (data.generateTools !== undefined) formData.append('generateTools', data.generateTools.toString())
      return apiPost(`/apis/${id}/import-schema`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      })
    } else {
      return apiPost(`/apis/${id}/import-schema`, data)
    }
  },

  getImportStatus: (id: string, jobId: string) => apiGet(`/apis/${id}/import-status/${jobId}`),

  async pollImportStatus(id: string, jobId: string, maxAttempts = 120, intervalMs = 2000): Promise<any> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const statusData = await apisApi.getImportStatus(id, jobId)
      const status = statusData?.status

      if (status === 'completed') {
        return statusData
      } else if (status === 'failed') {
        throw new Error(statusData?.error || 'Import failed')
      }

      // Still processing, wait and retry
      await new Promise(resolve => setTimeout(resolve, intervalMs))
    }

    throw new Error('Import timeout - job did not complete in time')
  },
  
  generateTools: (id: string) => apiPost(`/apis/${id}/generate-tools`),
  
  testConnection: (id: string) => apiPost(`/apis/${id}/test-connection`),
  
  getOperations: (id: string) => apiGet(`/apis/${id}/operations`),

  /** Every operation in outline, and how many one description may make tools from. */
  getOperationOutline: (id: string): Promise<{ operations: OperationOutline[]; limit: number }> =>
    apiGet(`/apis/${id}/operations/outline`),

  /** Make tools from these operations only; poll the returned job like an import. */
  selectOperations: (id: string, operationIds: string[]): Promise<{ jobId: string; selected: number }> =>
    apiPost(`/apis/${id}/operations/selection`, { operationIds }),

  /** Make the tool of one operation, or remake it in place (it keeps its id). */
  makeOperationTool: (id: string, operationId: string): Promise<{ toolId: string; toolName: string }> =>
    apiPost(`/apis/${id}/operations/${operationId}/tool`),
  
  getSchemas: (id: string) => apiGet(`/apis/${id}/schemas`),

  getParsedSchema: (id: string, schemaId: string) =>
    apiGet(`/apis/${id}/schemas/${schemaId}/parsed`),

  createSdkApi: (data: any) => apiPost('/apis/sdk', data),
  /** An API without a description: a base URL, with tools added by hand. */
  createHttpApi: (data: {
    name: string
    baseUrl: string
    description?: string
    authentication?: { type: string; config?: Record<string, unknown> }
    visibility?: 'org' | 'team' | 'private'
    teamId?: string | null
  }) => apiPost('/apis/http', data),
  getSdkMaps: (apiId: string) => apiGet(`/apis/${apiId}/sdk-maps`),
  /** Install an SDK API's packages and read what they offer again (a background job). */
  analyseSdk: (apiId: string) => apiPost(`/apis/${apiId}/analyse-sdk`, {}),

  // Connect an API from its description in one call: a link, a file or
  // pasted text. The response says what was found and what is still needed.
  connect: (data: ConnectApiInput, file?: File): Promise<ConnectApiResult> => {
    if (file) {
      const formData = new FormData()
      formData.append('schema', file)
      for (const [key, value] of Object.entries(data)) {
        if (value !== undefined && value !== null && value !== '') formData.append(key, String(value))
      }
      return apiPost('/apis/import', formData, { headers: { 'Content-Type': 'multipart/form-data' } })
    }
    return apiPost('/apis/import', data)
  },

  // The API's one key: how it is sent and where it comes from. Never the secret.
  getKey: (apiId: string): Promise<ApiKeyView> => apiGet(`/apis/${apiId}/key`),
  setKey: (apiId: string, data: SetApiKeyInput): Promise<ApiKeyView> => apiPut(`/apis/${apiId}/key`, data),
  removeKey: (apiId: string): Promise<ApiKeyView> => apiDel(`/apis/${apiId}/key`),
  /** Existing sign-ins with this API's provider, and which of its scopes each already holds. */
  sharedSignIns: (apiId: string): Promise<SharedSignIn[]> => apiGet(`/apis/${apiId}/key/sign-ins`),
  /** Use an existing sign-in: saved at once when it covers the API, else the consent address that adds the missing access to it. */
  useSharedSignIn: (
    apiId: string,
    credentialId: string,
    data: { scopes?: string[]; returnTo?: string },
  ): Promise<{ key: ApiKeyView | null; authorizationUrl: string | null }> =>
    apiPost(`/apis/${apiId}/key/sign-ins/${encodeURIComponent(credentialId)}`, data),
}

// Tools API. The server pages tool lists at 100; a picker reads up to 50 pages.
const TOOLS_PAGE = 100
const TOOLS_MAX_PAGES = 50
export const toolsApi = {
  /**
   * With params: that one page. Without: every tool, for the pickers (an
   * agent's Tools and APIs, a gateway, a tool step). The server answers at
   * most 100 a page, so one request left an organization with Gmail (79
   * tools) and Google Calendar (37) showing 7 of Calendar's.
   */
  getAll: async (organizationId?: string, params?: { limit?: number; page?: number; search?: string; apiId?: string }) => {
    const url = organizationId ? `/organizations/${organizationId}/tools` : '/tools'
    if (params) return apiGet(url, { params })
    const first: any = await apiGet(url, { params: { limit: TOOLS_PAGE, page: 1 } })
    const pages = Math.min(Number(first?.totalPages) || 1, TOOLS_MAX_PAGES)
    if (Array.isArray(first) || pages <= 1) return first
    const rest: any[] = await Promise.all(
      Array.from({ length: pages - 1 }, (_, i) => apiGet(url, { params: { limit: TOOLS_PAGE, page: i + 2 } })),
    )
    const tools = [...(first.tools ?? []), ...rest.flatMap((r) => r?.tools ?? [])]
    return { ...first, tools, page: 1, limit: tools.length, totalPages: 1 }
  },
  
  getById: (id: string, organizationId: string) => apiGet(`/organizations/${organizationId}/tools/${id}`),
  
  create: (data: any, organizationId?: string) => {
    if (organizationId) {
      return apiPost(`/organizations/${organizationId}/tools`, data)
    }
    return apiPost('/tools', data)
  },

  delete: (id: string, organizationId?: string) => {
    const orgId = organizationId || readCurrentOrgId()
    if (!orgId) {
      return Promise.reject(new Error('No organization context. Pick an org before deleting tools.'))
    }
    return apiDel(`/organizations/${orgId}/tools/${id}`)
  },
  
  activate: (id: string, organizationId: string) => apiPost(`/organizations/${organizationId}/tools/${id}/activate`),
  deactivate: (id: string, organizationId: string) => apiPost(`/organizations/${organizationId}/tools/${id}/deactivate`),

  update: (id: string, data: Record<string, any>, organizationId: string) => apiPut(`/organizations/${organizationId}/tools/${id}`, data),

  // The whole envelope, not extractData: a run whose upstream answered 4xx
  // comes back as 200 { success: false, data: <upstream body>, error }, and
  // extractData would keep only the upstream body, so the caller could not
  // tell it failed.
  //
  // The server bounds a run by the tool's own timeout (30 s by default, up
  // to 5 minutes). The client-wide 30 s gave up at the same moment the
  // server's default deadline fired, so a slow or unreachable upstream
  // showed as a network timeout instead of the server's answer.
  execute: (id: string, data: any, organizationId: string): Promise<ToolRunEnvelope> =>
    api.post(`/organizations/${organizationId}/tools/${id}/execute`, data, { timeout: TOOL_RUN_CLIENT_TIMEOUT_MS }).then((r) => r.data),

  // Export formats
  getSkill: (id: string, organizationId: string) => apiGet(`/organizations/${organizationId}/tools/${id}/skill`),
}

// MCP Sources API (external MCP servers as tool sources)
export const mcpSourcesApi = {
  getAll: (organizationId: string) => apiGet(`/organizations/${organizationId}/mcp-sources`),

  create: (
    organizationId: string,
    data: {
      name: string
      url: string
      description?: string
      /** A pasted bearer token; becomes a credential row the source manages. */
      bearerToken?: string
      /** Pasted custom headers; same, as one custom-type row. */
      headers?: Record<string, string>
      /** An existing connection of kind mcp; used instead of a pasted secret. */
      credentialId?: string
    },
  ) =>
    apiPost(`/organizations/${organizationId}/mcp-sources`, data),

  /**
   * Whether the server wants a sign-in (OAuth), a token, or nothing, asked
   * before it is added. Saves nothing.
   */
  checkAuth: (organizationId: string, url: string): Promise<{ auth: 'sign_in' | 'token' | 'none' | 'unknown' }> =>
    apiPost(`/organizations/${organizationId}/mcp-sources/auth-check`, { url }),

  sync: (organizationId: string, id: string) =>
    apiPost(`/organizations/${organizationId}/mcp-sources/${id}/sync`),

  delete: (organizationId: string, id: string) =>
    apiDel(`/organizations/${organizationId}/mcp-sources/${id}`),
}

// LLM Providers API
export const llmProvidersApi = {
  getAll: () => apiGet('/llm-providers'),
  
  getById: (id: string) => apiGet(`/llm-providers/${id}`),

  /**
   * Save a provider only if its key works: checks the key, lists the
   * models and returns them with the provider. A refused key is a 400 with
   * { error: 'KEY_REJECTED' | 'CHECK_FAILED' | 'INVALID_CONFIGURATION',
   * message, detail?, keyUrl? } and nothing is saved.
   */
  connect: (data: any) => apiPost('/llm-providers/connect', data),

  /** Every provider type with what it offers, including `listsModels` (false: a model must be named). */
  providerTypes: () => apiGet('/llm-providers/provider-types'),
  
  update: (id: string, data: any) => apiPatch(`/llm-providers/${id}`, data),
  
  delete: (id: string) => apiDel(`/llm-providers/${id}`),

  /** The agents whose model runs on this connection: the ones the caller can see by name, the rest as a count. */
  agents: (id: string) => apiGet<{ agents: Array<{ id: string; name: string }>; others: number }>(`/llm-providers/${id}/agents`),
  
  test: (id: string) => apiPost(`/llm-providers/${id}/test`),
  
  chat: (id: string, data: any) => apiPost(`/llm-providers/${id}/chat`, data),
}

// Analytics / Monitoring API
export const analyticsApi = {
  getOverview: () => apiGet('/analytics/overview'),
  getRequestLogs: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : ''
    return apiGet(`/analytics/requests${qs}`)
  },
  getToolUsage: (timeframe = '7d') => apiGet(`/analytics/tool-usage?timeframe=${timeframe}`),
  /** Scripts agents ran in code mode, and the sandbox CPU they used. */
  getScriptUsage: (timeframe = '7d') => apiGet(`/analytics/script-usage?timeframe=${timeframe}`),
  getGatewayUsage: (timeframe = '7d') => apiGet(`/analytics/gateway-usage?timeframe=${timeframe}`),
  getLlmUsage: (timeframe = '7d') => apiGet(`/analytics/llm-usage?timeframe=${timeframe}`),
  getTimeline: (timeframe = '24h', granularity = 'hour') =>
    apiGet(`/analytics/timeline?timeframe=${timeframe}&granularity=${granularity}`),
  getAuditSummary: () => apiGet('/analytics/audit-summary'),
  exportData: (format: string, type: string, from?: string, to?: string) => {
    const params = new URLSearchParams({ format, type })
    if (from) params.set('from', from)
    if (to) params.set('to', to)
    return apiGet(`/analytics/export?${params.toString()}`, { responseType: 'blob' as any })
  },
}

// Cost governance API (spend visibility + budgets)
export const budgetsApi = {
  getSpend: (period: 'day' | 'month' = 'month', granularity = 'day') =>
    apiGet(`/budgets/spend?period=${period}&granularity=${granularity}`),
  getAlerts: (limit = 100) => apiGet(`/budgets/alerts?limit=${limit}`),
  list: () => apiGet('/budgets'),
  create: (data: any) => apiPost('/budgets', data),
  update: (id: string, data: any) => apiPatch(`/budgets/${id}`, data),
  delete: (id: string) => apiDel(`/budgets/${id}`),
}

// Provider usage / cost reconciliation API (P7 — provider-actual vs our estimate)
export const providerUsageApi = {
  getReconciliation: (period: 'day' | 'month' = 'month') =>
    apiGet(`/provider-usage/reconciliation?period=${period}`),
  sync: (data: { from?: string; to?: string; providerId?: string } = {}) =>
    apiPost('/provider-usage/sync', data),
}

// SSO / SCIM API (EE — gated by the `sso` entitlement)
export const ssoApi = {
  getConfig: () => apiGet('/sso/settings'),
  saveConfig: (data: any) => apiPut('/sso/settings', data),
  rotateScimToken: () => apiPost('/sso/settings/scim-token'),
  // Email domains the organization has proven with a DNS TXT record; SSO
  // creates accounts only for addresses on a verified one.
  listDomains: () => apiGet('/sso/settings/domains'),
  addDomain: (domain: string) => apiPost('/sso/settings/domains', { domain }),
  verifyDomain: (id: string) => apiPost(`/sso/settings/domains/${id}/verify`),
  removeDomain: (id: string) => apiDel(`/sso/settings/domains/${id}`),
}

// Advanced RBAC API (EE — gated by the `advanced_rbac` entitlement).
// Custom org roles, their user assignments, effective-permission resolution,
// and ABAC policies. Mirrors backend/ee/modules/rbac/rbac.controller.ts.
export interface CustomRole {
  id: string
  organizationId: string
  name: string
  description: string | null
  permissions: string[]
  active: boolean
  createdAt: string
  updatedAt: string
}

export interface CustomRoleAssignment {
  id: string
  organizationId: string
  userId: string
  customRoleId: string
  assignedBy: string | null
  createdAt: string
}

export type AbacEffect = 'allow' | 'deny'

export interface AbacCondition {
  attr: string
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin' | 'contains'
  value: unknown
}

export interface AbacPolicy {
  id: string
  organizationId: string
  name: string
  description: string | null
  effect: AbacEffect
  action: string
  conditions: AbacCondition[]
  priority: number
  active: boolean
  createdAt: string
  updatedAt: string
}

export interface CreateRolePayload {
  name: string
  description?: string
  permissions?: string[]
}

export interface UpdateRolePayload {
  name?: string
  description?: string
  permissions?: string[]
  active?: boolean
}

export interface CreatePolicyPayload {
  name: string
  description?: string
  effect?: AbacEffect
  action?: string
  conditions?: AbacCondition[]
  priority?: number
}

export const rbacApi = {
  // Custom roles
  /** The permissions a custom role can grant, each with what it unlocks; nothing else gates a route. */
  listPermissions: () => apiGet<Array<{ permission: string; description: string }>>('/rbac/permissions'),
  listRoles: () => apiGet<CustomRole[]>('/rbac/roles'),
  createRole: (data: CreateRolePayload) => apiPost<CustomRole>('/rbac/roles', data),
  updateRole: (id: string, data: UpdateRolePayload) =>
    apiPatch<CustomRole>(`/rbac/roles/${id}`, data),
  deleteRole: (id: string) => apiDel(`/rbac/roles/${id}`),
  // Assignments
  assignUser: (roleId: string, userId: string) =>
    apiPost<CustomRoleAssignment>(`/rbac/roles/${roleId}/assignments`, { userId }),
  // Effective permissions for a user
  getUserPermissions: (userId: string) =>
    apiGet<string[]>(`/rbac/users/${userId}/permissions`),
  // ABAC policies
  listPolicies: () => apiGet<AbacPolicy[]>('/rbac/policies'),
  createPolicy: (data: CreatePolicyPayload) => apiPost<AbacPolicy>('/rbac/policies', data),
  deletePolicy: (id: string) => apiDel(`/rbac/policies/${id}`),
}

/** A built-in plugin the compliance pack can enforce org-wide. */
export type EnforceablePlugin = 'pii-filter' | 'security-scanner'

/** Security-scanner severity floor at/above which a request is blocked. */
export type ComplianceSeverity = 'low' | 'medium' | 'high' | 'critical'

/** The effective enforced org policy returned by GET /compliance/policy. */
export interface EffectiveCompliancePolicy {
  organizationId: string
  configured: boolean
  enforcedPlugins: EnforceablePlugin[]
  securityThreshold: ComplianceSeverity
  blockOnViolation: boolean
  piiCategories: string[]
}

/** Payload for PUT /compliance/policy — every field optional (partial upsert). */
export interface UpdateCompliancePolicyInput {
  enforcedPlugins?: EnforceablePlugin[]
  securityThreshold?: ComplianceSeverity
  blockOnViolation?: boolean
  piiCategories?: string[]
}

/** The compliance report returned by GET /compliance/report. */
export interface ComplianceReport {
  organizationId: string
  window: { from: string; to: string }
  policy: EffectiveCompliancePolicy
  enforcedControls: Array<{
    plugin: EnforceablePlugin
    enforced: boolean
    settings: Record<string, any>
  }>
  activity: {
    totalEvents: number
    byAction: Record<string, number>
    scannableEvents: number
    credentialAccessEvents: number
  }
  postureScore: number
}

// Compliance Pack API (EE — gated by the `compliance_pack` entitlement)
export const complianceApi = {
  getPolicy: () => apiGet<EffectiveCompliancePolicy>('/compliance/policy'),
  updatePolicy: (data: UpdateCompliancePolicyInput) =>
    apiPut<EffectiveCompliancePolicy>('/compliance/policy', data),
  getReport: (params?: { from?: string; to?: string }) =>
    apiGet<ComplianceReport>('/compliance/report', { params }),
}

// Agents API
export const agentsApi = {
  getApiAccess: (id: string) => apiGet(`/agents/${id}/api-access`),
  setApiAccess: (id: string, body: { accessScope: string; accessTeamId: string | null }) => apiPost(`/agents/${id}/api-access`, body),
  getAll: () => apiGet('/agents'),
  /** The agents that have every tool of an API ("All tools"), so new tools on it reach them too. */
  listWithAllToolsOf: (apiId: string) => apiGet('/agents', { params: { allToolsOfApi: apiId, limit: 100 } }),
  getById: (id: string) => apiGet(`/agents/${id}`),
  create: (data: any, _organizationId?: string) => apiPost('/agents', data),
  update: (id: string, data: any) => apiPatch(`/agents/${id}`, data),
  delete: (id: string) => apiDel(`/agents/${id}`),
  activate: (id: string) => apiPost(`/agents/${id}/activate`),
  deactivate: (id: string) => apiPost(`/agents/${id}/deactivate`),
  duplicate: (id: string) => apiPost(`/agents/${id}/duplicate`),
  // `metadata.source` says where the run was started from (`try_it` for the agent page's Try it), for the run page's "Started from".
  /** `attachments`: ids from filesApi.upload, sent with the input (Try it's paperclip). */
  invoke: (id: string, input: any, options?: any, metadata?: { source?: string }, attachments?: string[]) =>
    apiPost(`/agents/${id}/invoke`, { input, options, ...(metadata ? { metadata } : {}), ...(attachments?.length ? { attachments } : {}) }),
  getExecutions: (id: string, params?: any) => apiGet(`/agents/${id}/executions`, { params }),
  // Templates
  getTemplates: () => apiGet('/agents/templates'),
  /** Your own draft from a catalog template (a "Build this" link); `models` among your own connections. */
  createFromTemplate: (templateId: string, models?: AgentModels, settings?: Record<string, number>, handoff?: string | null) =>
    apiPost<Agent>('/agents/from-template', {
      templateId,
      ...(models ? { models } : {}),
      ...(settings && Object.keys(settings).length ? { settings } : {}),
      ...(handoff ? { handoff } : {}),
    }),
  // Versioning
  getVersions: (id: string) => apiGet(`/agents/${id}/versions`),
  rollback: (id: string, versionIndex: number) => apiPost(`/agents/${id}/versions/${versionIndex}/rollback`),
  // Import / Export
  exportAgent: (id: string) => apiGet(`/agents/${id}/export`),
  exportTechnicalDocumentation: (id: string) =>
    apiGet<string>(`/agents/${id}/technical-documentation`, {
      params: { format: 'markdown' },
      responseType: 'text',
    }),
  importAgent: (data: any) => apiPost('/agents/import', data),
  // Audit log
  getAuditLog: (id: string) => apiGet(`/agents/${id}/audit-log`),
  // Scheduling (lib/schedule.ts has the shapes)
  getSchedule: (id: string) => apiGet<ScheduleView>(`/agents/${id}/schedule`),
  schedule: (id: string, body: ScheduleRequest) => apiPost(`/agents/${id}/schedule`, body),
  previewSchedule: (id: string, body: ScheduleRequest) => apiPost<SchedulePreview>(`/agents/${id}/schedule/preview`, body),
  scheduleDestinations: (id: string) => apiGet<DeliveryOptions>(`/agents/${id}/schedule/destinations`),
  unschedule: (id: string) => apiDel(`/agents/${id}/schedule`),
  // Always on (lib/always-on.ts has the shapes)
  getAlwaysOn: (id: string) => apiGet<AlwaysOnView>(`/agents/${id}/always-on`),
  setAlwaysOn: (id: string, body: AlwaysOnInput) => apiPatch<AlwaysOnView>(`/agents/${id}/always-on`, body),
  wakeNow: (id: string) => apiPost(`/agents/${id}/always-on/wake`, {}),
  listWakes: (id: string, limit = 20) => apiGet<AgentWakeRow[]>(`/agents/${id}/always-on/wakes`, { params: { limit } }),
  // Runs (autonomous mode)
  listRuns: (id: string, params?: any) => apiGet(`/agents/${id}/runs`, { params }),
  /** One page of runs with its pagination: `total` is every run of the agent, not the page size. */
  listRunsPage: (id: string, params?: any): Promise<PageOf<AgentRun>> =>
    api.get(`/agents/${id}/runs`, { params }).then((r) => pageOf<AgentRun>(r.data)),
  /** One page of workflow runs with its pagination. */
  getExecutionsPage: (id: string, params?: any): Promise<PageOf<AgentExecution>> =>
    api.get(`/agents/${id}/executions`, { params }).then((r) => pageOf<AgentExecution>(r.data)),
  getRun: (id: string, runId: string) => apiGet(`/agents/${id}/runs/${runId}`),
  /** Answer a run that waits for someone; the run resumes. */
  sendRunInput: (id: string, runId: string, input: string) => apiPost(`/agents/${id}/runs/${runId}/input`, { input }),
  /** Delete one finished run (its steps and tool calls go with it). */
  deleteRun: (id: string, runId: string) => apiDel(`/agents/${id}/runs/${runId}`),
}

// Promoted Skills API (run -> skill)
export const promotedSkillsApi = {
  promote: (body: { runId: string; name?: string; description?: string; distill?: { providerId: string; model?: string } }) =>
    apiPost('/promoted-skills', body),
  list: () => apiGet('/promoted-skills'),
  remove: (id: string) => apiDel(`/promoted-skills/${id}`),
  replay: (id: string, input?: any) => apiPost(`/promoted-skills/${id}/replay`, { input }),
}

// Referrals API — attribution endpoint is public; the rest is caller-scoped
export const referralsApi = {
  getCode: () => apiGet<{ code: string; link: string }>('/referrals/code'),
  getStats: () =>
    apiGet<{
      invited: number
      qualified: number
      rewarded: number
      pendingReview: number
      totalRewardDays: number
      accruedRewardDays: number
    }>('/referrals/stats'),
  list: () =>
    apiGet<
      Array<{
        id: string
        status: 'pending' | 'qualified' | 'rewarded' | 'pending_review'
        rewardDays: number
        qualifiedAt: string | null
        rewardedAt: string | null
        createdAt: string
      }>
    >('/referrals'),
  attribute: (code: string) =>
    apiGet(`/referrals/attribute/${encodeURIComponent(code)}?format=json`),
}

// Agent Constraints API (failure memory)
export const agentConstraintsApi = {
  list: (agentId: string) => apiGet(`/agents/${agentId}/constraints`),
  add: (agentId: string, rule: string) => apiPost(`/agents/${agentId}/constraints`, { rule }),
  setActive: (agentId: string, id: string, active: boolean) =>
    apiPatch(`/agents/${agentId}/constraints/${id}`, { active }),
  remove: (agentId: string, id: string) => apiDel(`/agents/${agentId}/constraints/${id}`),
}


// Runners API (cluster 5)
export interface RunnerSetupInput {
  name: string
  labels?: Record<string, string>
  visibility?: 'private' | 'team' | 'org'
  teamId?: string | null
}

export const runnersApi = {
  getAll: () => apiGet('/runners'),
  getById: (id: string) => apiGet(`/runners/${id}`),
  update: (id: string, data: Partial<RunnerSetupInput>) => apiPatch(`/runners/${id}`, data),
  unregister: (id: string) => apiDel(`/runners/${id}`),
}

// Workspaces API (cluster 5)
export const workspacesApi = {
  getAll: () => apiGet('/workspaces'),
  getById: (id: string) => apiGet(`/workspaces/${id}`),
  release: (id: string) => apiDel(`/workspaces/${id}`),
}

// The list keeps its whole body: next to the rows it says whether hosted
// machines are switched on for this server (`enabled`) and what a form may offer (`settings`).
// machines are switched on for this server (`enabled`).
export const environmentsApi = {
  list: () => api.get('/environments').then((r) => r.data as { data: any[]; enabled?: boolean; settings?: unknown }),
  getById: (id: string) => apiGet(`/environments/${id}`),
  create: (data: Record<string, unknown>) => apiPost('/environments', data),
  update: (id: string, data: Record<string, unknown>) => apiPatch(`/environments/${id}`, data),
  remove: (id: string) => apiDel(`/environments/${id}`),
  workspaces: (id: string) => apiGet(`/environments/${id}/workspaces`),
  runs: (id: string, limit?: number) => apiGet(`/environments/${id}/runs`, limit ? { params: { limit } } : undefined),
  usage: () => apiGet('/environments/usage'),
  capacity: () => apiGet('/environments/capacity'),
  /** The organization's own lower hosted limits, the whole set: null follows the plan. Owners and admins. */
  setLimits: (limits: { maxConcurrentRunners: number | null; maxWorkspaces: number | null; monthlyCeilingUsd: number | null }) =>
    apiPut('/environments/capacity/limits', limits),
  suspend: (id: string, workspaceId: string) => apiPost(`/environments/${id}/workspaces/${workspaceId}/suspend`),
  release: (id: string, workspaceId: string) => apiPost(`/environments/${id}/workspaces/${workspaceId}/release`),
}
// Canonical Memory API (v1)
//
// Talks to /memory/canonical/* — the canonical-schema-v1 backend.
// Items are scoped via { scope_type, scope_id }; the UI defaults
// scope_type=workspace and scope_id=current organization id when
// the caller doesn't override.
export type MemoryScopeType = 'user' | 'workspace' | 'project' | 'collab' | 'agent'
export type MemoryMode = 'memory' | 'document'
export type MemoryTier = 'short' | 'project' | 'long' | 'shared'

export interface MemoryScopeRef {
  scope_type: MemoryScopeType
  scope_id: string
}

export const memoriesApi = {
  list: (body: {
    scope: MemoryScopeRef
    mode?: MemoryMode
    tier?: MemoryTier
    tags?: string[]
    include_superseded?: boolean
    include_deleted?: boolean
    /** Leave out document chunks, so each document is listed once, whole. */
    hide_chunks?: boolean
    limit?: number
    cursor?: string | null
  }) => apiPost('/memory/canonical/list', body),
  search: (body: {
    scope: MemoryScopeRef
    query: string
    mode?: MemoryMode
    tier?: MemoryTier
    tags?: string[]
    top_k?: number
    fts_only?: boolean
  }) => apiPost('/memory/canonical/search', body),
  put: (body: {
    mode: MemoryMode
    scope: MemoryScopeRef
    content: string
    tier?: MemoryTier
    ttl_seconds?: number
    tags?: string[]
    metadata?: Record<string, unknown>
    file_refs?: string[]
    source_uri?: string
    source_version?: number
    confidence?: number
    provenance: {
      agent_id: string | null
      session_id: string | null
      collab_id: string | null
      model: string | null
      provider: string | null
      tool_chain: string[]
      created_by: 'user' | 'agent' | 'consolidation' | 'transfer' | 'sync' | 'import'
      source_backend: string | null
    }
  }) => apiPost('/memory/canonical', body),
  remove: (id: string, mode: 'soft' | 'hard' = 'soft') =>
    apiDel(`/memory/canonical/${id}?mode=${mode}`),
  // Backend roster + transfer (router-level operations)
  listBackends: () => apiGet('/memory/canonical/backends'),
  /** almyty's own memory and every outside memory account the organization has set up. */
  listAccounts: () => apiGet('/memory/canonical/accounts'),
  // Workspace config (per-scope routing + softcap behavior + credentials wiring)
  getConfig: (scope_type: MemoryScopeType, scope_id: string) =>
    apiGet(`/memory/canonical/config?scope_type=${encodeURIComponent(scope_type)}&scope_id=${encodeURIComponent(scope_id)}`),
  updateConfig: (body: {
    scope_type: MemoryScopeType
    scope_id: string
    embedding_model?: string
    embedding_dim?: number
    embedding_provider?: string
    softcap_behavior?: 'reject' | 'warn_log' | 'silent'
    overrides?: Record<string, unknown>
  }) => apiPost('/memory/canonical/config', body),
  // Audit: soft-cap warnings list
  listSoftcapWarnings: (scope_type: MemoryScopeType, scope_id: string, limit = 50) =>
    apiGet(`/memory/canonical/warnings/softcap?scope_type=${encodeURIComponent(scope_type)}&scope_id=${encodeURIComponent(scope_id)}&limit=${limit}`),
  // Consolidation: trigger now (returns ConsolidationResult).
  consolidate: (body: { scope_type: MemoryScopeType; scope_id: string; force?: boolean }) =>
    apiPost('/memory/canonical/consolidate', body),
  // Memory accounts (almyty's own and each memory connection) with health, and moving memories between them.
  accountsOverview: () => apiGet<MemoryAccountsOverview>('/memory/canonical/accounts/overview'),
  listMoves: () => apiGet<MemoryMove[]>('/memory/canonical/moves'),
  getMove: (id: string) => apiGet<MemoryMove>(`/memory/canonical/moves/${encodeURIComponent(id)}`),
  /** `source` and `target` are account ids: almyty-native, or a memory connection's id. */
  startMove: (body: { source: string; target: string; scope_type: MemoryScopeType; scope_id: string; mode?: MemoryMode; switch_agents?: boolean }) =>
    apiPost<MemoryMove>('/memory/canonical/moves', body),
  previewMove: (body: { source: string; target: string; scope_type: MemoryScopeType; scope_id: string; mode?: MemoryMode }) =>
    apiPost<MemoryMovePreview>('/memory/canonical/moves', { ...body, dry_run: true }),
  resumeMove: (id: string) => apiPost<MemoryMove>(`/memory/canonical/moves/${encodeURIComponent(id)}/resume`),
  /** The agents that keep their memories in an account, and whether the caller may switch each. */
  moveAgents: (params: { source: string; scope_type: MemoryScopeType; scope_id: string }) =>
    apiGet<MemoryAgentUse[]>(`/memory/canonical/moves/agents?${new URLSearchParams(params).toString()}`),
}

/** One memory account as the Memory page lists it. */
export interface MemoryAccountRow {
  /** almyty-native, or the memory connection's id. */
  id: string
  service: string
  serviceName: string
  name: string
  accountLabel: string | null
  owner: string
  health: { status: 'valid' | 'failed' | 'expired' | 'revoked' | 'quota' | 'unknown'; checkedAt: string | null; error: string | null }
  isDefault: boolean
  canMoveFrom: boolean
  canMoveTo: boolean
}

export interface MemoryAccountsOverview {
  accounts: MemoryAccountRow[]
  /** Every outside memory service, with how many accounts it has; 0 means not set up. */
  services: Array<{ id: string; name: string; accounts: number }>
}

export type MemoryMoveStatus = 'queued' | 'running' | 'completed' | 'failed'

export interface MemoryMove {
  id: string
  sourceService: string
  sourceCredentialId: string | null
  targetService: string
  targetCredentialId: string | null
  scopeType: MemoryScopeType
  scopeId: string
  mode: MemoryMode
  status: MemoryMoveStatus
  moved: number
  failed: number
  total: number | null
  lastError: string | null
  warnings: Array<{ capability: string; field: string; count: number }>
  createdAt: string
  updatedAt: string
  finishedAt: string | null
  switchAgents?: boolean
  /** The agents pointed at the target when the move finished. */
  agentsSwitched?: Array<{ id: string; name: string }> | null
  /** The agents that used the source and were left alone, with why. */
  agentsNotSwitched?: Array<{ id: string; name: string; reason: string }> | null
}

export interface MemoryAgentUse {
  id: string
  name: string
  canSwitch: boolean
  reason?: string
}

export interface MemoryMovePreview {
  total: number
  more: boolean
  warnings: Array<{ capability: string; field: string; count: number }>
}

// Files API
export const filesApi = {
  getAll: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : ''
    return apiGet(`/files${qs}`)
  },
  /** `purpose: 'app_icon'` marks a branding page's icon, cleared a day later if never saved. */
  upload: (file: File, agentId?: string, runId?: string, purpose?: 'app_icon') => {
    const formData = new FormData()
    formData.append('file', file)
    const params = new URLSearchParams()
    if (agentId) params.set('agentId', agentId)
    if (runId) params.set('runId', runId)
    if (purpose) params.set('purpose', purpose)
    const qs = params.toString() ? `?${params.toString()}` : ''
    return apiPost(`/files/upload${qs}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
  download: (id: string) => api.get(`/files/${id}/download`, { responseType: 'blob' }),
}

// Audit Logs API
export const auditLogsApi = {
  getAll: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : ''
    // Return full response with data + pagination (not just data array)
    return api.get(`/audit-logs${qs}`).then(r => r.data)
  },
}

// EE audit-export (gated on the `audit_export` entitlement — Business+). The
// download endpoint streams a file with a Content-Disposition attachment
// header, so we fetch it as a blob and trigger a browser download. Cookie auth
// flows automatically via withCredentials.
export const auditExportApi = {
  download: async (format: 'json' | 'csv', params?: Record<string, string>) => {
    const query = new URLSearchParams({ format, ...(params || {}) }).toString()
    const res = await api.get(`/audit-export?${query}`, { responseType: 'blob' })
    const disposition = res.headers?.['content-disposition'] || ''
    const match = /filename="?([^"]+)"?/.exec(disposition)
    const filename = match?.[1] || `audit-log.${format}`
    const url = window.URL.createObjectURL(res.data as Blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.URL.revokeObjectURL(url)
  },
}

// Credentials Vault API
export const credentialsApi = {
  getAll: () => apiGet('/credentials'),
  /** One credential, secrets masked. */
  getById: (id: string) => apiGet(`/credentials/${encodeURIComponent(id)}`),
  /** Delete a key a single API, MCP server, channel or app keeps (a shared one goes through the connections endpoint). */
  remove: (id: string) => apiDel(`/credentials/${encodeURIComponent(id)}`),
  create: (data: any) => apiPost('/credentials', data),
  /** Start an OAuth 2.0 sign-in; the browser goes to authorizationUrl and comes back to returnTo. */
  oauth2Authorize: (data: {
    apiId?: string
    clientId: string
    clientSecret: string
    authorizationUrl: string
    tokenUrl: string
    scopes?: string[]
    credentialName?: string
    returnTo?: string
  }): Promise<{ authorizationUrl: string; state: string }> => apiPost('/credentials/oauth2/authorize', data),
  /** A client-credentials token, stored as a credential (for an API when apiId is given). */
  oauth2ClientCredentials: (data: {
    apiId?: string
    clientId: string
    clientSecret: string
    tokenUrl: string
    scopes?: string[]
    credentialName?: string
  }): Promise<{ credentialId: string }> => apiPost('/credentials/oauth2/client-credentials', data),
  /** The redirect address an OAuth app at the provider has to list for sign-ins to come back here. */
  oauth2CallbackUrl: (): Promise<{ callbackUrl: string }> => apiGet('/credentials/oauth2/callback-url'),
}

// Versions API (entity version history via typeorm-versions)
export const versionsApi = {
  getVersions: (entityType: string, entityId: string) => apiGet(`/versions/${entityType}/${entityId}`),
}

// Tool Hub API
export interface PublishToolTemplatePayload {
  toolId: string
  category: string
  provider?: string
  providerIcon?: string
  name?: string
  description?: string
  tags?: string[]
  version?: string
}

export const toolHubApi = {
  getTemplates: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : ''
    return apiGet(`/tool-hub/templates${qs}`)
  },
  getProviders: () => apiGet('/tool-hub/providers'),
  getCategories: () => apiGet('/tool-hub/categories'),
  installTemplate: (id: string, data?: any) => apiPost(`/tool-hub/templates/${id}/install`, data || {}),
  installProvider: (provider: string, data?: any) => apiPost(`/tool-hub/providers/${provider}/install`, data || {}),
  // Publishing takes no organization id: the backend stamps the caller's
  // current organization on the template and never accepts one from the
  // body, so a template can only ever be published into your own hub.
  publishTemplate: (data: PublishToolTemplatePayload) => apiPost('/tool-hub/templates', data),
  deleteTemplate: (id: string) => apiDel(`/tool-hub/templates/${id}`),
}

export const approvalsApi = {
  list: () => apiGet('/approvals'),
  approve: (id: string, decisionReason?: string) =>
    apiPost(`/approvals/${id}/approve`, { decisionReason }),
  /** `stopRun`: also cancel the run that waits on it; without it the agent is told and carries on. */
  reject: (id: string, decisionReason?: string, stopRun?: boolean) =>
    apiPost(`/approvals/${id}/reject`, { decisionReason, ...(stopRun ? { stopRun: true } : {}) }),
}

// Approval Policies API (EE — gated by the `approval_policy` entitlement).
// Decides WHEN an approval is required (match conditions) and WHO must sign
// off (sequential quorum steps). Distinct from approvalsApi, which decides
// individual pending requests.
export type ApprovalMatchOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin'

export interface ApprovalMatchCondition {
  attr: string
  op: ApprovalMatchOp
  value: unknown
}

export interface ApprovalStep {
  name: string
  approverRole: string
  minApprovals: number
}

/**
 * An approval policy's amount rule: ask before `toolId` runs when the
 * numeric input `argument` is over (gt) or at or over (gte) `amount`.
 * Mirrors ApprovalToolAmountTrigger on the backend entity.
 */
export interface ApprovalToolAmountTrigger {
  kind: 'tool_amount'
  toolId: string
  toolName?: string
  argument: string
  op: 'gt' | 'gte'
  amount: number
}

export interface ApprovalPolicy {
  id: string
  organizationId: string
  name: string
  description: string | null
  teamId: string | null
  match: ApprovalMatchCondition[]
  steps: ApprovalStep[]
  priority: number
  enabled: boolean
  /** Set: the policy asks on its own when the tool is called over the amount. */
  trigger?: ApprovalToolAmountTrigger | null
  createdAt: string
  updatedAt: string
}

export interface UpsertApprovalPolicy {
  name: string
  description?: string | null
  teamId?: string | null
  match?: ApprovalMatchCondition[]
  steps?: ApprovalStep[]
  priority?: number
  enabled?: boolean
  trigger?: ApprovalToolAmountTrigger | null
}

export const approvalPoliciesApi = {
  list: () => apiGet<ApprovalPolicy[]>('/approval-policies'),
  getById: (id: string) => apiGet<ApprovalPolicy>(`/approval-policies/${id}`),
  create: (data: UpsertApprovalPolicy) =>
    apiPost<ApprovalPolicy>('/approval-policies', data),
  update: (id: string, data: Partial<UpsertApprovalPolicy>) =>
    apiPatch<ApprovalPolicy>(`/approval-policies/${id}`, data),
  delete: (id: string) => apiDel(`/approval-policies/${id}`),
}

/** An amount rule as the free rules endpoints take it (backend AmountRulesService). */
export interface UpsertAmountRule {
  name?: string
  description?: string | null
  teamId?: string | null
  enabled?: boolean
  trigger?: ApprovalToolAmountTrigger
  /** Business plan only; without it one approval decides. */
  steps?: ApprovalStep[]
}

/** Amount rules ("ask before refunds over 500"): free for every organization. */
export const approvalRulesApi = {
  list: () => apiGet<ApprovalPolicy[]>('/approval-rules'),
  getById: (id: string) => apiGet<ApprovalPolicy>(`/approval-rules/${id}`),
  create: (data: UpsertAmountRule) => apiPost<ApprovalPolicy>('/approval-rules', data),
  update: (id: string, data: UpsertAmountRule) => apiPatch<ApprovalPolicy>(`/approval-rules/${id}`, data),
  delete: (id: string) => apiDel(`/approval-rules/${id}`),
}
/**
 * Mirrors backend/src/modules/onboarding/dto/onboarding.dto.ts. Every step
 * is computed server-side from what exists in the org, never from a box
 * someone ticked.
 */
export interface OnboardingState {
  steps: {
    provider: boolean
    api: boolean
    tools: boolean
    gateway: boolean
    first_call: boolean
    external_client: boolean
    agent: boolean
    agent_run: boolean
    channel: boolean
    runner: boolean
  }
  /** The org's own objects a step deep-links into, when they exist. */
  links: {
    gateway: { id: string; name: string; type: string; endpoint: string } | null
    agent: { id: string; name: string } | null
  }
  dismissed: boolean
  /** Page intros this user closed. */
  dismissedIntros: string[]
  activatedRealAt: string | null
}

/**
 * Complete an onboarding response before anything reads it.
 *
 * The guide dereferences `state.steps.<key>` and `state.links.<x>` directly,
 * so a response missing a field threw during render and took the whole
 * dashboard layout down. That happens whenever the frontend is newer than
 * the API it talks to -- during a rolling deploy, or a self-hosted API
 * behind the web app -- because a newer guide asks for steps an older API
 * never sends. A missing step reads as "not done", a missing link as none.
 */
export function normalizeOnboardingState(raw: Partial<OnboardingState> | null | undefined): OnboardingState {
  const steps = (raw?.steps ?? {}) as Partial<OnboardingState['steps']>
  const links = (raw?.links ?? {}) as Partial<OnboardingState['links']>
  const step = (k: keyof OnboardingState['steps']) => steps[k] === true
  return {
    steps: {
      provider: step('provider'),
      api: step('api'),
      tools: step('tools'),
      gateway: step('gateway'),
      first_call: step('first_call'),
      external_client: step('external_client'),
      agent: step('agent'),
      agent_run: step('agent_run'),
      channel: step('channel'),
      runner: step('runner'),
    },
    links: {
      gateway: links.gateway ?? null,
      agent: links.agent ?? null,
    },
    dismissed: raw?.dismissed === true,
    dismissedIntros: Array.isArray(raw?.dismissedIntros) ? raw!.dismissedIntros! : [],
    activatedRealAt: raw?.activatedRealAt ?? null,
  }
}

export const onboardingApi = {
  get: async (organizationId: string): Promise<OnboardingState> =>
    normalizeOnboardingState(await apiGet(`/organizations/${organizationId}/onboarding`)),
  setDismissed: async (organizationId: string, dismissed: boolean): Promise<OnboardingState> =>
    normalizeOnboardingState(await apiPatch(`/organizations/${organizationId}/onboarding`, { dismissed })),
  dismissIntro: async (organizationId: string, topic: string): Promise<OnboardingState> =>
    normalizeOnboardingState(await apiPatch(`/organizations/${organizationId}/onboarding`, { dismissIntro: topic })),
  resetIntros: async (organizationId: string): Promise<OnboardingState> =>
    normalizeOnboardingState(await apiPatch(`/organizations/${organizationId}/onboarding`, { resetIntros: true })),
}

export type ApiResponse<T = any> = AxiosResponse<T>
