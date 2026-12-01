import { apiGet, apiPost, apiPatch, apiDel, getApiBaseUrl } from './api'
import { hostedChatBaseDomain } from './tenant-host'
import { formatCostCents } from './format'

/**
 * Channels on an agent: where people, or other agents, reach it.
 *
 * An agent has many channels and a channel has exactly one agent: the web
 * chat link, the website widget, each messaging platform, A2A, and the
 * desktop and terminal apps people download. The agent's branding and
 * visitor rules apply to all of them, and any channel can override them.
 * Channels are added and edited on the agent's Channels tab only.
 */

export type VisitorAuthMode = 'public_link' | 'email_otp' | 'oauth' | 'sso'

export type ChannelType =
  | 'web'
  | 'widget'
  | 'a2a'
  | 'tui'
  | 'desktop'
  | 'slack'
  | 'discord'
  | 'telegram'
  | 'whatsapp'
  | 'whatsapp_cloud'
  | 'sms'
  | 'imessage_sendblue'
  | 'imessage_loopmessage'
  | 'microsoft_teams'
  | 'google_chat'
  | 'email'
  | 'signal'
  | 'matrix'
  | 'irc'
  | 'webhook'

/** Channels backed by a messaging platform, each needing that platform's keys. */
export const MESSAGING_CHANNEL_TYPES: ChannelType[] = [
  'slack',
  'discord',
  'telegram',
  'whatsapp',
  'whatsapp_cloud',
  'sms',
  'imessage_sendblue',
  'imessage_loopmessage',
  'microsoft_teams',
  'google_chat',
  'email',
  'signal',
  'matrix',
  'irc',
  'webhook',
]

export function isMessagingChannel(type: ChannelType): boolean {
  return MESSAGING_CHANNEL_TYPES.includes(type)
}

/**
 * The channels offered when adding one, in this order.
 */
export const ADDABLE_CHANNEL_TYPES: ChannelType[] = [
  'web',
  'widget',
  'slack',
  'whatsapp',
  'whatsapp_cloud',
  'imessage_sendblue',
  'imessage_loopmessage',
  'microsoft_teams',
  'telegram',
  'discord',
  'google_chat',
  'signal',
  'matrix',
  'irc',
  'email',
  'sms',
  'webhook',
  'desktop',
  'tui',
  'a2a',
]

export type ChannelStatus = 'draft' | 'building' | 'built' | 'live' | 'failed'

export interface ChannelBranding {
  appName?: string
  primaryColor?: string
  logoUrl?: string | null
  iconUrl?: string | null
  /** The app icon uploaded on the branding page (a PNG in the organization's files). */
  iconFileId?: string | null
  greeting?: string
  theme?: 'dark' | 'light' | 'auto'
  suggestedPrompts?: string[]
  aiDisclosure?: string | null
  whiteLabel?: boolean
}

export interface VisitorLimits {
  costCapCents?: number | null
  perUserRateLimit?: number | null
  perIpRateLimit?: number | null
  /** Spend per UTC day, in cents. Missing = the default; null = none. */
  dailySpendCapCents?: number | null
  /** Spend per UTC month, in cents. Missing = the default; null = none. */
  monthlySpendCapCents?: number | null
  /** Spend caps in other currencies than the organization's, cents of each. */
  spendCapsByCurrency?: Record<string, { dailySpendCapCents?: number | null; monthlySpendCapCents?: number | null }> | null
}

export interface VisitorPrivacy {
  /** Null inherits the organization policy; a value may only shorten it. */
  retentionDays?: number | null
  visitorCanDelete?: boolean
  visitorCanExport?: boolean
  /** Shared agent memory may include visitor conversations. */
  visitorMemory?: boolean
}

export interface VisitorRules {
  authMode?: VisitorAuthMode
  limits?: VisitorLimits | null
  privacy?: VisitorPrivacy | null
}

export interface ChannelCapabilities {
  filesystemRead?: string[]
  filesystemWrite?: string[]
  shell?: boolean
  network?: boolean
  requireApprovalFor?: string[]
}

export interface SpendCaps {
  /** In the organization's currency. */
  dailyCents: number | null
  monthlyCents: number | null
  /** Caps in other currencies, cents of each. */
  byCurrency?: Record<string, { dailyCents: number | null; monthlyCents: number | null }>
}

