import { passkey } from '@better-auth/passkey';
import { authSchema, setupState, users, type OdwDatabase, type UserRole } from '@odw/db';
import { betterAuth, getAuthStateVerificationIdentifier, type BetterAuthOptions } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { genericOAuth, type GenericOAuthConfig } from 'better-auth/plugins/generic-oauth';
import { adminNameSchema, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './admin.js';
import { noteAuthError } from './db-busy.js';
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

/**
 * Every cookie Better Auth or the passkey plugin can set, by its internal name. `state` and `oauth_state` carry the
 * OAuth state / PKCE binding of a social sign-in (P1.5-e) and get the `__Host-` name like the session cookie.
 */
export const AUTH_COOKIE_NAMES = ['session_token', 'session_data', 'account_data', 'dont_remember', 'better-auth-passkey', 'state', 'oauth_state'] as const;

/** Explicit cookie names: `__Host-odw.<name>` over https, `odw.<name>` over http. */
export function authCookieNames(secure: boolean): Record<(typeof AUTH_COOKIE_NAMES)[number], { name: string }> {
  const prefix = secure ? HOST_COOKIE_PREFIX : '';
  return Object.fromEntries(AUTH_COOKIE_NAMES.map((n) => [n, { name: `${prefix}${COOKIE_PREFIX}.${n}` }])) as Record<
    (typeof AUTH_COOKIE_NAMES)[number],
    { name: string }
  >;
}

/** Where Better Auth is mounted. */
export const AUTH_BASE_PATH = '/api/auth';
/**
 * The only Better Auth routes reachable over HTTP: exactly what the web app calls (get-session, email and
 * passkey sign-in, sign-out). The HTTP layer answers every other method + path under `/api/auth` with 404 before
 * Better Auth sees it. Server code calls `auth.api.*` directly and is unaffected: password change, session revocation
 * and passkey registration and management are served by `/api/account/*` (http/routes/account-security.ts), which
 * checks the password through the sign-in throttle before it calls Better Auth. A session alone never enrolls a
 * credential.
 */
export const AUTH_ALLOWED_ROUTES = [
  { method: 'GET', path: '/get-session' },
  { method: 'POST', path: '/sign-in/email' },
  { method: 'GET', path: '/passkey/generate-authenticate-options' },
  { method: 'POST', path: '/passkey/verify-authentication' },
  { method: 'POST', path: '/sign-out' },
] as const;
/** Starts an OAuth sign-in; served only when at least one sign-in provider is configured (P1.5-e). */
export const SOCIAL_SIGN_IN_PATH = '/sign-in/social';
/** OAuth redirect target of sign-in provider `id`. */
export function socialCallbackPath(id: string): string {
  return `/callback/${id}`;
}
/**
 * `verification.identifier` of the row Better Auth keeps for an OAuth sign-in started with `state` (database state
 * strategy, `auth-state:<state>` in Better Auth 1.7). The HTTP layer audits only callbacks that carry such a state.
 */
export function oauthStateIdentifier(state: string): string {
  return getAuthStateVerificationIdentifier(state);
}
/** Better Auth's provider id for password accounts. */
export const CREDENTIAL_PROVIDER_ID = 'credential';

/** Better Auth paths that verify a credential; the HTTP layer's login throttle counts their failures (§11.7). */
export const SIGN_IN_PATHS = ['/sign-in/email', '/passkey/verify-authentication'] as const;
/**
 * Better Auth endpoints that check the account password for a signed-in session, outside the login throttle (§11.7).
 * Over HTTP each would let a stolen session guess the password, so they answer 404 (P6-A13): `/change-password` and
 * `/verify-password` (400 on a wrong password, 200 on the right one), and `/delete-user` (off unless
 * `user.deleteUser.enabled`, listed so enabling it later cannot reopen the oracle). The passkey registration and
 * management endpoints are listed too, so a session alone cannot enroll or remove a credential. Server code still
 * calls some of them through `auth.api.*` (OdwAccountApi), behind `/api/account/*`'s own password check;
 * `disabledPaths` only applies to HTTP requests. Both lists are defense in depth behind the HTTP allow-list
 * (AUTH_ALLOWED_ROUTES), which already refuses all of them.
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
  /** `owner` for the instance owner; anything unexpected reads as the least privileged `user`. */
  role: UserRole;
}

