import axios from 'axios'
import { timeZoneHeaders } from '@/lib/browser-time-zone'

/**
 * Client for the public hosted chat app served at {slug}.<base domain>.
 *
 * Calls are SAME-ORIGIN under /api, never the dashboard's cross-origin
 * API host. That is not a style choice: the session cookie identifying
 * an anonymous visitor is set by the API without an explicit Domain, so
 * it is scoped to whatever host served the request. Pointing these calls
 * at api.almyty.com would set the cookie there instead, and every
 * visitor would look new on every request. The ingress routes /api on a
 * tenant host to the API service for exactly this reason.
 *
 * Deliberately its own axios instance rather than the dashboard's: the
 * dashboard client carries auth interceptors and redirects to /login on
 * a 401, which is exactly the wrong behaviour for a page whose visitors
 * are anonymous members of the public. Everything here is
 * unauthenticated, and the only credential is the httpOnly session
 * cookie the API sets for the visitor.
 */
let instance: ReturnType<typeof axios.create> | null = null

/**
 * Built on first use rather than at import time. The base URL is read
 * from the dashboard client's runtime config, which is not necessarily
 * settled while modules are still evaluating.
 */
/** Same-origin API prefix, matched by the hosted-chat ingress rule. */
export const HOSTED_CHAT_API_PREFIX = '/api'

function client() {
  if (!instance) {
    instance = axios.create({
      baseURL: HOSTED_CHAT_API_PREFIX,
      // Carries the anonymous session cookie. Scoped to this tenant's
      // host by the API, so it cannot be replayed against another tenant.
      withCredentials: true,
      // The visitor's time zone: the agent is told the date on their clock.
      headers: { 'Content-Type': 'application/json', ...timeZoneHeaders() },
    })
  }
  return instance
}

export interface HostedChatBranding {
  appName: string
  primaryColor: string
  greeting: string
  theme: 'dark' | 'light' | 'auto'
  logoUrl: string | null
  suggestedPrompts: string[]
  authMode: 'public_link' | 'email_otp' | 'oauth' | 'sso'
  whiteLabel: boolean
  aiDisclosure: string | null
  visitorCanDelete: boolean
  visitorCanExport: boolean
  /** For oauth surfaces: the provider named on the sign-in button (Google, GitHub, ...). */
  signInProvider?: string | null
  /** The chat shows a recorded test run first. */
  hasRecordedRun?: boolean
  /** Visitors may read how the agent is set up. */
  showSetup?: boolean
  /** Visitors may set numbers of their own (a travel time, a buffer). */
  hasVisitorSettings?: boolean
  /** Where to go next once the visitor has had an answer. */
  nextStep?: { text: string; url: string } | null
}

/** A number the chat lets each visitor set for themselves. */
export interface VisitorSettingField {
  key: string
  label: string
  unit: string | null
  min: number
  max: number
  default: number
}

export interface VisitorSettings {
  fields: VisitorSettingField[]
  values: Record<string, number>
}

/** A finished run the chat shows first, labelled as a recorded test run. */
/**
 * The try page's sign-up button, shown once the visitor has had an answer.
 * Its link carries the visitor's settings into their own draft (a sealed
 * handoff token through sign-up and the confirmation email's new tab),
 * checked end to end on staging, so it may say it keeps them.
 */
export const TEMPLATE_START_LABEL = 'Keep my changes'

/** A sealed token of this visitor's settings and the sign-up link carrying it. */
export interface TemplateHandoff {
  templateId: string
  token: string
  expiresAt: string
  /** Null when the server does not know its dashboard's address. */
  signUpUrl: string | null
}

export interface RecordedRun {
  status: 'completed' | 'failed'
  input: string
  answer: string | null
  error: string | null
  ranAt: string
  finishedAt: string | null
  toolCalls: Array<{ tool: string; arguments: unknown; result: unknown; error: string | null }>
}

/** How the agent behind the chat is set up, when its owner shows it. */
export interface AgentSetup {
  name: string
  description: string | null
  mode: 'workflow' | 'autonomous'
  instructions: string | null
  personality: string | null
  model: { connection: string; model: string | null } | null
  tools: Array<{ name: string; description: string | null; kind: string; parameters: unknown; code: string | null }>
  memory: { enabled: boolean; whose: string; save: string }
  limits: {
    messagesPerHourPerVisitor: number | null
    messagesPerHourPerAddress: number | null
    costCapPerRunCents: number | null
  }
  visitorSettings: VisitorSettingField[]
}