/** What a channel's branding and visitor rules come to, the agent's with the channel's own over them. */
export interface EffectiveSettings {
  branding: ChannelBranding & { appName: string }
  visitorRules: {
    authMode: VisitorAuthMode
    limits: VisitorLimits
    privacy: Required<VisitorPrivacy>
    caps: SpendCaps
    /** The channel sets its own spend cap, so spends outside the agent's allowance. */
    ownSpend: boolean
  }
}

/** What publishing last did about the platform webhook (backend channel-webhook-registrar.service.ts). */
export interface WebhookRegistration {
  action: 'register' | 'unregister'
  status: 'registered' | 'unregistered' | 'failed' | 'skipped'
  /** The platform's own wording, or why it was skipped. */
  error: string | null
  /** PUBLIC_URL_NOT_CONFIGURED: this server has no public address, so nothing reaches the channel. */
  code?: 'PUBLIC_URL_NOT_CONFIGURED' | null
  at: string | null
}

/**
 * Why a published channel receives no messages, in a few words, or null.
 * Publishing a Telegram, Twilio or Sendblue channel registers its webhook;
 * on a server with no public address that is skipped, and nothing the
 * platform sends can arrive, so the channel's status says so.
 */
export function notReceivingReason(channel: Pick<AgentChannel, 'status' | 'webhookRegistration'>): string | null {
  const r = channel.webhookRegistration
  if (channel.status !== 'live' || !r || r.action !== 'register') return null
  return r.status === 'skipped' && r.code === 'PUBLIC_URL_NOT_CONFIGURED' ? 'Public address not configured' : null
}

export interface AgentChannel {
  id: string
  agentId: string
  type: ChannelType
  status: ChannelStatus
  /** What the owner calls it, unique among the agent's channels. */
  name: string
  /** The web chat's address, or a download's file name. */
  slug: string | null
  gatewayId: string | null
  /** Where the channel answers (its gateway's endpoint). */
  endpoint: string
  /** Whether the organization may turn the AI disclosure off (white-label). */
  disclosureRemovable?: boolean
  configuration?: Record<string, any> | null
  /** This channel's own branding; null uses the agent's. */
  branding: ChannelBranding | null
  /** This channel's own visitor rules; null uses the agent's. */
  visitorRules: VisitorRules | null
  effective: EffectiveSettings
  /**
   * For a channel whose webhook publishing registers (CHANNEL_INBOUND mode
   * 'auto'): how that last went. Null otherwise, or before the first try.
   */
  webhookRegistration?: WebhookRegistration | null
  lastBuild?: {
    version?: string
    platform?: string
    checksum?: string
    signed?: boolean
    builtAt?: string
    builtBy?: string
    error?: string
  } | null
  createdAt?: string
}

/** The agent's public settings: what every channel inherits. */
export interface PublicSettings {
  branding: ChannelBranding | null
  visitorRules: VisitorRules | null
  effective: EffectiveSettings
}

export interface ChannelCheck {
  ok: boolean
  refusals: Array<{ code: string; message: string }>
}

/** What each channel is called. */
export const CHANNEL_LABELS: Record<ChannelType, string> = {
  web: 'Web chat',
  widget: 'Website widget',
  a2a: 'Other agents (A2A)',
  tui: 'Terminal app',
  desktop: 'Desktop app',
  // Kept so one added before still renders; not offered when adding.
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp (Twilio)',
  whatsapp_cloud: 'WhatsApp (Meta Cloud)',
  sms: 'SMS',
  imessage_sendblue: 'iMessage (Sendblue)',
  imessage_loopmessage: 'iMessage (LoopMessage)',
  microsoft_teams: 'Microsoft Teams',
  google_chat: 'Google Chat',
  email: 'Email',
  signal: 'Signal',
  matrix: 'Matrix',
  irc: 'IRC',
  webhook: 'Webhook',
}

/** One line under each tile when adding a channel. */
export const CHANNEL_HINTS: Record<ChannelType, string> = {
  web: 'A link people open',
  widget: 'Code for your site',
  a2a: 'Over A2A',
  tui: 'Runs in a terminal',
  desktop: 'An app to download',
  slack: 'In your workspace',
  discord: 'As a bot',
  telegram: 'As a bot',
  whatsapp: 'Via Twilio',
  whatsapp_cloud: 'Via Meta Cloud',
  sms: 'Via Twilio',
  imessage_sendblue: 'Via Sendblue',
  imessage_loopmessage: 'Via LoopMessage',
  microsoft_teams: 'As a bot',
  google_chat: 'In your spaces',
  email: 'Via Resend',
  signal: 'Through your bridge',
  matrix: 'Through your bridge',
  irc: 'Through your bridge',
  webhook: 'To your own endpoint',
}

