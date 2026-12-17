import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { browserTimeZone, timeZoneHeaders } from '@/lib/browser-time-zone'

/**
 * A Berlin user at 00:33 on Thursday was told "Wednesday" by their agent:
 * the server knew only UTC. Every call from the dashboard and the hosted
 * chat now says which time zone the browser is in.
 */
describe('the browser tells the API its time zone', () => {
  afterEach(() => vi.restoreAllMocks())

  it('reads the IANA zone the browser resolves', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Europe/Berlin' } as any)
    expect(browserTimeZone()).toBe('Europe/Berlin')
    expect(timeZoneHeaders()).toEqual({ 'X-Time-Zone': 'Europe/Berlin' })
  })

  it('sends no header when the browser does not say', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: '' } as any)
    expect(timeZoneHeaders()).toEqual({})
  })

  // axios is mocked in the test setup, so the clients are read as source:
  // each is built with the header among its defaults.
  it('the dashboard and hosted chat clients send it on every call', () => {
    for (const file of ['api.ts', 'hosted-chat.ts']) {
      const src = readFileSync(join(__dirname, '..', file), 'utf8')
      expect(src).toContain("import { timeZoneHeaders } from '@/lib/browser-time-zone'")
      expect(src).toMatch(/axios\.create\(\{[\s\S]*?headers: \{[\s\S]*?\.\.\.timeZoneHeaders\(\)/)
    }
  })
})
