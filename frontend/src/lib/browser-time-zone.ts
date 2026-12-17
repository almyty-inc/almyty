/**
 * The browser's time zone (an IANA name such as Europe/Berlin), sent with
 * every API call as `X-Time-Zone`. A run started from here is told the date
 * on this clock instead of the server's UTC: a Berlin user at 00:33 on
 * Thursday was told it was Wednesday. The server ignores a value that is
 * not a real zone.
 */
export const TIME_ZONE_HEADER = 'X-Time-Zone'

export function browserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone ? zone : undefined
  } catch {
    return undefined
  }
}

/** The header that carries it, or none when the browser does not say. */
export function timeZoneHeaders(): Record<string, string> {
  const zone = browserTimeZone()
  return zone ? { [TIME_ZONE_HEADER]: zone } : {}
}
