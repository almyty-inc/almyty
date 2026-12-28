import { afterEach, describe, it, expect } from 'vitest'

import { SIGNUP_ATTRIBUTION_MAX_LENGTH, readSignupAttribution } from '../signup-attribution'

const read = (query: string) => readSignupAttribution(new URLSearchParams(query))

describe('readSignupAttribution', () => {
  afterEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it('keeps all five keys', () => {
    expect(
      read('utm_source=newsletter&utm_medium=email&utm_campaign=launch-2026&utm_content=hero.cta&cta=start_free'),
    ).toEqual({
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_campaign: 'launch-2026',
      utm_content: 'hero.cta',
      cta: 'start_free',
    })
  })

  it('allows letters, digits, space and _ - . + ~ : /', () => {
    expect(read('utm_source=' + encodeURIComponent('a Z 9_-.+~:/'))).toEqual({ utm_source: 'a Z 9_-.+~:/' })
  })

  it('ignores a query parameter that is not one of the keys', () => {
    expect(read('utm_source=x&utm_term=y&ref=z')).toEqual({ utm_source: 'x' })
    expect(read('ref=z')).toBeUndefined()
  })

  it('drops a value with a disallowed character', () => {
    expect(read('utm_source=' + encodeURIComponent('<script>') + '&utm_medium=ok')).toEqual({ utm_medium: 'ok' })
    expect(read('cta=' + encodeURIComponent('say "hi"'))).toBeUndefined()
  })

  it('cuts a long value to the cap', () => {
    expect(SIGNUP_ATTRIBUTION_MAX_LENGTH).toBe(100)
    expect(read('utm_campaign=' + 'a'.repeat(150))).toEqual({ utm_campaign: 'a'.repeat(100) })
  })

  it('trims surrounding whitespace', () => {
    expect(read('utm_source=' + encodeURIComponent('  newsletter  '))).toEqual({ utm_source: 'newsletter' })
  })

  it('drops a whitespace-only value', () => {
    expect(read('cta=' + encodeURIComponent('   '))).toBeUndefined()
  })

  it('returns undefined for an empty query', () => {
    expect(read('')).toBeUndefined()
  })

  it('stores nothing', () => {
    read('utm_source=newsletter&cta=start')
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    expect(document.cookie).toBe('')
  })

  // The website's buttons link to /auth/register with no utm_* at all, so
  // every sign-up arrived with no attribution. The referring page's host
  // stands in for utm_source when the link names none.
  it('falls back to the referring host for utm_source, host only', () => {
    const params = new URLSearchParams('')
    expect(readSignupAttribution(params, 'https://almyty.com/use-cases/personal-assistant?x=1', 'https://app.almyty.com')).toEqual({
      utm_source: 'almyty.com',
    })
  })

  it('an explicit utm_source wins over the referrer; the app itself and odd schemes are no source', () => {
    expect(readSignupAttribution(new URLSearchParams('utm_source=newsletter'), 'https://almyty.com/', 'https://app.almyty.com')).toEqual({ utm_source: 'newsletter' })
    expect(readSignupAttribution(new URLSearchParams(''), 'https://app.almyty.com/auth/login', 'https://app.almyty.com')).toBeUndefined()
    expect(readSignupAttribution(new URLSearchParams(''), 'javascript:alert(1)', 'https://app.almyty.com')).toBeUndefined()
    expect(readSignupAttribution(new URLSearchParams(''), '', 'https://app.almyty.com')).toBeUndefined()
  })
})