/**
 * What "your address there" is on each kind of channel, and where to find
 * it. The owner is recognised by comparing this with the sender id the
 * channel's adapter takes from each message (backend
 * gateways/channels/adapters), so the hint names exactly that id.
 */
export const OWNER_ADDRESS_HINTS: Record<ChannelType, { hint: string; placeholder: string }> = {
  slack: {
    hint: 'Your Slack member ID: in Slack, open your profile, then the ⋯ menu, then Copy member ID.',
    placeholder: 'U012ABCDEF',
  },
  discord: {
    hint: 'Your numeric Discord user ID: turn on Developer Mode (Settings › Advanced), then right-click your name and Copy User ID.',
    placeholder: '123456789012345678',
  },
  telegram: {
    hint: 'Your numeric Telegram user ID, not your @username. Message @userinfobot on Telegram and it replies with your ID.',
    placeholder: '123456789',
  },
  whatsapp: {
    hint: 'Your WhatsApp number the way Twilio sends it: whatsapp: then the number with country code.',
    placeholder: 'whatsapp:+4915123456789',
  },
  whatsapp_cloud: {
    hint: 'Your WhatsApp number with country code, digits only, no + (the way Meta sends it).',
    placeholder: '4915123456789',
  },
  sms: {
    hint: 'Your phone number with country code, starting with +.',
    placeholder: '+4915123456789',
  },
  imessage_sendblue: {
    hint: 'The phone number you send iMessages from, with country code, starting with +.',
    placeholder: '+4915123456789',
  },
  imessage_loopmessage: {
    hint: 'The phone number (with +country code) or Apple ID email you send iMessages from.',
    placeholder: '+4915123456789 or you@icloud.com',
  },
  microsoft_teams: {
    hint: 'Your Teams user ID as Teams sends it to bots (it starts with 29:), not your email. Your Teams admin can look it up.',
    placeholder: '29:1a2b3c…',
  },
  google_chat: {
    hint: 'users/ then your numeric Google account ID, as Google Chat sends it. Your Workspace admin can look it up.',
    placeholder: 'users/123456789012345678901',
  },
  email: {
    hint: 'The email address you write from.',
    placeholder: 'you@example.com',
  },
  signal: {
    hint: 'Your Signal phone number with country code, starting with +.',
    placeholder: '+4915123456789',
  },
  matrix: {
    hint: 'Your full Matrix user ID: @name:server.',
    placeholder: '@you:matrix.org',
  },
  irc: {
    hint: 'Your IRC nick on that network.',
    placeholder: 'yournick',
  },
  webhook: {
    hint: 'The userId your system puts in the webhook body.',
    placeholder: 'your-user-id',
  },
  web: {
    hint: 'This channel gives no fixed address to anyone, so it cannot tell you from other people here. Pick a messaging channel, or talk to it on the agent page.',
    placeholder: '',
  },
  widget: {
    hint: 'This channel gives no fixed address to anyone, so it cannot tell you from other people here. Pick a messaging channel, or talk to it on the agent page.',
    placeholder: '',
  },
  a2a: {
    hint: 'The user id the calling agent sends with its messages.',
    placeholder: 'user-id',
  },
  tui: {
    hint: 'This channel gives no fixed address to anyone, so it cannot tell you from other people here. Pick a messaging channel, or talk to it on the agent page.',
    placeholder: '',
  },
  desktop: {
    hint: 'This channel gives no fixed address to anyone, so it cannot tell you from other people here. Pick a messaging channel, or talk to it on the agent page.',
    placeholder: '',
  },
}

