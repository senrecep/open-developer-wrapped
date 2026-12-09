import { rethrowAuthBusy } from '../db-busy.js';
import { getConnInfo } from '@hono/node-server/conninfo';
import {
  anyPasskeyEnrolled,
  createClaimStore,
  createLookupStore,
  deleteVerifications,
  ping,
  setupState,
  users,
  verificationLive,
  type DatabaseHandle,
} from '@odw/db';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { createAdmin, invalidAdminFields } from '../admin.js';
import type { AuditSetting } from '../audit/actions.js';
import { audited, auditRoute, AuditUnavailableError, auditUnavailableResponse, createAuditLog, type AuditLog } from '../audit/audit-log.js';
import { classifyUserAgent, runWithAuditContext, setAuditActor, type AuditActor } from '../audit/context.js';
import { mountGuarded, ownerGuard, requireOwnerRole, signedInGuard } from './access.js';
import {
  AUTH_ALLOWED_ROUTES,
  SOCIAL_SIGN_IN_PATH,
  socialCallbackPath,
  AUTH_BASE_PATH,
  authCookieNames,
  CLIENT_IP_HEADER,
  oauthStateIdentifier,
  PASSKEY_AUTH_OPTIONS_PATH,
  SIGN_IN_PATHS,
  type OdwAuth,
  type AuthSession,
} from '../auth.js';
import { resolveClientIp, throttleKey, type Cidr } from '../client-ip.js';
import { MaintenanceLock } from '../jobs/maintenance-lock.js';
import type { Logger } from '../logger.js';
import type { IdentityStore, SyncEnginePort } from '../connections/ports.js';
import type { ConnectionsService } from '../connections/service.js';
import type { SetupToken } from '../setup-token.js';
import { badBodyResponse, BadBody, isJson, readJson } from './body.js';
import type { ApiEnv } from './env.js';
import { classifySignInResponse, LoginThrottle } from './login-throttle.js';
import { createPublicGuards, PUBLIC_WINDOW_MS, SlidingWindowLimiter, type PublicGuards } from './public-rate-limit.js';
import { GENERATE_LIMIT_PER_MIN, type ReportJobs } from './report-jobs.js';
import { lookupLanes, type LookupLanes, type LookupService } from '../lookup/types.js';
import { createReauthVerifier } from './reauth.js';
import { claimRoutes, ownSubject, userPageRoutes } from './routes/claims.js';
import { meRoutes } from './routes/me.js';
import { ownerHealthRoutes } from './routes/owner-health.js';
import { accountRoutes } from './routes/account.js';
import { auditRoutes } from './routes/audit.js';
import { accountSecurityRoutes } from './routes/account-security.js';
import { StepUpStore } from './step-up.js';
import type { DashboardBuilder } from '../read-model/dashboard.js';
import type { WrappedBuilder, WrappedDigester } from '../read-model/wrapped.js';
import { connectionRoutes } from './routes/connections.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { identityRoutes } from './routes/identity.js';
import { providerRoutes } from './routes/providers.js';
import { publicRoutes } from './routes/public.js';
import { LOOKUP_LIMIT_PER_MIN, lookupRoutes } from './routes/lookup.js';
import { publicationRoutes } from './routes/publications.js';
import { reportRoutes } from './routes/reports.js';
import { repoRoutes } from './routes/repos.js';
import { syncRoutes } from './routes/sync.js';
import { shareRoutes } from './routes/share.js';
import { wrappedRoutes } from './routes/wrapped.js';

/** What the HTTP layer knows about the active master key: never the key itself (dependency rule R11). */
export interface KeyInfo {
  keyId: string;
  source: 'file' | 'env';
  path: string | null;
}

export interface ApiDeps {
  handle: DatabaseHandle;
  auth: OdwAuth;
  keyInfo: KeyInfo;
  setupToken: SetupToken;
  logger: Logger;
  /** Clock for the login throttle (tests). Defaults to Date.now. */
  clock?: () => number;
  /** Parsed ODW_TRUSTED_PROXIES. Empty or absent: the TCP peer address is the client address. */
  trustedProxies?: readonly Cidr[];
  /** Provider connections, sync and identity review (admin-only routes). */
  p2: P2Deps;
  /** Export, delete everything and backups (report §11.6). Optional: defaults suit tests without backups. */
  lifecycle?: LifecycleDeps;
  /** ODW_PUBLIC_URL: the origin public page and embed links are built on. */
  publicOrigin: string;
  /** Rate limits of the public surfaces, shared with the embed routes. Defaults to a fresh set on `clock`. */
  publicGuards?: PublicGuards;
  /** Process role `web`: a Better Auth call that met SQLITE_BUSY is rethrown (the app answers 503), not left a 500. */
  busyIs503?: boolean;
  /**
   * Audit log (plan §11). Defaults to one on `handle` with random hash keys (tests); production passes the one keyed
   * from the master key (bootstrap.ts).
   */
  audit?: AuditLog;
  /** ODW_AUDIT for the default audit log (absent: on, for tests). */
  auditEnabled?: boolean;
  /** ODW_AUDIT_RAW_IP for the default audit log. */
  auditRawIp?: boolean;
  /** Card PNG renderer for the share download (the worker pool with ODW_RENDER_WORKERS > 0). Default inline. */
  renderPng?: (svg: string, opts: { width: number; provenance: { generatedAt: string; period: string } }) => Buffer | Promise<Buffer>;
  /** An analytics sink is configured (reported by GET /api/owner/health only). */
  analyticsEnabled?: boolean;
  /** Public username lookup (ODW_PUBLIC_LOOKUP=on), one service per lane. Absent: `/api/lookup/*` is not registered (404 like any path). */
  lookup?: LookupLanes;
  /**
   * Own-token-only lanes (P4, ODW_BITBUCKET_LOOKUP=on), used only beside `lookup`: never a lookup route or marker
   * entry; the signed-in user's own report is generated in the background (access.ts OWN_REPORT_JOB_ROUTES).
   */
  ownLookup?: readonly LookupService[];
  /** Job store of the own-lane generation (tests); a new one by default. */
  reportJobs?: ReportJobs;
  /** A public user's own sign-in access token, read server-side (app.ts `readOwnToken`); P2 refresh only. */
  readOwnToken?: (userId: string, providerId: string) => string | null;
}