export interface AuthSession {
  user: AuthSessionUser;
  /**
   * Id of the session row (not the cookie token). Binds step-up tokens to one session; never logged or returned.
   */
  sessionId: string;
}

/** A passkey as the account security routes show it: no key material, no credential id. */
export interface PasskeySummary {
  id: string;
  name: string;
  createdAt: string | null;
}

/** A Better Auth API error reduced to its HTTP status and error code. */
export class AuthCallError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`auth call failed: ${code}`);
    this.name = 'AuthCallError';
  }
}

/**
 * Server-side account actions (Better Auth `auth.api.*`). They are not reachable under `/api/auth`; the callers
 * (`/api/account/*`) check the password through the sign-in throttle first. `headers` is the signed-in request's
 * headers (session cookie). Better Auth errors are thrown as {@link AuthCallError}.
 */
export interface OdwAccountApi {
  /**
   * WebAuthn registration options for the session's user, plus the signed challenge cookie value. The cookie value is
   * kept by the server (step-up record) and never sent to the browser.
   */
  passkeyRegistrationOptions(headers: Headers): Promise<{ options: unknown; challengeCookie: string }>;
  /** Verifies a registration response against the challenge cookie value from {@link passkeyRegistrationOptions}. */
  verifyPasskeyRegistration(headers: Headers, challengeCookie: string, response: unknown, name: string): Promise<PasskeySummary>;
  listPasskeys(headers: Headers): Promise<PasskeySummary[]>;
  /** Deletes one of the session user's passkeys; 404 `PASSKEY_NOT_FOUND` when it does not exist or is not theirs. */
  deletePasskey(headers: Headers, id: string): Promise<void>;
  /** Deletes every unexpired session of the user except the current one. */
  revokeOtherSessions(headers: Headers): Promise<void>;
  /**
   * Sets a new password and deletes every session of the user, then opens a new session for the caller. Returns the
   * Set-Cookie headers of the new session.
   */
  changePassword(headers: Headers, currentPassword: string, newPassword: string): Promise<{ setCookies: string[] }>;
}

/** The slice of Better Auth the HTTP layer uses. Kept narrow so route code does not depend on Better Auth's types. */
export interface OdwAuth {
  /** Handles `/api/auth/*`. */
  handler(request: Request): Promise<Response>;
  /** Resolves the session from request headers (cookie); null when signed out or expired. */
  getSession(headers: Headers): Promise<AuthSession | null>;
  /** Paths of every Better Auth endpoint in this configuration (relative to `/api/auth`), for the allow-list tests. */
  readonly endpointPaths: readonly string[];
  /** Sign-in providers registered from env (empty unless ODW_<ID>_LOGIN_CLIENT_ID/_SECRET are set). */
  readonly socialProviderIds: readonly string[];
  readonly account: OdwAccountApi;
}

/**
 * Replaces any passkey challenge cookie in `headers` with `name=value`; every other header is kept. The server pair goes
 * first, and better-call's cookie parser keeps the first occurrence of a name, so no client spelling (whitespace around
 * the name, quoting, repeats) can take its place. Client pairs whose name, trimmed as that parser trims it, mentions
 * the passkey cookie are dropped as well, so the guarantee does not rest on parser order alone.
 */
export function withChallengeCookie(headers: Headers, name: string, value: string): Headers {
  const out = new Headers(headers);
  const kept = (headers.get('cookie') ?? '')
    .split(';')
    .map((p) => p.trim())
    .filter((p) => {
      if (p === '') return false;
      const eq = p.indexOf('=');
      return !(eq === -1 ? p : p.slice(0, eq)).trim().toLowerCase().includes('better-auth-passkey');
    });
  out.set('cookie', [`${name}=${value}`, ...kept].join('; '));
  return out;
}

function toPasskeySummary(p: { id: string; name?: string | null; createdAt?: Date | string | null }): PasskeySummary {
  const created = p.createdAt === undefined || p.createdAt === null ? null : new Date(p.createdAt);
  return {
    id: p.id,
    name: typeof p.name === 'string' && p.name !== '' ? p.name : 'Passkey',
    createdAt: created !== null && !Number.isNaN(created.getTime()) ? created.toISOString() : null,
  };
}