/** One sentence under a channel's title: what it does, said once. */
export const CHANNEL_DESCRIPTIONS: Record<ChannelType, string> = {
  web: 'A chat page on its own link, hosted by almyty.',
  widget: 'A chat bubble on your own website, added with one line of code.',
  a2a: 'Other agents find it by its agent card and call it over A2A.',
  tui: 'A command your users download and run in a terminal.',
  desktop: 'An installable app for macOS, Windows and Linux.',
  slack: 'Answers direct messages and mentions in your Slack workspace.',
  discord: 'Answers in your Discord server as a bot.',
  telegram: 'Answers as a Telegram bot.',
  whatsapp: 'Answers messages to your Twilio WhatsApp sender.',
  whatsapp_cloud: 'Answers messages to your business number through Meta\u2019s Cloud API.',
  sms: 'Answers text messages to your Twilio number.',
  imessage_sendblue: 'Answers iMessages to your Sendblue number, one to one and in group chats.',
  imessage_loopmessage: 'Answers iMessages to your LoopMessage sender, one to one and in group chats.',
  microsoft_teams: 'Answers as a bot in Microsoft Teams.',
  google_chat: 'Answers as a Chat app in your Google Workspace spaces.',
  email: 'Answers email sent to your receiving address, through Resend.',
  signal: 'Answers on Signal through a bridge you run.',
  matrix: 'Answers in a Matrix room through a bridge you run.',
  irc: 'Answers in an IRC channel through a bridge you run.',
  webhook: 'Lets any service that can call a web address start the agent. Replies go to an address you own, if you give one.',
}

/** Channels built into a download rather than served. */
export const BUILDABLE_CHANNEL_TYPES: ChannelType[] = ['tui', 'desktop']

export function isBuildable(type: ChannelType): boolean {
  return BUILDABLE_CHANNEL_TYPES.includes(type)
}

/** Downloads that are installed, and so need an app ID. */
export const PACKAGED_CHANNEL_TYPES: ChannelType[] = ['desktop', 'tui']

export const AUTH_MODE_LABELS: Record<VisitorAuthMode, string> = {
  public_link: 'Anyone with the link',
  email_otp: 'Email verification',
  oauth: 'Sign in with OAuth',
  sso: 'Enterprise SSO',
}

/** "Who can use it: ...", in the words of the one-line summary. */
export const AUTH_MODE_SUMMARY: Record<VisitorAuthMode, string> = {
  public_link: 'anyone with the link',
  email_otp: 'anyone who confirms their email',
  oauth: 'people who sign in with your provider',
  sso: "people in your organization's SSO",
}

/** One short line under each choice. */
export const AUTH_MODE_HINTS: Record<VisitorAuthMode, string> = {
  public_link: 'No sign-in',
  email_otp: 'A code by email',
  oauth: 'Google, Microsoft, GitHub',
  sso: 'Your own SSO',
}

/**
 * True when anyone holding the link or the download can use it. Only SSO
 * keeps a stranger out; an unset mode reads as open.
 */
export function isOpenToAnyone(authMode: VisitorAuthMode | undefined | null): boolean {
  return (authMode ?? 'public_link') !== 'sso'
}

export function grantsLocalAccess(capabilities: ChannelCapabilities | null | undefined): boolean {
  if (!capabilities) return false
  return (
    capabilities.shell === true ||
    (capabilities.filesystemRead?.length ?? 0) > 0 ||
    (capabilities.filesystemWrite?.length ?? 0) > 0
  )
}

export interface BuildPlatform {
  id: string
  label: string
  extension: string
  unsignedConsequence: string
  signing: {
    kind: 'authenticode' | 'apple'
    needs: string[]
    note: string
  } | null
}

export type BuildStatus = 'queued' | 'running' | 'succeeded' | 'failed'

/** What a recipient of a download will meet, and the command that gets past it. */
export interface BuildHandoff {
  summary: string
  command: string | null
  commandNote: string | null
}

export interface AppBuild {
  id: string
  target: ChannelType
  platform: string
  status: BuildStatus
  version: string | null
  signed: boolean
  /** Why it is unsigned, when it could have been signed. */
  signingNote: string | null
  handoff?: BuildHandoff | null
  artifactBytes: string | null
  checksum: string | null
  error: string | null
  createdAt: string
  finishedAt: string | null
  artifactExpiresAt: string | null
}

export interface BuildCapabilities {
  canBuild: boolean
  buildReason: string | null
  signing: Array<{ kind: 'apple' | 'authenticode'; ready: boolean; reason: string | null }>
}

