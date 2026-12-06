import { passkey } from '@better-auth/passkey';
import { authSchema, type OdwDatabase } from '@odw/db';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { adminNameSchema, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './admin.js';
import type { Logger } from './logger.js';

/**
 * Header carrying the client address to Better Auth's rate limiter (and session records). The HTTP layer deletes
 * any client-sent copy and sets it to the TCP peer address, or, only when the peer is listed in ODW_TRUSTED_PROXIES,
 * to the client address taken from X-Forwarded-For (client-ip.ts). Better Auth never reads X-Forwarded-For itself.
 */
export const CLIENT_IP_HEADER = 'x-odw-client-ip';

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;
export const COOKIE_PREFIX = 'odw';

/**
 * Cookie name prefix required by report §11.7 over https. `__Host-` cookies must be Secure, have Path=/ and no
 * Domain, so a sibling subdomain cannot set or overwrite them (cookie tossing). Browsers refuse `__Host-` (and
 * `__Secure-`) cookies over plain http, so local http development keeps unprefixed names (docs/env-reference.md).
 */
export const HOST_COOKIE_PREFIX = '__Host-';

/** Every cookie Better Auth or the passkey plugin can set, by its internal name. */
const AUTH_COOKIE_NAMES = ['session_token', 'session_data', 'account_data', 'dont_remember', 'better-auth-passkey'] as const;

/** Explicit cookie names: `__Host-odw.<name>` over https, `odw.<name>` over http. */
export function authCookieNames(secure: boolean): Record<(typeof AUTH_COOKIE_NAMES)[number], { name: string }> {
  const prefix = secure ? HOST_COOKIE_PREFIX : '';
  return Object.fromEntries(AUTH_COOKIE_NAMES.map((n) => [n, { name: `${prefix}${COOKIE_PREFIX}.${n}` }])) as Record<
    (typeof AUTH_COOKIE_NAMES)[number],
    { name: string }
  >;
}

/**
 * The only Better Auth routes reachable over HTTP : exactly what the web app calls (get-session, email and
 * passkey sign-in, sign-out). The HTTP layer answers every other method + path under `/api/auth` with 404 before
 * Better Auth sees it. Server code calls `auth.api.*` directly and is unaffected. Passkey registration and management
 * have no route in v1.0: a fresh session alone must never be able to enroll a credential.
 */
/** Where Better Auth is mounted. */
export const AUTH_BASE_PATH = '/api/auth';
export const AUTH_ALLOWED_ROUTES = [
  { method: 'GET', path: '/get-session' },
  { method: 'POST', path: '/sign-in/email' },
  { method: 'GET', path: '/passkey/generate-authenticate-options' },
  { method: 'POST', path: '/passkey/verify-authentication' },
  { method: 'POST', path: '/sign-out' },
] as const;
/** Better Auth paths that verify a credential; the HTTP layer's login throttle counts their failures (§11.7). */
export const SIGN_IN_PATHS = ['/sign-in/email', '/passkey/verify-authentication'] as const;
/**
 * Better Auth endpoints that check the account password for a signed-in session, outside the login throttle (§11.7).
 * The product uses none of them, and each would let a stolen session guess the password, so they answer 404 (P6-A13):
 * `/change-password` and `/verify-password` (400 on a wrong password, 200 on the right one), and `/delete-user`
 * (off unless `user.deleteUser.enabled`, listed so enabling it later cannot reopen the oracle). The passkey
 * registration and management endpoints are listed too . Both lists are defense in depth behind the HTTP
 * allow-list (AUTH_ALLOWED_ROUTES), which already refuses all of them.
 */
export const DISABLED_AUTH_PATHS = [
  '/change-password',
  '/verify-password',
  '/delete-user',
  '/passkey/generate-register-options',
  '/passkey/verify-registration',
  '/passkey/list-user-passkeys',
  '/passkey/delete-passkey',
  '/passkey/update-passkey',
] as const;
/** Unauthenticated passkey sign-in step that writes a challenge row; refused while the client is locked out. */
export const PASSKEY_AUTH_OPTIONS_PATH = '/passkey/generate-authenticate-options';

export interface AuthSessionUser {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface AuthSession {
  user: AuthSessionUser;
}

/** The slice of Better Auth the HTTP layer uses. Kept narrow so route code does not depend on Better Auth's types. */
export interface OdwAuth {
  /** Handles `/api/auth/*`. */
  handler(request: Request): Promise<Response>;
  /** Resolves the session from request headers (cookie); null when signed out or expired. */
  getSession(headers: Headers): Promise<AuthSession | null>;
  /** Paths of every Better Auth endpoint in this configuration (relative to `/api/auth`), for the allow-list tests. */
  readonly endpointPaths: readonly string[];
}

export interface CreateAuthOptions {
  db: OdwDatabase;
  /** Origin of ODW_PUBLIC_URL. */
  publicOrigin: string;
  /** SESSION_SECRET, or the HKDF-derived secret (>= 32 characters). */
  secret: string;
  logger: Logger;
}

/**
 * Better Auth 1.7 for ODW (report §11.1): email + password with public sign-up disabled, passkeys, 7-day sliding
 * sessions in SQLite, httpOnly SameSite=Lax cookies (Secure when the public URL is https), telemetry off, rate
 * limiting on by default with a tighter sign-in rule.
 */
export function createAuth(options: CreateAuthOptions): OdwAuth {
  const { publicOrigin, logger } = options;
  if (options.secret.length < 32) throw new Error('auth secret must be at least 32 characters');
  const url = new URL(publicOrigin);
  const secure = url.protocol === 'https:';
  // The env flag is OR-ed with options.telemetry.enabled inside Better Auth; force it off for this process.
  process.env['BETTER_AUTH_TELEMETRY'] = '0';
  const authLog = logger.child({ component: 'auth' });

  const auth = betterAuth({
    appName: 'Open Developer Wrapped',
    baseURL: publicOrigin,
    basePath: AUTH_BASE_PATH,
    secret: options.secret,
    trustedOrigins: [publicOrigin],
    database: drizzleAdapter(options.db, { provider: 'sqlite', schema: authSchema }),
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      autoSignIn: false,
    },
    session: {
      expiresIn: SESSION_TTL_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
    },
    user: {
      additionalFields: {
        role: { type: 'string', required: false, input: false, defaultValue: 'admin' },
      },
    },
    // Better Auth's password-checking session endpoints sit outside the login throttle, so a stolen session could use
    // them as a password oracle and then take the account over; passkey registration would let it keep access after
    // revocation. The web app uses none of them (P6-A13, P8); the HTTP allow-list refuses them first.
    disabledPaths: [...DISABLED_AUTH_PATHS],
    rateLimit: {
      enabled: true,
      storage: 'memory',
      window: 60,
      max: 100,
      // Raw request caps per client address. The §11.7 "5 failed attempts per 15 min" throttle counts credential
      // failures only and lives in the HTTP layer (http/login-throttle.ts), because this limiter counts every request.
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/passkey/verify-authentication': { window: 60, max: 10 },
        // Each call inserts a challenge row into `verification` without a session.
        [PASSKEY_AUTH_OPTIONS_PATH]: { window: 60, max: 10 },
      },
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      // Better Auth only knows the `__Secure-` prefix; the `__Host-` names are set explicitly below instead.
      useSecureCookies: false,
      cookies: authCookieNames(secure),
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure, path: '/' },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    plugins: [
      passkey({
        rpID: url.hostname,
        rpName: 'Open Developer Wrapped',
        origin: publicOrigin,
        // Registration options need a signed-in, fresh session (the plugin default, pinned here).
        registration: { requireSession: true },
      }),
    ],
    hooks: {
      // The admin name keeps the bounds of `odw admin create` / setup (1-100 characters after trimming).
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/update-user') return;
        const body: unknown = ctx.body;
        if (typeof body !== 'object' || body === null || !('name' in body)) return;
        if (!adminNameSchema.safeParse((body as { name: unknown }).name).success) {
          throw new APIError('BAD_REQUEST', { message: 'Invalid name', code: 'INVALID_NAME' });
        }
      }),
    },
    databaseHooks: {
      user: {
        update: {
          // Backstop for every update path: reject an out-of-bounds name, store the trimmed value.
          async before(user) {
            if (!('name' in user) || user.name === undefined) return;
            const parsed = adminNameSchema.safeParse(user.name);
            if (!parsed.success) throw new APIError('BAD_REQUEST', { message: 'Invalid name', code: 'INVALID_NAME' });
            return { data: { ...user, name: parsed.data } };
          },
        },
      },
    },
    onAPIError: {
      // Without this hook Better Auth prints API errors with its own console logger, unscrubbed (messages can carry
      // request input such as a Content-Type header or an email). Route them through the ODW logger instead.
      onError(error) {
        authLog.warn({ err: error }, 'auth api error');
      },
    },
    logger: {
      level: 'warn',
      log(level, message, ...args) {
        // Better Auth messages can contain user input (e.g. an email); scrubbing happens in the ODW logger.
        // Extra args are dropped except errors, which are reduced to type and message by the err serializer.
        const err = args.find((a): a is Error => a instanceof Error);
        const pinoLevel = level === 'debug' ? 'debug' : level === 'info' ? 'info' : level === 'warn' ? 'warn' : 'error';
        if (err) authLog[pinoLevel]({ err }, message);
        else authLog[pinoLevel](message);
      },
    },
  });

  return {
    handler: (request) => auth.handler(request),
    endpointPaths: Object.values(auth.api as Record<string, { path?: unknown }>).flatMap((e) => (typeof e.path === 'string' ? [e.path] : [])),
    async getSession(headers) {
      // Always read the session row: a cached session_data cookie must not outlive a deleted session or user
      // ("Delete everything" empties both tables while old browsers still hold their cookies).
      const s = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
      if (!s) return null;
      const u = s.user as { id: string; name: string; email: string; role?: unknown };
      return { user: { id: u.id, name: u.name, email: u.email, role: typeof u.role === 'string' ? u.role : 'admin' } };
    },
  };
}