/** Runs a Better Auth API call and rethrows its APIError as an {@link AuthCallError}. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof APIError) {
      const body = err.body as { code?: unknown } | undefined;
      const code = typeof body?.code === 'string' ? body.code : String(err.status);
      throw new AuthCallError(err.statusCode, code);
    }
    throw err;
  }
}

export interface CreateAuthOptions {
  db: OdwDatabase;
  /** Origin of ODW_PUBLIC_URL. */
  publicOrigin: string;
  /** SESSION_SECRET, or the HKDF-derived secret (>= 32 characters). */
  secret: string;
  logger: Logger;
  /** OAuth sign-in providers (providers.ts `socialProvidersConfig`); none by default. */
  socialProviders?: NonNullable<BetterAuthOptions['socialProviders']>;
  /**
   * OAuth sign-in providers without a Better Auth built-in (providers.ts `bitbucketSignInConfig`, P4), registered
   * through the generic OAuth plugin. The plugin adds them to the social providers, so they share `/sign-in/social`,
   * `/callback/:id`, the body allow-list and the account hooks below; it adds no endpoint of its own to the HTTP
   * allow-list. None by default.
   */
  genericOAuthProviders?: readonly GenericOAuthConfig[];
  /**
   * Seals OAuth tokens before Better Auth writes them (secrets/oauth-token.ts, injected: R11). Required when
   * `socialProviders` is set; a token reaching the hook without one is refused, never stored in plaintext.
   */
  tokenCipher?: {
    seal(field: 'access_token' | 'refresh_token', plaintext: string): string;
    /** Opens a value sealed for `field`; throws for anything this keyring did not seal. */
    open(field: 'access_token' | 'refresh_token', value: string): string;
  };
}

/** Prefix of a sealed token (secrets/oauth-token.ts); a value already sealed is never sealed twice. */
const SEALED_TOKEN_PREFIX = 'odw$v1$';

/**
 * Body keys `/sign-in/social` accepts (allow-list). Everything else is refused: `scopes` would widen the provider
 * scopes past `read:user`, `idToken` would skip the redirect flow, `requestSignUp`/`loginHint`/`additionalData` are
 * not used by ODW.
 */
export const SOCIAL_SIGN_IN_BODY_KEYS: ReadonlySet<string> = new Set(['provider', 'callbackURL', 'errorCallbackURL', 'newUserCallbackURL', 'disableRedirect']);