/** Human size for a download, whose byte count arrives as a string. */
export function formatBytes(bytes: string | null): string {
  const value = Number(bytes ?? 0)
  if (!Number.isFinite(value) || value <= 0) return ''
  const mb = value / 1_000_000
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(value / 1000)} kB`
}

/** Cents as the owner reads money: "$5" for a whole-dollar cap, else as every cost reads ("$0.50", "<$0.01"). */
export function formatCents(cents: number): string {
  const dollars = cents / 100
  return Number.isInteger(dollars) ? `$${dollars}` : formatCostCents(cents)
}

/** What an allowance has spent against its caps. */
export interface SpendStatus {
  caps: SpendCaps
  todayCents: number
  monthCents: number
  /** The cap currently reached; visitors are told it has reached its limit. */
  reached: 'day' | 'month' | null
  resetsAt: string | null
}

/**
 * How a platform learns where to deliver messages.
 *
 *  - manual: the operator pastes our URL into the platform's console.
 *  - auto:   publishing registers it (Telegram setWebhook, the Twilio
 *            number's messaging webhook, Sendblue's receive webhook --
 *            channel-webhook-registrar.service.ts), and unpublishing or
 *            deleting removes it.
 *  - none:   nothing calls us: a download, the web chat, or
 *            Discord, whose messages arrive over the gateway websocket
 *            almyty opens (discord-gateway.transport.ts).
 */
export type InboundMode = 'manual' | 'auto' | 'none'

export interface ChannelInbound {
  mode: InboundMode
  /** What to do with the URL, in the platform's own words. */
  where?: string
  /** Why no URL is needed (mode 'none'). */
  why?: string
  /** The URL is the shared email route rather than the channel's own. */
  sharedEmailRoute?: boolean
}

export const CHANNEL_INBOUND: Record<ChannelType, ChannelInbound> = {
  web: { mode: 'none', why: 'almyty hosts the web chat, so there is nothing to register.' },
  tui: { mode: 'none', why: 'A terminal app is a file people download; nothing calls back.' },
  desktop: { mode: 'none', why: 'A desktop app is a file people download; nothing calls back.' },
  widget: { mode: 'none', why: 'the widget talks to almyty from your page, so there is nothing to register.' },
  a2a: { mode: 'none', why: 'other agents call almyty at the address below.' },
  discord: {
    mode: 'none',
    why: 'almyty connects out to Discord’s gateway, so there is no URL to register.',
  },
  slack: {
    mode: 'manual',
    where: 'Paste it into api.slack.com/apps → your app → Event Subscriptions → Request URL, then subscribe to the message.im and app_mention bot events.',
  },
  telegram: {
    mode: 'auto',
    where: 'Registered with Telegram for you when you publish. Shown here in case you need to check it.',
  },
  whatsapp: {
    mode: 'auto',
    where: 'Set on your Twilio number for you when you publish. Shown here in case you need to check it.',
  },
  sms: {
    mode: 'auto',
    where: 'Set on your Twilio number for you when you publish. Shown here in case you need to check it.',
  },
  imessage_sendblue: {
    mode: 'auto',
    where: 'Added to your Sendblue account for you when you publish, as the receive webhook for your Sendblue number with the webhook secret from your credential, and removed when you unpublish or delete. Shown here in case you need to check it.',
  },
  imessage_loopmessage: {
    mode: 'manual',
    where: 'LoopMessage has no API for setting its webhook, so paste this yourself: LoopMessage dashboard → Webhooks, as the webhook URL, with the webhook authorization value from your credential as its authorization header.',
  },
  whatsapp_cloud: {
    mode: 'manual',
    where: 'Meta for Developers → your app → WhatsApp → Configuration → Webhook: paste this as the Callback URL with the verify token above, then subscribe to the messages field. Meta checks it straight away, so publish first.',
  },
  microsoft_teams: {
    mode: 'manual',
    where: 'Azure portal → your Azure Bot → Configuration → Messaging endpoint.',
  },
  google_chat: {
    mode: 'manual',
    where: 'Google Cloud console → Google Chat API → Configuration → Connection settings: choose HTTP endpoint URL and paste this.',
  },
  email: {
    mode: 'manual',
    sharedEmailRoute: true,
    where: 'resend.com → Webhooks → Add endpoint, for received email. One endpoint serves every email channel; mail is matched to this one by its receiving address.',
  },
  signal: {
    mode: 'manual',
    where: 'Set this as your bridge’s receive webhook, sending the incoming token above as a Bearer token.',
  },
  matrix: {
    mode: 'manual',
    where: 'Point your Matrix bridge at this URL to forward room messages, sending the incoming token above as a Bearer token.',
  },
  irc: {
    mode: 'manual',
    where: 'Set this as your bridge’s outgoing webhook, sending the incoming token above as a Bearer token.',
  },
  webhook: {
    mode: 'manual',
    where: 'Your system POSTs incoming messages here, signed with the shared secret above.',
  },
}

/**
 * The URL a platform delivers messages to for this channel: its endpoint
 * on the unified endpoint under the organization, `<api>/<org>/<endpoint>`,
 * the same URL the webhook registrar hands Telegram and Twilio. Email is
 * the exception: Resend allows one inbound webhook per account, so every
 * email channel shares `/channels/email/inbound` and is matched by its
 * receiving address.
 */
export function channelCallbackUrl(apiBase: string, orgSlug: string, channel: Pick<AgentChannel, 'type' | 'endpoint'>): string | null {
  const inbound = CHANNEL_INBOUND[channel.type]
  if (!inbound || inbound.mode === 'none') return null
  const base = apiBase.replace(/\/+$/, '')
  if (inbound.sharedEmailRoute) return `${base}/channels/email/inbound`
  return `${base}/${orgSlug}/${channel.endpoint.replace(/^\/+/, '')}`
}

const WEB_ADDRESS_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/
const RESERVED_WEB_ADDRESSES = ['www', 'api', 'app', 'admin', 'docs', 'status', 'staging', 'dev', 'chat', 'mail', 'assets', 'static', 'cdn', 'download', 'install']

/** Why a web chat address cannot be used, or null. Mirrors channelSlugError in the backend (channel-rules.ts). */
export function webChatAddressError(slug: string): string | null {
  const value = slug.trim().toLowerCase()
  if (!value) return 'Pick an address.'
  if (value.length < 3) return 'Must be at least 3 characters.'
  if (value.length > 63) return 'Must be 63 characters or fewer.'
  if (!WEB_ADDRESS_PATTERN.test(value)) return 'Use lowercase letters, numbers and hyphens. It cannot start or end with a hyphen.'
  if (RESERVED_WEB_ADDRESSES.includes(value)) return 'That address is reserved.'
  return null
}

/** The Slack app credentials a Slack channel installs with ("Add to Slack"). */
export const SLACK_APP_CONNECTOR_KEY = 'channel-slack-app'

/** Channels that talk to people, and so carry the AI disclosure switch. Mirrors carriesDisclosure in the backend. */
export function carriesDisclosure(type: ChannelType): boolean {
  return type === 'web' || type === 'widget' || isMessagingChannel(type)
}

/** The connector a channel's keys are filed under on Credentials, e.g. `channel-slack`. */
export function channelConnectorKey(type: ChannelType): string {
  const gatewayType: Partial<Record<ChannelType, string>> = { web: 'hosted_chat', widget: 'chat_widget' }
  return `channel-${(gatewayType[type] ?? type).replace(/_/g, '-')}`
}

/** The address a published web chat answers on: its slug, as a subdomain. */
export function webChatUrl(slug: string): string {
  return `https://${slug}.${hostedChatBaseDomain()}`
}