export interface HostedChatConversation {
  id: string
  title: string
  createdAt: string
}

export interface HostedChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
}

/** A file the visitor uploaded to send with a message. */
export interface HostedChatAttachment {
  id: string
  name: string
  mimeType: string
  size: number
}

/** What the page accepts in its file picker: what the surface stores (images, PDFs, text files). */
export const HOSTED_CHAT_ATTACHMENT_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain,text/csv,text/markdown,application/json,.md,.csv,.txt,.json'
/** The most files one message carries, and the largest one; the surface refuses more. */
export const HOSTED_CHAT_MAX_ATTACHMENTS = 5
export const HOSTED_CHAT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
/** Mirrors ChannelGatewayService.DEFAULT_AI_DISCLOSURE on the backend. */
export const DEFAULT_AI_DISCLOSURE = 'You are chatting with an AI assistant.'

/**
 * The disclosure line to render, given what the surface configured.
 * Null means "use the default"; an empty string is a deliberate removal
 * that publishing already gated on the white-label entitlement.
 */
export function disclosureLine(branding: Pick<HostedChatBranding, 'aiDisclosure'>): string | null {
  if (branding.aiDisclosure === null || branding.aiDisclosure === undefined) {
    return DEFAULT_AI_DISCLOSURE
  }
  const trimmed = branding.aiDisclosure.trim()
  return trimmed.length > 0 ? trimmed : null
}

const unwrap = <T,>(payload: any): T => (payload?.data ?? payload) as T

/**
 * A branding payload we can actually render.
 *
 * Without this, a response that is not branding at all (an HTML error
 * page, a proxy 404, a misrouted request) flows through as an object,
 * the query resolves "successfully", and the first component to touch
 * a missing field white-screens the whole app. A failed request should
 * land on the error state, not on a blank page.
 */
function assertBranding(value: any): HostedChatBranding {
  if (!value || typeof value.appName !== 'string' || !value.appName) {
    throw new Error('Malformed branding response')
  }
  return {
    ...value,
    primaryColor: typeof value.primaryColor === 'string' ? value.primaryColor : '#1469EC',
    greeting: typeof value.greeting === 'string' ? value.greeting : '',
    suggestedPrompts: Array.isArray(value.suggestedPrompts) ? value.suggestedPrompts : [],
    whiteLabel: value.whiteLabel === true,
    // These rights default on in the app model. Treat an omitted value
    // from a briefly mixed-version rollout the same way as the backend.
    visitorCanDelete: value.visitorCanDelete !== false,
    visitorCanExport: value.visitorCanExport !== false,
  }
}

function exportFilename(contentDisposition: unknown, slug: string): string {
  if (typeof contentDisposition !== 'string') return `${slug}-my-data.json`
  const match = contentDisposition.match(/filename="?([^";]+)"?/i)
  const candidate = match?.[1]?.trim().split(/[\\/]/).pop()
  return candidate && candidate.endsWith('.json') ? candidate : `${slug}-my-data.json`
}

/** Trigger a browser download without navigating away from the chat. */
export function downloadBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(href)
}

/** Kept as a seam so the destructive flow can be tested without reloading jsdom. */
export function reloadAfterVisitorDeletion(): void {
  window.location.reload()
}

/** Kept as a seam so the sign-up hand-off can be tested without navigating jsdom. */
export function openSignUpPage(url: string): void {
  window.location.assign(url)
}

