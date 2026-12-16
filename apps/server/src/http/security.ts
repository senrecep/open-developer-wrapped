import type { MiddlewareHandler } from 'hono';
import { TURNSTILE_ORIGIN } from '../lookup/turnstile.js';
import { LOOKUP_PAGE_PREFIX } from './spa.js';

/**
 * sha256 of the one `<style>` element @number-flow/react (number-flow 0.6.2) appends to each element's shadow root:
 * the third string of `buildStyles('-react')` from 'number-flow/csp'. A hash, never 'unsafe-inline'; security.test.ts
 * recomputes it from the installed package, so an upgrade that changes the styles fails loudly.
 */
export const NUMBER_FLOW_STYLE_HASH = "'sha256-HR6/MuuYfB8aijiNP5MPm3YOR8WqVmL7UkE3Q8OslTs='";

/**
 * Content-Security-Policy for the SPA and every API response (report §11.7). The Vite build emits external module
 * scripts and stylesheets only, so neither scripts nor styles need 'unsafe-inline'. The only inline style allowed is
 * NumberFlow's shadow-root stylesheet, by hash.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'sha256-HR6/MuuYfB8aijiNP5MPm3YOR8WqVmL7UkE3Q8OslTs='",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

/**
 * {@link CONTENT_SECURITY_POLICY} with the Turnstile widget allowed (ODW_PUBLIC_LOOKUP=on with a site key): its script
 * and its challenge frame load from {@link TURNSTILE_ORIGIN}. Nothing else changes. Only the `/lookup` pages get it.
 */
export const TURNSTILE_CONTENT_SECURITY_POLICY = CONTENT_SECURITY_POLICY.replace("script-src 'self'", `script-src 'self' ${TURNSTILE_ORIGIN}`).replace(
  "object-src 'none'",
  `frame-src ${TURNSTILE_ORIGIN}; object-src 'none'`,
);

export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()';
export const HSTS = 'max-age=31536000';

/**
 * Path prefix of the public embeds (published share cards as SVG/PNG, meant to be loaded by other sites). They get a
 * policy that allows nothing at all and a cross-origin resource policy; every other path keeps the SPA headers.
 */
export const EMBED_PATH_PREFIX = '/embed/';

/** CSP of an embed response: an image document that may load, run, frame and style nothing. */
export const EMBED_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

/** CSP of the operator's privacy page (ODW_PRIVACY_FILE): static HTML and inline styles, no scripts at all. */
export const PRIVACY_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Adds the security headers to every response, including errors and 404s. HSTS only when served over https.
 * `turnstile` (public lookup with a challenge) allows the Turnstile widget in the CSP of the `/lookup` pages only;
 * absent or false, and every other path, keeps the v1.2.5 policy byte for byte.
 */
export function securityHeaders(options: { secure: boolean; turnstile?: boolean; privacyPage?: boolean }): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    const embed = c.req.path.startsWith(EMBED_PATH_PREFIX);
    const lookupPage = c.req.path === LOOKUP_PAGE_PREFIX || c.req.path.startsWith(`${LOOKUP_PAGE_PREFIX}/`);
    const policy = options.turnstile === true && lookupPage ? TURNSTILE_CONTENT_SECURITY_POLICY : CONTENT_SECURITY_POLICY;
    const privacy = options.privacyPage === true && c.req.path === '/privacy';
    h.set('Content-Security-Policy', embed ? EMBED_CONTENT_SECURITY_POLICY : privacy ? PRIVACY_CONTENT_SECURITY_POLICY : policy);
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('X-Frame-Options', 'DENY');
    h.set('Permissions-Policy', PERMISSIONS_POLICY);
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Resource-Policy', embed ? 'cross-origin' : 'same-origin');
    if (options.secure) h.set('Strict-Transport-Security', HSTS);
  };
}

/** True when `host` (lower-case `name[:port]`) is allowed: exact match, or an entry without port matching the name. */
export function isAllowedHost(host: string, allowedHosts: readonly string[]): boolean {
  const h = host.toLowerCase();
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : (h.split(':')[0] ?? h);
  return allowedHosts.some((a) => a === h || (!/:\d+$/.test(a) && a === name));
}

/**
 * Host header allow-list (DNS rebinding defence). `/healthz` is exempt so container health checks against
 * 127.0.0.1 work; it exposes nothing but `{status}`.
 */
export function hostGuard(allowedHosts: readonly string[]): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.path === '/healthz') return next();
    let host: string;
    try {
      host = c.req.header('host') ?? new URL(c.req.url).host;
    } catch {
      return c.json({ error: 'invalid_host' }, 400);
    }
    if (!isAllowedHost(host, allowedHosts)) return c.json({ error: 'invalid_host' }, 400);
    return next();
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence for every state-changing request (report §11.7): the `Origin` header must equal the ODW_PUBLIC_URL
 * origin exactly. A missing Origin is rejected too (browsers always send it on cross-origin and same-origin POSTs).
 * Better Auth's own origin check runs as a second layer on `/api/auth/*`.
 */
export function csrfGuard(publicOrigin: string): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const origin = c.req.header('origin');
    if (origin === undefined || origin !== publicOrigin) return c.json({ error: 'csrf' }, 403);
    return next();
  };
}

/** True when `value` (an Origin or Referer header) has exactly the `publicOrigin` origin. `null` and unparseable never match. */
export function matchesPublicOrigin(value: string, publicOrigin: string): boolean {
  if (value === 'null') return false;
  try {
    return new URL(value).origin === publicOrigin;
  } catch {
    return false;
  }
}

/**
 * True when browsers treat `publicOrigin` as a secure context and therefore send fetch metadata (`Sec-Fetch-Site`):
 * an https origin, or a loopback host (localhost, 127.0.0.1, ::1) over http.
 */
export function sendsFetchMetadata(publicOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(publicOrigin);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * Whether a state-changing GET navigation (the OAuth start) came from ODW itself. `Sec-Fetch-Site` decides when the
 * browser sends it: only `same-origin` and `none` (typed URL, bookmark) pass. Without it, any Origin or Referer present
 * must name `publicOrigin` (an unknown public origin fails closed). A request with none of the three passes as a legacy
 * client only when `publicOrigin` is a secure context ({@link sendsFetchMetadata}): there a current browser always
 * sends `Sec-Fetch-Site`. On a plain-http, non-loopback origin browsers omit fetch metadata and `Referrer-Policy:
 * no-referrer` strips the Referer, so a cross-site navigation would look header-less too: it is refused.
 */
export function isSameOriginNavigation(header: (name: string) => string | undefined, publicOrigin: string | undefined): boolean {
  const site = header('sec-fetch-site');
  if (site !== undefined) {
    const s = site.trim().toLowerCase();
    return s === 'same-origin' || s === 'none';
  }
  let named = false;
  for (const name of ['origin', 'referer']) {
    const value = header(name);
    if (value === undefined) continue;
    if (publicOrigin === undefined || !matchesPublicOrigin(value, publicOrigin)) return false;
    named = true;
  }
  if (named) return true;
  return publicOrigin !== undefined && sendsFetchMetadata(publicOrigin);
}