/** Where other agents reach an A2A channel: the JSON-RPC address and the agent card next to it. */
export function a2aAddresses(apiBase: string, orgSlug: string, endpoint: string): { endpoint: string; card: string } {
  const address = `${apiBase.replace(/\/+$/, '')}/${orgSlug}/${endpoint.replace(/^\/+/, '')}`
  return { endpoint: address, card: `${address}/.well-known/agent-card.json` }
}

/** The URL to register as the Slack app's redirect URL for "Add to Slack". */
export function slackInstallRedirectUrl(apiBase: string, gatewayId: string): string {
  return `${apiBase.replace(/\/+$/, '')}/gateways/${gatewayId}/install/slack/callback`
}

/** Mirrors BUNDLE_ID_PATTERN in the backend (channel-rules.ts). */
export const BUNDLE_ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9-]+)+$/

const unwrap = <T,>(payload: any): T => (payload?.data ?? payload) as T

const base = (agentId: string) => `/agents/${agentId}/channels`

export const agentChannelsApi = {
  list: (agentId: string) => apiGet(base(agentId)).then((r) => unwrap<AgentChannel[]>(r) ?? []),

  get: (agentId: string, channelId: string) =>
    apiGet(`${base(agentId)}/${channelId}`).then((r) => unwrap<AgentChannel>(r)),

  add: (
    agentId: string,
    body: { type: ChannelType; name?: string; slug?: string; configuration?: Record<string, any>; credentialId?: string | null },
  ) => apiPost(base(agentId), body).then((r) => unwrap<AgentChannel>(r)),

  /**
   * Change a channel. Send only what changed: the backend merges into the
   * stored settings, and a masked key sent back is ignored, never stored.
   */
  update: (
    agentId: string,
    channelId: string,
    body: {
      name?: string
      /** A web chat's address. */
      slug?: string
      configuration?: Record<string, any>
      credentialId?: string | null
      branding?: ChannelBranding | null
      visitorRules?: VisitorRules | null
    },
  ) => apiPatch(`${base(agentId)}/${channelId}`, body).then((r) => unwrap<AgentChannel>(r)),

  remove: (agentId: string, channelId: string) => apiDel(`${base(agentId)}/${channelId}`),

  /** What is stopping this channel from going live or being built, while it is still editable. */
  check: (agentId: string, channelId: string) =>
    apiGet(`${base(agentId)}/${channelId}/check`).then((r) => unwrap<ChannelCheck>(r)),

  publish: (agentId: string, channelId: string) =>
    apiPost(`${base(agentId)}/${channelId}/publish`, {}).then((r) => unwrap<AgentChannel>(r)),

  /** Stop it answering, keeping its settings and its address. */
  unpublish: (agentId: string, channelId: string) =>
    apiPost(`${base(agentId)}/${channelId}/unpublish`, {}).then((r) => unwrap<AgentChannel>(r)),

  platforms: (agentId: string, channelId: string) =>
    apiGet(`${base(agentId)}/${channelId}/platforms`).then((r) => unwrap<BuildPlatform[]>(r)),

  /** What this deployment can build and sign, read before offering a Build button. */
  capabilities: (agentId: string, channelId: string) =>
    apiGet(`${base(agentId)}/${channelId}/capabilities`).then((r) => unwrap<BuildCapabilities>(r)),

  requestBuild: (
    agentId: string,
    channelId: string,
    body: { platform: string; version?: string; macPackaging?: 'zip' | 'dmg' },
  ) => apiPost(`${base(agentId)}/${channelId}/builds`, body).then((r) => unwrap<AppBuild>(r)),

  builds: (agentId: string, channelId: string) =>
    apiGet(`${base(agentId)}/${channelId}/builds`).then((r) => unwrap<AppBuild[]>(r) ?? []),

  /**
   * Where to fetch a finished download. Object storage answers with its own
   * absolute URL; a deployment that cannot presign answers with a path on
   * the API, resolved against the API host rather than the dashboard.
   */
  downloadUrl: (agentId: string, channelId: string, buildId: string) =>
    apiGet(`${base(agentId)}/${channelId}/builds/${buildId}/download`).then((r) => {
      const url = unwrap<{ url: string }>(r).url
      return /^https?:\/\//.test(url) ? url : `${getApiBaseUrl()}${url}`
    }),

  publicSettings: (agentId: string) =>
    apiGet(`/agents/${agentId}/public-settings`).then((r) => unwrap<PublicSettings>(r)),

  updatePublicSettings: (agentId: string, body: { branding?: ChannelBranding | null; visitorRules?: VisitorRules | null }) =>
    apiPatch(`/agents/${agentId}/public-settings`, body).then((r) => unwrap<PublicSettings>(r)),

  /** What the agent's shared allowance, and each channel with its own, has spent. */
  spend: (agentId: string) =>
    apiGet(`/agents/${agentId}/public-settings/spend`).then((r) =>
      unwrap<{ agent: SpendStatus; channels: Array<{ channelId: string; status: SpendStatus }> }>(r),
    ),
}

