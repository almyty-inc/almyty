/**
 * Where a run came from, as the run page and the Runs list say it:
 * "Started from: OpenCode (OpenAI-compatible)", "Started from: almyty chat".
 *
 * The server stamps `metadata.source` (the surface: `openai_compat`,
 * `anthropic_messages`, `mcp`, `chat_cli`, `acp` (an editor, through the ACP server), `a2a`, `web_chat`, a messaging
 * channel's type) and, for API callers, `metadata.client` (named from the
 * caller's User-Agent). A scheduled or always-on run says so with
 * `metadata.triggerType`; a run a teammate or a parent run started has a
 * `parentRunId`. Null when the run says nothing about where it came from.
 */

const SOURCE_LABELS: Record<string, string> = {
  openai_compat: 'OpenAI-compatible API',
  anthropic_messages: 'Anthropic-compatible API',
  mcp: 'MCP',
  chat_cli: 'almyty chat',
  acp: 'Editor (ACP)',
  a2a: 'A2A',
  web_chat: 'Web chat',
  hosted_chat: 'Web chat',
  chat_widget: 'Chat widget',
  widget: 'Chat widget',
  api: 'API',
  schedule: 'Schedule',
  scheduled: 'Schedule',
  always_on: 'Always on',
  webhook: 'Webhook',
  manual: 'Dashboard',
  try_it: 'Try it',
  chat: 'Dashboard chat',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  whatsapp_cloud: 'WhatsApp',
  sms: 'SMS',
  imessage_sendblue: 'iMessage',
  imessage_loopmessage: 'iMessage',
  teams: 'Microsoft Teams',
  microsoft_teams: 'Microsoft Teams',
  google_chat: 'Google Chat',
  signal: 'Signal',
  matrix: 'Matrix',
  irc: 'IRC',
  email: 'Email',
}

/** The short protocol name a client is shown beside: "OpenCode (OpenAI-compatible)". */
const PROTOCOL_SHORT: Record<string, string> = {
  openai_compat: 'OpenAI-compatible',
  anthropic_messages: 'Anthropic-compatible',
  mcp: 'MCP',
  api: 'API',
  a2a: 'A2A',
  acp: 'ACP',
}

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

export function runStartedFrom(run: { metadata?: Record<string, any> | null; parentRunId?: string | null }): string | null {
  const meta = run.metadata ?? {}
  const source = typeof meta.source === 'string' && meta.source.trim() ? meta.source.trim() : null
  const trigger = typeof meta.triggerType === 'string' && meta.triggerType.trim() ? meta.triggerType.trim() : null
  const client = typeof meta.client?.name === 'string' && meta.client.name.trim() ? meta.client.name.trim() : null

  if (source) {
    const label = sourceLabel(source)
    if (client && client !== label) return `${client} (${PROTOCOL_SHORT[source] ?? label})`
    return label
  }
  if (trigger && trigger !== 'api') return sourceLabel(trigger)
  if (run.parentRunId) return 'Another run'
  if (trigger) return client ? `${client} (API)` : 'API'
  return null
}