/** True when `value` is an envelope this cipher sealed for `field` (the prefix alone proves nothing). */
function sealedBy(cipher: NonNullable<CreateAuthOptions['tokenCipher']>, field: 'access_token' | 'refresh_token', value: string): boolean {
  if (!value.startsWith(SEALED_TOKEN_PREFIX)) return false;
  try {
    cipher.open(field, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses the OAuth sign-in start and OAuth user/account creation until the instance has an owner (setup token or
 * `odw admin create`) and the owner has completed setup (POST /api/setup/complete): a half set up instance (no key
 * backup confirmation, no timezone) takes no public accounts.
 */
function refuseBeforeSetup(db: OdwDatabase): void {
  if (users.countOwners(db) === 0 || !setupState.get(db).setupComplete) {
    throw new APIError('FORBIDDEN', { message: 'This instance is not set up yet', code: 'OWNER_SETUP_PENDING' });
  }
}

/**
 * The account row Better Auth is about to write, with every OAuth token sealed and the ID token dropped: ODW never
 * needs it, and an unsealed JWT at rest would carry the profile. Throws without a cipher when a token is present.
 */
export function sealAccountTokens<T extends Record<string, unknown>>(data: T, cipher: CreateAuthOptions['tokenCipher']): T {
  const out: Record<string, unknown> = { ...data };
  if ('idToken' in out && out['idToken'] !== null && out['idToken'] !== undefined) out['idToken'] = null;
  for (const [key, field] of [
    ['accessToken', 'access_token'],
    ['refreshToken', 'refresh_token'],
  ] as const) {
    const v = out[key];
    if (typeof v !== 'string' || v === '') continue;
    if (cipher === undefined) throw new Error('OAuth token cipher missing: refusing to store a provider token in plaintext');
    // A provider token that merely looks like an envelope is sealed like any other value.
    if (sealedBy(cipher, field, v)) continue;
    out[key] = cipher.seal(field, v);
  }
  return out as T;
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
  const socialProviders = options.socialProviders ?? {};
  const genericOAuthProviders = options.genericOAuthProviders ?? [];
  const socialProviderIds = [...Object.keys(socialProviders), ...genericOAuthProviders.map((p) => p.providerId)];
  if (socialProviderIds.length > 0 && options.tokenCipher === undefined) throw new Error('OAuth sign-in providers need a token cipher');
  const tokenCipher = options.tokenCipher;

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
    socialProviders,
    account: {
      // An OAuth identity never joins an existing user because an email matches (plan decision: no implicit linking).
      // Explicit linking stays possible in Better Auth, but `/link-social` is not on the HTTP allow-list.
      accountLinking: { disableImplicitLinking: true, allowDifferentEmails: false },
      // Tokens live only in the database, sealed (databaseHooks below); never in a cookie.
      storeAccountCookie: false,
      encryptOAuthTokens: false,
    },
    session: {
      expiresIn: SESSION_TTL_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
      // Session age never authorizes anything: every endpoint Better Auth guards with "fresh session" is refused over
      // HTTP (AUTH_ALLOWED_ROUTES, DISABLED_AUTH_PATHS), and `/api/account/*` requires the password in the request or a
      // password-minted step-up token instead. 0 turns the freshness check off for those server-side calls, so a
      // session older than a day can still enroll a passkey after the password check.
      freshAge: 0,
    },
    user: {
      additionalFields: {
        role: { type: 'string', required: false, input: false, defaultValue: 'user' },
      },
    },
    // Better Auth's password-checking session endpoints sit outside the login throttle, so a stolen session could use
    // them as a password oracle and then take the account over; passkey registration would let it keep access after
    // revocation. None is served over HTTP (P6-A13, P8); the HTTP allow-list refuses them first. `disabledPaths` only
    // applies to HTTP requests, so `/api/account/*` still calls them server-side after its own password check.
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
        // Each call inserts an OAuth state row into `verification` without a session.
        [SOCIAL_SIGN_IN_PATH]: { window: 60, max: 10 },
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
        // Registration needs a signed-in session (the plugin default, pinned here); `/api/account/passkeys/*` adds the
        // password step-up.
        registration: { requireSession: true },
      }),
      ...(genericOAuthProviders.length > 0 ? [genericOAuth({ config: [...genericOAuthProviders] })] : []),
    ],
    hooks: {
      // The admin name keeps the bounds of `odw admin create` / setup (1-100 characters after trimming).
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === SOCIAL_SIGN_IN_PATH) {
          // Only the redirect (authorization code + PKCE) flow with the configured scopes: an ID token posted by the
          // client would sign in without the provider round trip ODW's state cookie binds, and `scopes` would be
          // appended to `read:user`. Allow-list, so a new Better Auth body option is refused until reviewed.
          const body: unknown = ctx.body;
          if (typeof body !== 'object' || body === null || Array.isArray(body)) {
            throw new APIError('BAD_REQUEST', { message: 'Invalid request body', code: 'INVALID_SOCIAL_SIGN_IN_BODY' });
          }
          if ('idToken' in body) {
            throw new APIError('BAD_REQUEST', { message: 'ID token sign-in is not supported', code: 'ID_TOKEN_SIGN_IN_DISABLED' });
          }
          if (Object.keys(body).some((k) => !SOCIAL_SIGN_IN_BODY_KEYS.has(k))) {
            throw new APIError('BAD_REQUEST', { message: 'Unsupported sign-in option', code: 'INVALID_SOCIAL_SIGN_IN_BODY' });
          }
          // No state row or cookie before the owner exists and setup is complete (the create hooks below are the
          // backstop for a state minted earlier).
          refuseBeforeSetup(options.db);
          return;
        }
        if (ctx.path !== '/update-user') return;
        const body: unknown = ctx.body;
        if (typeof body !== 'object' || body === null || !('name' in body)) return;
        if (!adminNameSchema.safeParse((body as { name: unknown }).name).success) {
          throw new APIError('BAD_REQUEST', { message: 'Invalid name', code: 'INVALID_NAME' });
        }
      }),
    },
    databaseHooks: {
      account: {
        create: {
          async before(account) {
            if (account.providerId !== CREDENTIAL_PROVIDER_ID) {
              // An OAuth account before the owner exists would leave the instance without one (setup counts owners);
              // none either while the owner has not completed setup.
              refuseBeforeSetup(options.db);
              // OAuth sign-in never yields the owner role: an OAuth identity is never attached to the owner's user.
              if (users.roleOf(options.db, account.userId) === 'owner') {
                throw new APIError('FORBIDDEN', { message: 'Sign in with your password', code: 'OWNER_OAUTH_REFUSED' });
              }
            }
            return { data: sealAccountTokens(account, tokenCipher) };
          },
        },
        update: {
          async before(account) {
            return { data: sealAccountTokens(account, tokenCipher) };
          },
        },
      },
      user: {
        create: {
          // Better Auth creates users only for OAuth sign-up (email sign-up is disabled; the owner is inserted directly by
          // admin.ts). None before the owner exists and setup is complete: the first account of an instance is always
          // its owner.
          async before() {
            refuseBeforeSetup(options.db);
          },
        },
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
      // OAuth failures (e.g. `signup_disabled` with ODW_PUBLIC_SIGNUP=off) redirect here with `?error=<code>`, a page
      // the web app serves; Better Auth's own `/error` page is not on the HTTP allow-list.
      errorURL: `${publicOrigin}/login`,
      // Without this hook Better Auth prints API errors with its own console logger, unscrubbed (messages can carry
      // request input such as a Content-Type header or an email). Route them through the ODW logger instead.
      onError(error) {
        // Process role `web`: a SQLITE_BUSY is answered 503 by the API (rethrowAuthBusy), not Better Auth's 500.
        noteAuthError(error);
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

  const challengeCookieName = authCookieNames(secure)['better-auth-passkey'].name;
  const account: OdwAccountApi = {
    async passkeyRegistrationOptions(headers) {
      const res = await call(() => auth.api.generatePasskeyRegistrationOptions({ headers, returnHeaders: true }));
      const prefix = `${challengeCookieName}=`;
      const setCookie = res.headers.getSetCookie().find((h) => h.startsWith(prefix));
      const challengeCookie = setCookie?.slice(prefix.length).split(';')[0];
      if (challengeCookie === undefined || challengeCookie === '') throw new Error('passkey registration challenge cookie missing');
      return { options: res.response, challengeCookie };
    },
    async verifyPasskeyRegistration(headers, challengeCookie, response, name) {
      const passkey = await call(() =>
        auth.api.verifyPasskeyRegistration({
          headers: withChallengeCookie(headers, challengeCookieName, challengeCookie),
          body: { response: response as Record<string, unknown>, name },
        }),
      );
      return toPasskeySummary(passkey as { id: string; name?: string | null; createdAt?: Date | null });
    },
    async listPasskeys(headers) {
      const rows = await call(() => auth.api.listPasskeys({ headers }));
      return rows.map((p) => toPasskeySummary(p as { id: string; name?: string | null; createdAt?: Date | null }));
    },
    async deletePasskey(headers, id) {
      await call(() => auth.api.deletePasskey({ headers, body: { id } }));
    },
    async revokeOtherSessions(headers) {
      await call(() => auth.api.revokeOtherSessions({ headers }));
    },
    async changePassword(headers, currentPassword, newPassword) {
      const res = await call(() =>
        auth.api.changePassword({ headers, body: { currentPassword, newPassword, revokeOtherSessions: true }, returnHeaders: true }),
      );
      return { setCookies: res.headers.getSetCookie() };
    },
  };

  return {
    account,
    handler: (request) => auth.handler(request),
    socialProviderIds,
    endpointPaths: Object.values(auth.api as Record<string, { path?: unknown }>).flatMap((e) => (typeof e.path === 'string' ? [e.path] : [])),
    async getSession(headers) {
      // Always read the session row: a cached session_data cookie must not outlive a deleted session or user
      // ("Delete everything" empties both tables while old browsers still hold their cookies).
      const s = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
      if (!s) return null;
      const u = s.user as { id: string; name: string; email: string; role?: unknown };
      return {
        user: { id: u.id, name: u.name, email: u.email, role: u.role === 'owner' ? 'owner' : 'user' },
        sessionId: s.session.id,
      };
    },
  };
}