// -- Visitor data ----------------------------------------------------------
//
// An owner or admin answering one person's request for their data: look
// them up on the agent's channels, send them a copy, or delete it.

/** Channels people talk to the agent on, where a data request can find them. */
export function holdsVisitorData(type: ChannelType): boolean {
  return type === 'web' || type === 'widget' || type === 'a2a' || isMessagingChannel(type)
}

/** What identifies a person on a channel, in the words an owner knows it by. */
export interface PersonIdentifierHint {
  label: string
  placeholder: string
  hint: string
}

const PHONE_HINT: PersonIdentifierHint = {
  label: 'Their phone number',
  placeholder: '+1 415 555 0100',
  hint: 'With the country code. Spaces and dashes do not matter.',
}

const SENDER_HINT: PersonIdentifierHint = {
  label: 'How the channel knows them',
  placeholder: 'user-123',
  hint: 'The id the platform sends with their messages.',
}

/** Looking on every channel at once. */
export const ANY_CHANNEL_HINT: PersonIdentifierHint = {
  label: 'Their email address, phone number or id',
  placeholder: 'name@example.com',
  hint: 'Each channel looks for it the way it knows people: an email on the web chat, a phone number on SMS, a member id on Slack.',
}

export const PERSON_IDENTIFIER_HINTS: Partial<Record<ChannelType, PersonIdentifierHint>> = {
  web: {
    label: 'Their email address',
    placeholder: 'name@example.com',
    hint: 'The email they signed in with, or the visitor id in the file they downloaded from the chat.',
  },
  widget: {
    label: 'Their conversation id',
    placeholder: 'The threadId in their download',
    hint: 'The chat bubble has no sign-in, so the conversation is the person. The id is in the file they download from it.',
  },
  a2a: {
    label: 'The key or client id of the calling agent',
    placeholder: 'key id or OAuth client id',
    hint: 'The API key id or OAuth client the other agent used to call this one.',
  },
  slack: { label: 'Their Slack member id', placeholder: 'U012ABCDEF', hint: 'In Slack: their profile, then More, then Copy member ID.' },
  discord: { label: 'Their Discord user id', placeholder: '80351110224678912', hint: 'With developer mode on: right-click them, then Copy User ID.' },
  telegram: { label: 'Their Telegram user id', placeholder: '123456789', hint: 'The number Telegram gives their account, not their @name.' },
  whatsapp: PHONE_HINT,
  whatsapp_cloud: PHONE_HINT,
  sms: PHONE_HINT,
  signal: PHONE_HINT,
  imessage_sendblue: { ...PHONE_HINT, label: 'Their phone number or email', hint: 'The number or Apple ID email they wrote from.' },
  imessage_loopmessage: { ...PHONE_HINT, label: 'Their phone number or email', hint: 'The number or Apple ID email they wrote from.' },
  email: { label: 'Their email address', placeholder: 'name@example.com', hint: 'The address they wrote from.' },
  microsoft_teams: { label: 'Their Teams user id', placeholder: '29:1abc…', hint: 'The id Teams sends for them.' },
  google_chat: { label: 'Their Google Chat user', placeholder: 'users/1234567890', hint: 'The users/… name Google Chat sends for them.' },
  matrix: { label: 'Their Matrix id', placeholder: '@name:example.org', hint: 'Their full Matrix id.' },
  irc: { label: 'Their nick', placeholder: 'nick', hint: 'The nick they used.' },
  webhook: SENDER_HINT,
}

