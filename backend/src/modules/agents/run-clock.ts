/**
 * Whose clock a run's models are told the date on (common/utils/current-time.ts).
 * A Berlin user at 00:33 on Thursday 17 December was told "Wednesday" by a
 * run that knew only UTC, and planned the week from the wrong day.
 *
 * A run carries the time zone it was asked in as `metadata.timeZone`: the
 * browser's (the dashboard and hosted chat send it, TIME_ZONE_HEADER), its
 * schedule's, or its parent run's. Each step puts it, and the person the
 * run is for, in the scope (`clock`), and the model call resolves the zone
 * from there: that zone, else the person's profile zone, else the
 * organization's, else UTC (OrganizationTimeZoneService.zoneFor).
 */
import { getRequestContext, type RequestContextStore } from '../../common/request-context';
import { isKnownTimeZone } from '../../common/utils/current-time';

/**
 * `metadata` with the time zone the run is asked in: the one it names, or
 * the one the scope carries (the browser's, a parent run's). A value that
 * is not a known zone is dropped, never stored.
 */
export function withAskedTimeZone(metadata: Record<string, any> | null | undefined): Record<string, any> {
  const { timeZone: named, ...rest } = metadata ?? {};
  const zone = [named, getRequestContext()?.clock?.timeZone].find(isKnownTimeZone);
  return zone ? { ...rest, timeZone: zone } : rest;
}

/** The scope's clock for a run's steps: the zone it was asked in, and the person it is for. */
export function runClock(run: { metadata?: Record<string, any> | null; userId?: string | null }): NonNullable<RequestContextStore['clock']> {
  const zone = run.metadata?.timeZone;
  return { timeZone: isKnownTimeZone(zone) ? zone : null, userId: run.userId ?? null };
}