export const hostedChatApi = {
  branding: (slug: string) =>
    client()
      .get(`/public/chat/${slug}`)
      .then((r) => assertBranding(unwrap<HostedChatBranding>(r.data))),

  conversations: (slug: string) =>
    client()
      .get(`/public/chat/${slug}/conversations`)
      .then((r) => unwrap<HostedChatConversation[]>(r.data)),

  /** The recorded test run the chat shows first, or null. */
  recordedRun: (slug: string) =>
    client()
      .get(`/public/chat/${slug}/recorded-run`)
      .then((r) => unwrap<RecordedRun | null>(r.data) ?? null),

  /**
   * The sign-up link that carries this visitor's settings into their own
   * copy of the agent (a sealed token), or null when the chat has none.
   */
  handoff: (slug: string) =>
    client()
      .get(`/public/chat/${slug}/handoff`)
      .then((r) => unwrap<TemplateHandoff | null>(r.data) ?? null),

  /** How the agent is set up, when the chat shows it. */
  setup: (slug: string) =>
    client()
      .get(`/public/chat/${slug}/setup`)
      .then((r) => unwrap<AgentSetup>(r.data)),

  /** The settings this visitor may change, with their values. */
  settings: (slug: string) =>
    client()
      .get(`/public/chat/${slug}/settings`)
      .then((r) => unwrap<VisitorSettings>(r.data)),

  /** Save some of this visitor's settings; answers all of them as they now are. */
  saveSettings: (slug: string, values: Record<string, number>) =>
    client()
      .put(`/public/chat/${slug}/settings`, { values })
      .then((r) => unwrap<VisitorSettings>(r.data)),

  /**
   * A conversation's transcript. `openRunId` names a reply still being
   * written, if there is one: the page opens its stream and shows it arrive.
   */
  messages: (slug: string, conversationId: string) =>
    client()
      .get(`/public/chat/${slug}/conversations/${conversationId}/messages`)
      .then((r) =>
        unwrap<{ conversationId: string; title: string; messages: HostedChatMessage[]; openRunId?: string | null }>(r.data),
      ),

  deleteConversation: (slug: string, conversationId: string) =>
    client().delete(`/public/chat/${slug}/conversations/${conversationId}`),

  deleteMe: (slug: string) => client().delete(`/public/chat/${slug}/me`),

  exportData: (slug: string) =>
    client()
      .get<Blob>(`/public/chat/${slug}/export`, { responseType: 'blob' })
      .then((r) => ({
        blob: r.data,
        filename: exportFilename(r.headers['content-disposition'], slug),
      })),

  /**
   * Upload a file to send with the next message (an image, a PDF or a text
   * file). Answers the id the message names in `attachmentIds`; a file the
   * surface does not take is refused with a sentence the page shows.
   */
  uploadAttachment: (slug: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return client()
      .post(`/public/chat/${slug}/attachments`, form, { headers: { 'Content-Type': 'multipart/form-data' } })
      .then((r) => unwrap<HostedChatAttachment>(r.data))
  },

  send: (slug: string, message: string, conversationId?: string, attachmentIds?: string[]) =>
    client()
      .post(`/public/chat/${slug}/messages`, {
        message,
        conversationId,
        ...(attachmentIds?.length ? { attachmentIds } : {}),
      })
      .then((r) => unwrap<{ runId: string; conversationId: string }>(r.data)),

  /** Who the visitor is and whether the surface admits them (issues the cookie). */
  me: (slug: string) =>
    client()
      .get(`/public/chat/${slug}/me`)
      .then((r) =>
        unwrap<{
          authMode: HostedChatBranding['authMode']
          available: boolean
          authenticated: boolean
          email: string | null
          displayName: string | null
        }>(r.data),
      ),

  /** Full-page redirect target that starts the tenant's SSO sign-in. */
  ssoLoginUrl: (slug: string) => `${HOSTED_CHAT_API_PREFIX}/public/chat/${slug}/auth/sso/login`,

  /** Full-page navigation to the surface's own OAuth provider; the API redirects back here. */
  oauthLoginUrl: (slug: string) => `${HOSTED_CHAT_API_PREFIX}/public/chat/${slug}/auth/oauth/login`,

  /** Email a one-time sign-in code. The code is tied to this browser's session cookie. */
  startEmailSignIn: (slug: string, email: string) =>
    client()
      .post(`/public/chat/${slug}/auth/email/start`, { email })
      .then(() => undefined),

  /** Redeem the code; on success the API replaces the session cookie with a signed-in one. */
  verifyEmailSignIn: (slug: string, email: string, code: string) =>
    client()
      .post(`/public/chat/${slug}/auth/email/verify`, { email, code })
      .then((r) => unwrap<{ authenticated: boolean; email: string }>(r.data)),

  /**
   * SSE endpoint for an in-flight reply. Same origin, see above. `after`,
   * the id of the last frame shown, picks the reply up from there.
   */
  streamUrl: (slug: string, runId: string, after?: string) =>
    `${HOSTED_CHAT_API_PREFIX}/public/chat/${slug}/stream?runId=${encodeURIComponent(runId)}` +
    (after ? `&after=${encodeURIComponent(after)}` : ''),
}
