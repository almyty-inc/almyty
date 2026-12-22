/**
 * What a run was asked, as one line of text for a list.
 *
 * A run's input is stored as an object, almost always `{ message: "..." }`.
 * Lists used to print it as JSON, so people read `{"message":"Sites: ...`
 * where they expected the question they typed.
 */
export function runInputPreview(input: unknown, max = 120): string {
  const text = inputText(input)
  if (!text) return '--'
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function inputText(input: unknown): string {
  if (input === null || input === undefined) return ''
  if (typeof input === 'string') return input
  if (typeof input !== 'object') return String(input)
  const obj = input as Record<string, unknown>
  for (const key of ['message', 'prompt', 'query', 'question', 'text', 'input']) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  // Several named fields: "city: Berlin · days: 3", never braces and quotes.
  const parts = Object.entries(obj)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
  return parts.join(' · ')
}

/** What a run was asked, whole, line breaks kept: the run view shows it as plain text. Empty when it was asked nothing. */
export function runInputText(input: unknown): string {
  return inputText(input).trim()
}

const WAKE_PROMPT = 'You are always on, and something woke you.'
const WAKE_LIST = 'What happened since you last worked (oldest first):'

/**
 * What woke an always-on run, for the Runs list and the top of the run
 * view: "Woken by the timer (every 60 minutes)", "Woken by Webhook
 * "GitHub": opened, "Refund never arrived"". Every wake run's input starts
 * with the same prompt, so the list read "You are always on, and
 * something…" on every row. The server says it (`metadata.wokenBy`); a run
 * without that is read from the wake list in its input. Null for any other run.
 */
export function runWokenBy(run: { input?: unknown; metadata?: Record<string, any> | null }): string | null {
  const said = run.metadata?.wokenBy
  if (typeof said === 'string' && said.trim()) return said.trim()
  const text = inputText(run.input)
  if (!text.startsWith(WAKE_PROMPT)) return null
  const at = text.indexOf(WAKE_LIST)
  if (at < 0) return 'Woken'
  const items: string[] = []
  for (const line of text.slice(at + WAKE_LIST.length).split('\n')) {
    if (line.startsWith('- ')) items.push(line.slice(2).replace(/^\d{2}:\d{2} UTC, /, '').trim())
    else if (items.length && line.trim() && !line.startsWith(' ')) break
  }
  const first = items.find((i) => i && i !== 'nothing new')
  if (!first) return 'Woken'
  const what = /^your owner wrote: /.test(first) ? `your owner: ${first.replace(/^your owner wrote: /, '')}` : first
  return `Woken by ${what}${items.length > 1 ? ` (and ${items.length - 1} more)` : ''}`
}

/**
 * A run's line in a list: what woke it for an always-on run, else what it
 * was asked. A run from an OpenAI- or Anthropic-compatible client carries
 * the whole conversation as its input; the list shows its last question
 * (`metadata.question`), not "[user] ... [assistant] ...".
 */
export function runListLine(run: { input?: unknown; metadata?: Record<string, any> | null }, max = 120): string {
  const woke = runWokenBy(run)
  const question = typeof run.metadata?.question === 'string' && run.metadata.question.trim() ? run.metadata.question : null
  if (!woke) return runInputPreview(question ?? run.input, max)
  const line = woke.replace(/\s+/g, ' ')
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
