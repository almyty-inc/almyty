/**
 * Where a sign-up came from, read from the register page's own URL: the
 * marketing site links to /auth/register?utm_source=…&cta=…, and the page
 * sends these values with the form. Nothing here is stored: no cookie, no
 * localStorage, no sessionStorage. Reload the page without them and they
 * are gone.
 *
 * `template` is the example a "Build this" link chose; the backend keeps it
 * only when it is a catalog id.
 *
 * Same keys, cap and alphabet as the backend
 * (backend/src/modules/product-analytics/signup-attribution.ts), which
 * checks them again and is the one that counts; a spec there keeps the two
 * lists equal.
 */
export const SIGNUP_ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'cta', 'template', 'template_settings'] as const

export type SignupAttributionKey = (typeof SIGNUP_ATTRIBUTION_KEYS)[number]
// `template_handoff` is a try page's sealed token, sent with the form only:
// the backend opens it into `template_settings` and never stores it.
export type SignupAttribution = Partial<Record<SignupAttributionKey, string>> & { template_handoff?: string }

export const SIGNUP_ATTRIBUTION_MAX_LENGTH = 100

/** Letters, digits, space and `_ - . + ~ : /`. */
const ALLOWED = /^[A-Za-z0-9 _.+~:/-]+$/

/**
 * The whitelisted, capped attribution in the query, or undefined when it
 * carries none.
 *
 * `referrer` (document.referrer): when the link names no utm_source, the
 * host of the page it was on stands in for it, so a plain link from the
 * website or a post still says where the sign-up came from. Only the host:
 * no path or query of the other page is kept. The app's own pages are not
 * a source.
 */
export function readSignupAttribution(
  params: URLSearchParams,
  referrer?: string,
  ownOrigin: string = typeof window === 'undefined' ? '' : window.location.origin,
): SignupAttribution | undefined {
  const out: SignupAttribution = {}
  for (const key of SIGNUP_ATTRIBUTION_KEYS) {
    const value = params.get(key)?.trim().slice(0, SIGNUP_ATTRIBUTION_MAX_LENGTH).trim()
    if (!value || !ALLOWED.test(value)) continue
    out[key] = value
  }
  if (!out.utm_source) {
    const host = referrerHost(referrer, ownOrigin)
    if (host) out.utm_source = host
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function referrerHost(referrer: string | undefined, ownOrigin: string): string | null {
  if (!referrer) return null
  try {
    const url = new URL(referrer)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.origin === ownOrigin) return null
    const host = url.hostname.slice(0, SIGNUP_ATTRIBUTION_MAX_LENGTH)
    return ALLOWED.test(host) ? host : null
  } catch {
    return null
  }
}