export interface LifecycleDeps {
  /** ODW_BACKUP_DIR (null or absent: none). */
  backupDir?: string | null;
  /** Shared with the maintenance job so a wipe and a backup never overlap. Defaults to a private lock. */
  lock?: MaintenanceLock;
  /** True over https (cookie names and attributes). Defaults to false. */
  secureCookies?: boolean;
  /** Clock for export file names. Defaults to the system clock. */
  now?: () => Date;
  /** Called after a wipe to drop in-memory state tied to the deleted data. */
  onWiped?: () => void;
}

export interface P2Deps {
  connections: ConnectionsService;
  engine: SyncEnginePort;
  identity: IdentityStore;
  /** Dashboard read path (P3). Optional: defaults to the system clock and `buildDashboard` from @odw/reports. */
  read?: ReadDeps;
}

export interface ReadDeps {
  /** Clock for the dashboard's "today" and coverage months, and for report periods and snapshot instants. */
  now?: () => Date;
  buildDashboard?: DashboardBuilder;
  /** Wrapped and monthly report builder (P5). Defaults to `buildWrapped` from @odw/reports. */
  buildWrapped?: WrappedBuilder;
  /** Snapshot digest (P5). Defaults to `wrappedDigest` from @odw/reports. */
  wrappedDigest?: WrappedDigester;
}

type Env = ApiEnv;

/** Owner-only route prefixes: every path below them, matched or not, is behind the owner guard. */
const OWNER_PREFIXES = ['/dashboard', '/wrapped', '/share', '/publications', '/reports', '/repos', '/account', '/providers', '/connections', '/sync', '/identity'];

export const API_BODY_LIMIT_BYTES = 64 * 1024;

const timezoneSchema = z.object({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_+\-/]+$/)
    .refine(isIanaTimeZone),
});

/** True for names Intl accepts as an IANA time zone (canonical names, links such as `UTC`). */
export function isIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** True when the request carries a non-empty body. Reads a clone, so the original stream stays intact. */
async function hasBody(req: Request): Promise<boolean> {
  if (req.body === null) return false;
  const length = req.headers.get('content-length');
  if (length !== null && /^\d+$/.test(length.trim()) && req.headers.get('transfer-encoding') === null) return Number(length) > 0;
  return (await req.clone().arrayBuffer()).byteLength > 0;
}

/**
 * Report §11.7 CSRF row: API writes must be `Content-Type: application/json`. Any write that names another content
 * type is refused with 415, even with an empty body, and so is a body without a JSON content type. A write with
 * neither a body nor a Content-Type carries no data and passes (the web client's bodyless confirm-backup POST).
 * Covers Better Auth's routes too, which would otherwise accept form-encoded bodies.
 */
const requireJsonWrites: MiddlewareHandler = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) return next();
  const contentType = c.req.header('content-type');
  if (contentType !== undefined ? !isJson(c) : await hasBody(c.req.raw)) {
    return c.json({ error: 'unsupported_media_type' }, 415);
  }
  return next();
};

/** Removes `token` from a session object (top level of `value`); returns true when something was removed. */
function dropToken(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !('token' in value)) return false;
  delete (value as { token?: unknown }).token;
  return true;
}

/**
 * Session tokens live in the httpOnly cookie only. Better Auth also returns them in JSON bodies (sign-in `token`,
 * get-session and passkey `session.token`), where any script on the origin could read
 * them. They are removed here for every `/api/auth/*` response; Set-Cookie headers are kept unchanged.
 */
