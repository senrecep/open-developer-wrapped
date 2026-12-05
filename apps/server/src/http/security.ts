import type { MiddlewareHandler } from 'hono';

/**
 * Content-Security-Policy for the SPA and every API response (report §11.7). The Vite build emits external module
 * scripts and stylesheets only, so neither scripts nor styles need 'unsafe-inline'.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()';
export const HSTS = 'max-age=31536000';

/** Adds the security headers to every response, including errors and 404s. HSTS only when served over https. */
export function securityHeaders(options: { secure: boolean }): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('X-Frame-Options', 'DENY');
    h.set('Permissions-Policy', PERMISSIONS_POLICY);
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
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
