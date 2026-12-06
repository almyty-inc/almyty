/**
 * ALLOW_INSECURE_HTTP: a self-hosted install served over plain HTTP.
 *
 * By default the backend assumes HTTPS in production: helmet sends HSTS and
 * the CSP `upgrade-insecure-requests` directive, and session cookies carry
 * `Secure`. On `http://192.168.1.20:3000` that combination makes the browser
 * rewrite every script and API request to https (which nothing answers) and
 * drop the session cookie, so the page stays blank or sign-in loops.
 *
 * Setting ALLOW_INSECURE_HTTP=true (also `1` or `yes`) drops exactly those
 * three: HSTS, upgrade-insecure-requests and the cookie `Secure` flag. Use it
 * only for an install reached over a trusted network or behind a proxy that
 * terminates TLS without forwarding the scheme. Unset (the default, and what
 * almyty's own deployments run with) changes nothing.
 */
export const ALLOW_INSECURE_HTTP_ENV = 'ALLOW_INSECURE_HTTP';

export function allowInsecureHttp(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[ALLOW_INSECURE_HTTP_ENV] ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

/**
 * Whether a session cookie gets the `Secure` flag: in production, unless the
 * install opted into plain HTTP.
 */
export function secureCookies(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' && !allowInsecureHttp(env);
}
