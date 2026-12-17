import type { NextFunction, Request, Response } from 'express';

import {
  REQUEST_ID_HEADER,
  TIME_ZONE_HEADER,
  newRequestId,
  runWithRequestContext,
  sanitizeInboundRequestId,
} from '../request-context';
import { isKnownTimeZone } from '../utils/current-time';

/**
 * Mints the correlation id for an inbound request and opens the
 * AsyncLocalStorage scope everything downstream reads from.
 *
 * Installed as the first middleware in `bootstrap()` so that every
 * later middleware, guard, interceptor, handler and exception filter
 * runs inside the scope. The id is echoed as `X-Request-Id` before the
 * handler runs, so it is on the response even when the handler throws
 * and the global filter answers instead.
 *
 * An inbound `x-request-id` is honoured when it is well-formed, so a
 * proxy or a client retry keeps one id across hops; anything else is
 * replaced with a fresh uuid rather than trusted into a log line.
 */
export function requestContextMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const inbound = sanitizeInboundRequestId(req.headers?.[REQUEST_ID_HEADER]);
  const requestId = inbound ?? newRequestId();

  // Make it reachable from plain `req` too: a few express-level helpers
  // (RequestLog.fromHttpRequest) and third-party middleware see only the
  // request object, never our storage.
  (req as Record<string, any>).requestId = requestId;
  try {
    res.setHeader('X-Request-Id', requestId);
  } catch {
    // Headers already sent (an earlier middleware answered) — the id is
    // still on the request and in the scope, which is what logs read.
  }

  // The browser's time zone, when it sent a real one: a run this request
  // starts is told the date on that clock (OrganizationTimeZoneService.zoneFor).
  const timeZone = inboundTimeZone(req.headers?.[TIME_ZONE_HEADER]);
  runWithRequestContext({ requestId, ...(timeZone ? { clock: { timeZone } } : {}) }, () => next());
}

/** An inbound time zone header, when it names a time zone this runtime knows; else undefined. */
export function inboundTimeZone(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const zone = raw.trim();
  return zone.length <= 64 && isKnownTimeZone(zone) ? zone : undefined;
}
