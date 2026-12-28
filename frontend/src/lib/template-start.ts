/**
 * A "Build this" link carries the chosen example as `?template=<id>`
 * (`/auth/register?template=ask-me-first`, or `/auth/login?template=…` for
 * someone who already has an account). The id rides along in the URL only,
 * through sign-up, the confirmation email (often opened in a new tab) and
 * sign-in, and ends at `/start/<id>`, the page that makes the person's own
 * draft from it. Nothing is stored in the browser.
 *
 * Only the shape is checked here; the backend uses an id only when it is in
 * its template catalog, and an unknown one leads to an empty new agent.
 */
const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

export const START_PATH_PREFIX = '/start/'

/** The template id in a `template` query value, or null when it is missing or malformed. */
export function readTemplateId(raw: string | null | undefined): string | null {
  const value = raw?.trim().toLowerCase()
  return value && TEMPLATE_ID.test(value) ? value : null
}

/**
 * `settings=travelMinutes:60`: what the visitor changed on the try page,
 * as `key:number` pairs separated by commas. Only that shape passes; the
 * backend keeps only the numbers the template declares, within bounds.
 */
const SETTINGS = /^[A-Za-z][A-Za-z0-9]{0,39}:\d{1,6}(,[A-Za-z][A-Za-z0-9]{0,39}:\d{1,6}){0,9}$/

export function readTemplateSettings(raw: string | null | undefined): string | null {
  const value = raw?.trim()
  return value && SETTINGS.test(value) ? value : null
}

/** `travelMinutes:60` as { travelMinutes: 60 }. */
export function parseTemplateSettings(encoded: string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const pair of readTemplateSettings(encoded)?.split(',') ?? []) {
    const [key, value] = pair.split(':')
    out[key] = Number(value)
  }
  return out
}

/**
 * `handoff=<token>`: a try page's sealed token of what the visitor changed
 * there (backend gateways/channels/template-handoff.ts). Opaque here: only
 * its base64url shape is checked; the backend opens it, and a foreign,
 * changed or expired token carries nothing.
 */
const HANDOFF = /^[A-Za-z0-9_-]{40,2048}$/

export function readHandoff(raw: string | null | undefined): string | null {
  const value = raw?.trim()
  return value && HANDOFF.test(value) ? value : null
}

/** Where a signed-in person goes to get their draft of this template. */
export function templateStartPath(templateId: string, settings?: string | null, handoff?: string | null): string {
  const params = new URLSearchParams()
  const s = readTemplateSettings(settings)
  if (s) params.set('settings', s)
  const h = readHandoff(handoff)
  if (h) params.set('handoff', h)
  const query = params.toString()
  return `${START_PATH_PREFIX}${encodeURIComponent(templateId)}${query ? `?${query}` : ''}`
}

/** The template id in a `/start/<id>` path (a returnTo), or null. */
export function templateFromStartPath(path: string | null | undefined): string | null {
  if (!path?.startsWith(START_PATH_PREFIX)) return null
  const rest = path.slice(START_PATH_PREFIX.length).split(/[?#/]/)[0]
  try {
    return readTemplateId(decodeURIComponent(rest))
  } catch {
    return null
  }
}

function startPathQuery(path: string | null | undefined): URLSearchParams | null {
  if (!templateFromStartPath(path)) return null
  const query = path!.split('?')[1]?.split('#')[0]
  return query ? new URLSearchParams(query) : null
}

/** The settings in a `/start/<id>?settings=…` path, or null. */
export function settingsFromStartPath(path: string | null | undefined): string | null {
  return readTemplateSettings(startPathQuery(path)?.get('settings'))
}

/** The handoff token in a `/start/<id>?handoff=…` path, or null. */
export function handoffFromStartPath(path: string | null | undefined): string | null {
  return readHandoff(startPathQuery(path)?.get('handoff'))
}

/** The sign-in page that comes back to `/start/<id>` afterwards. */
export function signInForTemplate(templateId: string, settings?: string | null, handoff?: string | null): string {
  return `/auth/login?returnTo=${encodeURIComponent(templateStartPath(templateId, settings, handoff))}`
}