async function stripSessionTokens(res: Response): Promise<Response> {
  if (!/^application\/json\b/i.test(res.headers.get('content-type') ?? '') || res.body === null) return res;
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  let changed = false;
  if (Array.isArray(body)) {
    for (const entry of body) changed = dropToken(entry) || changed;
  } else if (typeof body === 'object' && body !== null) {
    changed = dropToken(body) || changed;
    changed = dropToken((body as { session?: unknown }).session) || changed;
  }
  const headers = new Headers(res.headers);
  if (changed) headers.delete('content-length');
  return new Response(changed ? JSON.stringify(body) : text, { status: res.status, statusText: res.statusText, headers });
}

function peerAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

/** Better Auth's error `code` from a JSON error body, read from a clone (the response itself is left unread). */
async function errorCode(res: Response): Promise<string | undefined> {
  if (res.ok || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) return undefined;
  try {
    const body = (await res.clone().json()) as unknown;
    const code = typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The signed-in account named in a sign-in response body (`user.id` or `session.userId`), read from a clone. */
/** `name=value` of the session cookie a Better Auth response sets (non-empty), for reading the new session back. */
function sessionCookieFrom(res: Response): string | undefined {
  const names = new Set([authCookieNames(true).session_token.name, authCookieNames(false).session_token.name]);
  for (const h of res.headers.getSetCookie()) {
    const pair = h.split(';')[0] ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0 && names.has(pair.slice(0, eq)) && pair.slice(eq + 1) !== '') return pair;
  }
  return undefined;
}

/** How often at most the "unaudited OAuth callback" warning is logged; suppressed events are counted in the next one. */
const UNAUDITED_CALLBACK_WARN_MS = 60_000;

async function signedInUserId(res: Response): Promise<string | undefined> {
  if (!/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) return undefined;
  const body = (await res.clone().json()) as { user?: { id?: unknown }; session?: { userId?: unknown } } | null;
  const id = body?.user?.id ?? body?.session?.userId;
  return typeof id === 'string' ? id : undefined;
}

/** The `/api` sub-application: setup, session-protected routes and Better Auth. */
export function createApi(deps: ApiDeps): Hono<Env> {
  const { handle, auth, keyInfo, setupToken, logger } = deps;
  const { db } = handle;
  const api = new Hono<Env>();
  const loginThrottle = new LoginThrottle(deps.clock ?? Date.now);
  const authHandler = deps.busyIs503 === true ? (r: Request) => rethrowAuthBusy(() => auth.handler(r)) : (r: Request) => auth.handler(r);
  const trustedProxies = deps.trustedProxies ?? [];
  const clientIp = (c: Context) => resolveClientIp(peerAddress(c), c.req.header('x-forwarded-for'), trustedProxies);
  const clientKey = (c: Context) => {
    const ip = clientIp(c);
    return ip === undefined ? 'unknown' : throttleKey(ip);
  };
  const audit =
    deps.audit ?? createAuditLog({ sqlite: handle.sqlite, logger, enabled: deps.auditEnabled !== false, rawIp: deps.auditRawIp === true });
  // OAuth callbacks being audited right now, by state row identifier: a state yields at most one audit row.
  const auditedStates = new Set<string>();
  // Callbacks without an issued state are passed to Better Auth unaudited (an anonymous client must not be able to
  // write audit rows at will); a warning summarizes them at most once a minute, without the state or the address.
  let unauditedCallbacks = 0;
  let unauditedWarnedAt = Number.NEGATIVE_INFINITY;
  /** The audit actor of the session a sign-in response set (read back through Better Auth), or null. */
  const sessionActor = async (sessionCookie: string): Promise<AuditActor | null> => {
    try {
      const s = await auth.getSession(new Headers({ cookie: sessionCookie }));
      return actorOf(s?.user.id);
    } catch {
      return null;
    }
  };
  const noteUnauditedCallback = () => {
    unauditedCallbacks += 1;
    const now = Date.now();
    if (now - unauditedWarnedAt < UNAUDITED_CALLBACK_WARN_MS) return;
    logger.warn({ event: 'auth.callback_unaudited', count: unauditedCallbacks }, 'OAuth callback without an issued state: not audited');
    unauditedCallbacks = 0;
    unauditedWarnedAt = now;
  };
  const actorOf = (id: string | undefined): AuditActor | null => {
    const role = id === undefined ? undefined : users.roleOf(db, id);
    return id === undefined || role === undefined ? null : { kind: role, id };
  };

  // Audit context (plan §11): request id, client address (trusted proxies honoured), user-agent class; the actor is
  // added by the owner guard below.
  api.use('*', (c, next) =>
    runWithAuditContext({ ip: clientIp(c), userAgentClass: classifyUserAgent(c.req.header('user-agent')) }, () => next()),
  );

  api.use('*', async (c, next) => {
    await next();
    // Only a route that set `cacheControl` (the public lookup's fresh 200 and its 304) is cacheable; every other
    // answer is no-store.
    c.res.headers.set('Cache-Control', (c.get('cacheControl') as string | undefined) ?? 'no-store');
  });
  api.use(
    '*',
    bodyLimit({ maxSize: API_BODY_LIMIT_BYTES, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
  );
  api.use('*', requireJsonWrites);

  // Default deny: every route registered on `owner` is mounted behind the owner guard at the end of this function
  // (401 without a session, 403 for a non-owner). Only the routes in access.ts PUBLIC_API_ROUTES (and, with
  // ODW_PUBLIC_LOOKUP=on, LOOKUP_API_ROUTES) are registered on `api` directly.
  const owner = new Hono<Env>();
  const ownerOnly = ownerGuard((headers) => auth.getSession(headers));
  const requireOwner: MiddlewareHandler<Env> = (c, next) =>
    ownerOnly(c, async () => {
      setAuditActor(c.get('session').user);
      await next();
    });

  // Audited owner actions (plan §11): each row is begun before the handler runs; a row that cannot be written answers
  // 503 and the handler never runs. Registered before the routes they cover, so they run first.
  const auditSetting = (method: string, path: string, setting: AuditSetting) =>
    owner.on(method, path, auditRoute(audit, { action: 'settings.change', detail: { setting } }));
  auditSetting('POST', '/setup/key/confirm-backup', 'key_backup');
  auditSetting('POST', '/setup/complete', 'timezone');
  auditSetting('POST', '/account/password', 'password');
  auditSetting('POST', '/account/sessions/revoke-others', 'sessions');
  auditSetting('POST', '/account/passkeys', 'passkey_add');
  auditSetting('POST', '/account/passkeys/delete', 'passkey_delete');
  auditSetting('PUT', '/repos/settings', 'repo_settings');
  auditSetting('POST', '/repos/groups', 'repo_settings');
  auditSetting('DELETE', '/repos/groups/:id', 'repo_settings');
  auditSetting('PATCH', '/repos/:id', 'repo_settings');
  auditSetting('PUT', '/connections/:id/opt-ins/:capability', 'opt_in');
  owner.post('/account/export', auditRoute(audit, { action: 'account.export' }));
  owner.post('/account/delete-everything', auditRoute(audit, { action: 'account.delete_everything' }));
  owner.put('/publications/:reportId', auditRoute(audit, (c) => ({ action: 'share.publish', target: { kind: 'report', id: c.req.param('reportId') } })));
  owner.delete('/publications/:reportId', auditRoute(audit, (c) => ({ action: 'share.unpublish', target: { kind: 'report', id: c.req.param('reportId') } })));

  const backupConfirmed = () => {
    const s = setupState.get(db);
    return s.keyBackupConfirmed && s.keyBackupConfirmedKeyId === keyInfo.keyId;
  };

  // --- Better Auth -------------------------------------------------------------------------------------------
  api.on(['GET', 'POST'], '/auth/*', async (c) => {
    // Allow-list . The path is the WHATWG-parsed pathname of the request URL, the same value Better Auth
    // routes on (dot segments already resolved, query excluded); it must equal an allowed path exactly, so case,
    // trailing slash, `//`, `;` and percent-encoded spellings never match and answer like the API catch-all.
    const pathname = new URL(c.req.raw.url).pathname;
    const path = pathname.startsWith(`${AUTH_BASE_PATH}/`) ? pathname.slice(AUTH_BASE_PATH.length) : '';
    // OAuth sign-in (P1.5-e): the start and the redirect target of each registered provider, nothing else. Token,
    // account-info and linking endpoints stay unreachable.
    const socialRoute =
      auth.socialProviderIds.length > 0 &&
      ((c.req.method === 'POST' && path === SOCIAL_SIGN_IN_PATH) ||
        (c.req.method === 'GET' && auth.socialProviderIds.some((id) => path === socialCallbackPath(id))));
    if (!socialRoute && !AUTH_ALLOWED_ROUTES.some((r) => r.method === c.req.method && r.path === path)) {
      return c.json({ error: 'not_found' }, 404);
    }

    // Better Auth's rate limiter and the login throttle key on the same client address: the TCP peer, or the
    // X-Forwarded-For client when the peer is a trusted proxy (client-ip.ts). A client-sent copy of the header is
    // always discarded.
    const headers = new Headers(c.req.raw.headers);
    headers.delete(CLIENT_IP_HEADER);
    const ip = clientIp(c);
    if (ip) headers.set(CLIENT_IP_HEADER, ip);
    const request = new Request(c.req.raw, { headers });

    // Login throttle (§11.7). Unknown client addresses share one bucket; they are never exempt.
    const client = ip === undefined ? 'unknown' : throttleKey(ip);
    const tooMany = (retryAfterSeconds: number) => {
      c.header('Retry-After', String(retryAfterSeconds));
      return c.json({ error: 'too_many_attempts' }, 429);
    };
    if (c.req.method === 'POST' && (SIGN_IN_PATHS as readonly string[]).includes(path)) {
      const decision = loginThrottle.begin(client);
      if (!decision.allowed) {
        logger.warn({ event: 'auth.login_throttled', path }, 'sign-in refused: too many failed attempts');
        return tooMany(decision.retryAfterSeconds);
      }
      const kind = path === '/sign-in/email' ? 'password' : 'passkey';
      let ran = false;
      let res: Response;
      try {
        res = await audited(
          c,
          audit,
          { action: 'auth.login', detail: { method: kind } },
          async () => {
            ran = true;
            try {
              const r = await authHandler(request);
              decision.finish(classifySignInResponse(kind, r.status, await errorCode(r)));
              return r;
            } catch (err) {
              decision.finish('neutral');
              throw err;
            }
          },
          async (r) => ({ actor: actorOf(await signedInUserId(r)) }),
        );
      } finally {
        // No audit row, no sign-in attempt: the throttle counts nothing.
        if (!ran) decision.finish('neutral');
      }
      return ran ? stripSessionTokens(res) : res;
    }
    if (path === '/sign-out') {
      // The session is read before it ends, so the row names who signed out. Without a session there is nothing to end
      // and nothing to record: an anonymous caller must not be able to write audit rows at will.
      // A failed session read is not "no session": with the audit log on, ending a real session unrecorded would fail
      // open, so the caller retries instead.
      let session: Awaited<ReturnType<typeof auth.getSession>>;
      try {
        session = await auth.getSession(c.req.raw.headers);
      } catch (err) {
        if (audit.enabled) return auditUnavailableResponse(c);
        throw err;
      }
      if (session === null) return stripSessionTokens(await authHandler(request));
      setAuditActor(session.user);
      return audited(c, audit, { action: 'auth.logout' }, async () => stripSessionTokens(await authHandler(request)));
    }
    if (c.req.method === 'GET' && path.startsWith('/callback/')) {
      const lockedFor = loginThrottle.lockedFor(client);
      if (lockedFor > 0) return tooMany(lockedFor);
      if (!audit.enabled) return authHandler(request);
      // Only a callback for a sign-in this server started is audited: its `state` parameter names an unexpired
      // `auth-state:<state>` row in `verification` (Better Auth's database state strategy). The Cookie header is not
      // consulted: parsing it differently from Better Auth could make a real sign-in look unissued. Anything else is
      // passed to Better Auth, which refuses it with the same redirect as before.
      const stateParam = new URL(request.url).searchParams.get('state') ?? '';
      let identifier: string | undefined;
      if (stateParam !== '') {
        const candidate = oauthStateIdentifier(stateParam);
        try {
          // Real time, as Better Auth checks the row's expiry.
          if (verificationLive(handle, candidate, new Date())) identifier = candidate;
        } catch {
          // Fail closed: a sign-in that may be real must not complete unrecorded.
          return auditUnavailableResponse(c);
        }
      }
      if (identifier === undefined) {
        noteUnauditedCallback();
        const res = await authHandler(request);
        // Backstop: should a callback the gate took for unissued still sign someone in, it is recorded after the
        // fact (outcome ok, the new session's user). If that row cannot be written, the response is a 503 without
        // the session cookie: no sign-in completes unrecorded.
        const sessionCookie = sessionCookieFrom(res);
        if (sessionCookie === undefined) return res;
        try {
          audit.begin({ action: 'auth.login', detail: { method: 'oauth' } }).finish('ok', { actor: await sessionActor(sessionCookie) });
        } catch (err) {
          if (err instanceof AuditUnavailableError) return auditUnavailableResponse(c);
          throw err;
        }
        return res;
      }
      // A second callback for a state still being audited is refused (Better Auth's state error code): passing it on
      // could sign in without a row, auditing it would write a second one.
      if (auditedStates.has(identifier)) return c.redirect('/login?error=state_mismatch', 302);
      auditedStates.add(identifier);
      try {
        // OAuth sign-in completes here with a redirect, success or not: the outcome is whether a session cookie was
        // set, and the actor is that session's user (read back through Better Auth, never from the provider).
        let entry: ReturnType<typeof audit.begin>;
        try {
          entry = audit.begin({ action: 'auth.login', detail: { method: 'oauth' } });
        } catch (err) {
          if (err instanceof AuditUnavailableError) return auditUnavailableResponse(c);
          throw err;
        }
        let res: Response;
        try {
          res = await authHandler(request);
        } catch (err) {
          entry.finish('error');
          throw err;
        }
        const sessionCookie = sessionCookieFrom(res);
        const actor = sessionCookie === undefined ? null : await sessionActor(sessionCookie);
        entry.finish(res.status >= 500 ? 'error' : sessionCookie !== undefined ? 'ok' : 'denied', { actor });
        return res;
      } finally {
        // Replay bound: Better Auth (1.7, state.mjs) looks the state row up, then checks the signed state cookie, and
        // deletes the row only after that check passes. A callback with a valid state but a tampered cookie leaves the
        // row alive, so it could be replayed for one audit row each. The row is consumed here once the audited
        // callback is done, whatever its outcome: each issued state yields at most one audit row.
        try {
          deleteVerifications(handle, identifier);
        } catch (err) {
          logger.warn({ event: 'auth.callback_state_cleanup_failed', err }, 'could not delete the OAuth state row after the callback');
        }
        auditedStates.delete(identifier);
      }
    }
    if (path === PASSKEY_AUTH_OPTIONS_PATH) {
      const lockedFor = loginThrottle.lockedFor(client);
      if (lockedFor > 0) return tooMany(lockedFor);
    }
    return stripSessionTokens(await authHandler(request));
  });

  // --- Setup (no session) ------------------------------------------------------------------------------------
  // `passkeyAvailable` tells the login screen whether to offer passkey sign-in. It discloses one bit to anyone who can
  // reach the instance: whether at least one passkey is enrolled (docs/security.md).
  api.get('/setup/status', (c) =>
    c.json({
      adminExists: users.countOwners(db) > 0,
      setupComplete: setupState.get(db).setupComplete,
      keyBackupConfirmed: backupConfirmed(),
      passkeyAvailable: anyPasskeyEnrolled(handle),
    }),
  );

  api.post('/setup/admin', async (c) => {
    let body: unknown;
    try {
      body = await readJson(c);
    } catch (err) {
      if (err instanceof BadBody) return badBodyResponse(c, err);
      throw err;
    }
    if (users.countOwners(db) > 0) return c.json({ error: 'admin_exists' }, 409);
    // The setup token is checked before the audit row: without it a caller is anonymous and must not be able to write
    // audit rows at will (the rejection is still logged).
    const token = typeof body === 'object' && body !== null ? (body as { setupToken?: unknown }).setupToken : undefined;
    if (!setupToken.verify(token)) {
      logger.warn({ event: 'setup.admin.invalid_token' }, 'rejected admin creation: invalid or expired setup token');
      return c.json({ error: 'invalid_setup_token' }, 401);
    }
    let createdId: string | undefined;
    return audited(
      c,
      audit,
      { action: 'admin.create', target: { kind: 'user' }, detail: { via: 'setup' } },
      async () => {
        // Checked again inside: another request may have used the token while this one waited for the audit row.
        if (!setupToken.verify(token)) return c.json({ error: 'invalid_setup_token' }, 401);
        const fields = invalidAdminFields(body);
        if (fields.length > 0) return c.json({ error: 'validation', fields }, 400);
        const result = await createAdmin(handle, body as { name: string; email: string; password: string });
        if (result.status === 'exists') return c.json({ error: 'admin_exists' }, 409);
        createdId = result.userId;
        setupToken.revoke();
        logger.info({ event: 'setup.admin.created' }, 'admin account created; setup token destroyed');
        return c.json({ ok: true }, 201);
      },
      async () => ({ targetId: createdId ?? null }),
    );
  });

  owner.get('/setup/key', (c) =>
    c.json({ keyId: keyInfo.keyId, source: keyInfo.source, path: keyInfo.path, backupConfirmed: backupConfirmed() }),
  );

  owner.post('/setup/key/confirm-backup', async (c) => {
    try {
      await readJson(c);
    } catch (err) {
      if (err instanceof BadBody) return badBodyResponse(c, err);
      throw err;
    }
    setupState.confirmKeyBackup(db, keyInfo.keyId);
    logger.info({ event: 'setup.key_backup_confirmed', keyId: keyInfo.keyId }, 'key backup confirmed');
    return c.json({ ok: true });
  });

  owner.post('/setup/complete', async (c) => {
    let body: unknown;
    try {
      body = await readJson(c);
    } catch (err) {
      if (err instanceof BadBody) return badBodyResponse(c, err);
      throw err;
    }
    const parsed = timezoneSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'validation', fields: ['timezone'] }, 400);
    if (!backupConfirmed()) return c.json({ error: 'key_backup_not_confirmed' }, 409);
    setupState.complete(db, parsed.data.timezone);
    logger.info({ event: 'setup.complete' }, 'setup complete');
    return c.json({ ok: true });
  });

  // --- Session routes (owner: /me also returns the instance timezone) -----------------------------------------
  owner.get('/me', (c) => {
    const { user } = c.get('session');
    return c.json({ user: { id: user.id, name: user.name, email: user.email }, timezone: setupState.get(db).timezone });
  });

  // Dashboard and repository settings read the database only (no engine, no provider call). They expose connection
  // and repository data, so like /connections they are owner-only (the instance has one owner; sign-up is disabled).
  const read = deps.p2.read ?? {};
  const now = read.now ?? (() => new Date());
  owner.route(
    '/dashboard',
    dashboardRoutes({
      db,
      now,
      ...(read.buildDashboard !== undefined ? { build: read.buildDashboard } : {}),
    }),
  );
  // Wrapped snapshots and the monthly report (P5) read the same data as the dashboard: owner-only too.
  const reportBuild = read.buildWrapped !== undefined ? { build: read.buildWrapped } : {};
  owner.route(
    '/wrapped',
    wrappedRoutes({ db, now, logger, ...reportBuild, ...(read.wrappedDigest !== undefined ? { digest: read.wrappedDigest } : {}) }),
  );
  // The share view of a stored Wrapped (P6, §11.5): allow-list fields only, but it also returns the composer's
  // private details, so it is owner-only like the other report routes.
  const reportDigest = read.wrappedDigest !== undefined ? { digest: read.wrappedDigest } : {};
  owner.route('/share', shareRoutes({ db, now, ...reportBuild, ...reportDigest, ...(deps.renderPng !== undefined ? { renderPng: deps.renderPng } : {}) }));
  // Public pages (§11.5): publishing is owner-only; the published share itself is served without a session, rate
  // limited per client address, with the same 404 for every slug that is not live.
  owner.route('/publications', publicationRoutes({ db, now, publicOrigin: deps.publicOrigin, ...reportBuild, ...reportDigest }));
  const publicGuards = deps.publicGuards ?? createPublicGuards(deps.clock ?? Date.now);
  api.route(
    '/public',
    publicRoutes({ db, now, publicOrigin: deps.publicOrigin, limiter: publicGuards.api, shareCache: publicGuards.shareCache, trustedProxies, ...reportBuild, ...reportDigest }),
  );
  // Public username lookup (ODW_PUBLIC_LOOKUP=on only): access.ts LOOKUP_API_ROUTES. Off registers nothing.
  const lanes = lookupLanes(deps.lookup);
  // Own-token-only lanes (P4) exist only beside the public lookup: no lookup route, only the signed-in generation.
  const ownLanes = lanes.length > 0 ? (deps.ownLookup ?? []) : [];
  if (lanes.length > 0) {
    api.route(
      '/lookup',
      lookupRoutes({ services: lanes, limiter: new SlidingWindowLimiter(LOOKUP_LIMIT_PER_MIN, PUBLIC_WINDOW_MS, deps.clock ?? Date.now), trustedProxies }),
    );
  }
  owner.route('/reports', reportRoutes({ db, now, ...reportBuild }));
  owner.route('/repos', repoRoutes(db, requireOwnerRole));

  // --- Account data and security (owner only, password re-entered) -------------------------------------------
  // One verifier for every password check: it shares the sign-in throttle's counters and lockout (§11.7).
  const lifecycle = deps.lifecycle ?? {};
  const secureCookies = lifecycle.secureCookies ?? false;
  const verifyReauth = createReauthVerifier({ handle, throttle: loginThrottle, clientKey, logger });
  owner.route(
    '/account',
    accountSecurityRoutes({
      handle,
      account: auth.account,
      verifyReauth,
      stepUps: new StepUpStore(handle, deps.clock ?? Date.now),
      logger,
      // Better Auth writes session expiry with the system clock, so other sessions are counted against it too.
      now: () => new Date(),
    }),
  );
  owner.route(
    '/account',
    accountRoutes({
      handle,
      verifyReauth,
      setupToken,
      authCookieNames: Object.values(authCookieNames(secureCookies)).map((n) => n.name),
      secureCookies,
      backupDir: lifecycle.backupDir ?? null,
      lock: lifecycle.lock ?? new MaintenanceLock(),
      auditTombstone: audit.tombstone,
      logger,
      now: lifecycle.now ?? (() => new Date()),
      ...(lifecycle.onWiped !== undefined ? { onWiped: lifecycle.onWiped } : {}),
    }),
  );

  // --- Provider connections, sync, identity (owner only) ------------------------------------------------------
  owner.route('/providers', providerRoutes(deps.p2.connections));
  owner.route('/connections', connectionRoutes(deps.p2.connections, logger));
  owner.route('/sync', syncRoutes(deps.p2.engine, deps.p2.connections));
  owner.route('/identity', identityRoutes(deps.p2.identity, deps.p2.engine));

  // --- Audit log (owner only, read) ---------------------------------------------------------------------------
  // Not served with ODW_AUDIT=off: the path then answers like any unknown owner path.
  if (audit.enabled) owner.route('/owner/audit', auditRoutes(audit));
  owner.route(
    '/owner/health',
    ownerHealthRoutes({
      handle,
      now: () => new Date(),
      flags: { audit: audit.enabled, analytics: deps.analyticsEnabled === true },
      // Lookup lane quota and breakers (ODW_PUBLIC_LOOKUP=on only; off: no `lookup` key).
      ...(lanes.length > 0 ? { lookup: [...lanes, ...ownLanes] } : {}),
    }),
  );

  // An unknown path under an owner prefix answers like before: 401 or 403 unless signed in as the owner, then 404.
  // `/x/*` also matches `/x` itself.
  // `/owner` (the audit log) exists only with ODW_AUDIT=on; off, `/api/owner/*` stays an unknown path (404) as in v1.2.5.
  for (const prefix of audit.enabled ? ['/owner', ...OWNER_PREFIXES] : OWNER_PREFIXES) {
    owner.all(`${prefix}/*`, (c) => c.json({ error: 'not_found' }, 404));
  }
  mountGuarded(api, owner, requireOwner);

  // --- A public user's own account (P1.5-e): only with OAuth sign-in configured, so the flags-off route table is
  // unchanged. Distinct paths from /account: every handler is scoped to the session's own user id.
  if (auth.socialProviderIds.length > 0) {
    const me = new Hono<Env>();
    me.post('/me/export', auditRoute(audit, { action: 'account.export' }));
    me.post('/me/sessions/revoke-others', auditRoute(audit, { action: 'settings.change', detail: { setting: 'sessions' } }));
    me.post('/me/delete', auditRoute(audit, (c) => ({ action: 'account.delete', target: { kind: 'user', id: (c.get('session') as AuthSession).user.id } })));
    me.route(
      '/',
      meRoutes({
        handle,
        verifyReauth,
        revokeOtherSessions: (headers) => auth.account.revokeOtherSessions(headers),
        authCookieNames: Object.values(authCookieNames(secureCookies)).map((n) => n.name),
        secureCookies,
        auditTombstone: audit.tombstone,
        logger,
        now: () => new Date(),
        ...(lanes.length > 0 ? { ownSubject: (userId: string) => ownSubject(handle, [...lanes, ...ownLanes], userId) } : {}),
      }),
    );
    // P2 claimed reports: also only with the public lookup on (claims are of lookup subjects). access.ts
    // CLAIM_API_ROUTES; every handler is scoped to the session's own user id and own sign-in account.
    if (lanes.length > 0) {
      const claims = createClaimStore(handle.sqlite);
      const sessionUser = (c: Context<Env>) => (c.get('session') as AuthSession).user.id;
      // Every claim action names the session's own user id, never the provider account id: the subject follows from
      // the user's own sign-in account on the server, and a self-delete tombstones every `user` target
      // (anonymiseAuditAccounts), so no audit row keeps the deleted account's provider id.
      const ownTarget = (c: Context<Env>) => ({ kind: 'user' as const, id: sessionUser(c) });
      const yearDetail = (c: Context<Env>) => ({ year: c.req.param('year') });
      me.post('/me/claim', auditRoute(audit, (c) => ({ action: 'lookup.claim', target: ownTarget(c) })));
      me.post('/me/unclaim', auditRoute(audit, (c) => ({ action: 'lookup.unclaim', target: ownTarget(c) })));
      me.post('/me/report/:year/refresh', auditRoute(audit, (c) => ({ action: 'lookup.refresh', target: ownTarget(c), detail: yearDetail(c) })));
      me.post('/me/report/:year/publish', auditRoute(audit, (c) => ({ action: 'lookup.publish', target: ownTarget(c), detail: yearDetail(c) })));
      me.post('/me/report/:year/unpublish', auditRoute(audit, (c) => ({ action: 'lookup.unpublish', target: ownTarget(c), detail: yearDetail(c) })));
      if (ownLanes.length > 0) {
        // Per signed-in user, ahead of the audit row: a user looping generate gets 429 without a job or an audit row.
        const generateLimiter = new SlidingWindowLimiter(GENERATE_LIMIT_PER_MIN, PUBLIC_WINDOW_MS, deps.clock ?? Date.now);
        me.post(
          '/me/report/:year/generate',
          async (c, next) => {
            const decision = generateLimiter.hit(sessionUser(c));
            if (!decision.allowed) {
              c.header('Retry-After', String(decision.retryAfterSeconds));
              return c.json({ error: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds }, 429);
            }
            await next();
            return undefined;
          },
          auditRoute(audit, (c) => ({ action: 'lookup.generate', target: ownTarget(c), detail: yearDetail(c) })),
        );
      }
      me.post('/me/lookup-block', auditRoute(audit, (c) => ({ action: 'lookup.self_block', target: ownTarget(c) })));
      me.post('/me/lookup-unblock', auditRoute(audit, (c) => ({ action: 'lookup.self_unblock', target: ownTarget(c) })));
      me.route(
        '/',
        claimRoutes({
          handle,
          claims,
          lookupStore: createLookupStore(handle.sqlite),
          lookups: lanes,
          ...(ownLanes.length > 0 ? { ownLookups: ownLanes } : {}),
          ...(deps.reportJobs !== undefined ? { jobs: deps.reportJobs } : {}),
          readOwnToken: deps.readOwnToken,
          logger,
          now: () => new Date(),
        }),
      );
      // The published page: no session, rate limited like the owner's public pages (access.ts USER_PAGE_API_ROUTES).
      api.route('/u', userPageRoutes({ claims, limiter: publicGuards.api, trustedProxies }));
    }
    const signedIn = signedInGuard((headers) => auth.getSession(headers));
    mountGuarded(api, me, (c, next) =>
      signedIn(c, async () => {
        setAuditActor(c.get('session').user);
        await next();
      }),
    );
  }

  api.all('*', (c) => c.json({ error: 'not_found' }, 404));
  return api;
}

/** `/healthz`: liveness plus a trivial DB query. Exposes nothing else. */
export function healthHandler(handle: DatabaseHandle) {
  return (c: Context) => {
    let ok = false;
    try {
      ok = ping(handle.db);
    } catch {
      ok = false;
    }
    c.header('Cache-Control', 'no-store');
    return ok ? c.json({ status: 'ok' }) : c.json({ status: 'error' }, 503);
  };
}
