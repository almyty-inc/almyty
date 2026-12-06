import type { NextFunction, Request, Response } from 'express';

import { slugFromHost } from '../../modules/gateways/channels/hosted-chat.config';

/**
 * Search engines. The API (api.almyty.com and its staging/dev twins) and,
 * in the single all-in-one image, the dashboard this process also serves
 * must stay out of search results. A tenant's hosted chat app is the one
 * public page we serve, and is left exactly as it was: no header.
 *
 * Every response but a hosted chat one carries `X-Robots-Tag: noindex,
 * nofollow`, and GET /robots.txt answers in plain text. The robots.txt
 * allows crawling on purpose: a crawler only reads the noindex on a URL it
 * may fetch, and a Disallow would keep already-indexed URLs in the index.
 *
 * The frontend container does the same for the dashboard in nginx
 * (frontend/nginx-security-headers.inc, the map in docker-entrypoint.sh).
 */
export const X_ROBOTS_TAG = 'noindex, nofollow';
export const ROBOTS_TXT = 'User-agent: *\nAllow: /\n';

/** The public hosted-chat routes (HostedChatController and its auth controllers). */
const HOSTED_CHAT_PATH = /^\/public\/chat(\/|$)/;

/**
 * True for a request a hosted chat app made or is: one that arrived for a
 * tenant host ({slug}.<base domain>; behind the ingress that is the
 * X-Forwarded-Host, in the single image the Host), or one on the public chat
 * routes, which is also how a chat on a tenant's own domain reaches us.
 */
export function isHostedChatRequest(req: Pick<Request, 'headers' | 'path'>): boolean {
  const forwarded = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim();
  const host = forwarded || String(req.headers.host ?? '');
  if (slugFromHost(host) !== null) return true;
  return HOSTED_CHAT_PATH.test(req.path || '');
}

export function searchIndexingMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!isHostedChatRequest(req)) {
    res.setHeader('X-Robots-Tag', X_ROBOTS_TAG);
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/robots.txt') {
    res.status(200).type('text/plain; charset=utf-8').send(ROBOTS_TXT);
    return;
  }
  next();
}