/** One person, as the owner knows them, on one channel or all of them. */
export interface VisitorDataRequest {
  /** Every channel people talk to when left out. */
  channelId?: string
  id: string
}

/** What the agent keeps about them, in counts and dates. */
export interface VisitorDataSummary {
  found: boolean
  conversations: number
  messages: number
  firstAt: string | null
  lastAt: string | null
  memories: number
  files: number
  storedReplies: number
  /** Messages they sent that the agent never answered (over a limit, refused). */
  unanswered: number
  runs: number
  recent: Array<{ id: string; title: string | null; messages: number; firstAt: string | null; lastAt: string | null }>
  /** The channels they were found on. */
  channels: Array<{ id: string; name: string; type: ChannelType }>
}

/** What a deletion removed. */
export interface VisitorErasure {
  conversations: number
  messages: number
  runs: number
  toolCalls: number
  memories: number
  files: number
  storedReplies: number
  /** Messages they sent that the agent never answered. */
  unanswered: number
  visitors: number
  /** Memories in an outside memory service it could not reach yet; retried every hour. */
  memoriesPending: number
}

export const visitorDataApi = {
  lookup: (agentId: string, request: VisitorDataRequest) =>
    apiPost(`/agents/${agentId}/visitor-data/lookup`, request).then((r) => unwrap<VisitorDataSummary>(r)),

  /** Everything kept about them, as the JSON file they are sent. */
  export: (agentId: string, request: VisitorDataRequest) =>
    apiPost<Record<string, unknown>>(`/agents/${agentId}/visitor-data/export`, request),

  erase: (agentId: string, request: VisitorDataRequest) =>
    apiPost(`/agents/${agentId}/visitor-data/erase`, request).then((r) => unwrap<VisitorErasure>(r)),
}

/** The agent channel a gateway answers for, as the gateway page shows it. */
export interface GatewayManagedBy {
  agent: { id: string; name: string }
  channel: { id: string; type: ChannelType }
}

export const channelLinkApi = {
  /** The channel a gateway answers for, or null for one no channel owns. */
  channelForGateway: (gatewayId: string) =>
    apiGet(`/gateways/${gatewayId}/channel`).then((r: any) => (r?.data !== undefined ? r.data : r) as GatewayManagedBy | null),
}
