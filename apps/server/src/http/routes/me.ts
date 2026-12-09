// A public user's own account (P1.5-e): export of their own rows, sign-out of their other sessions, and self-delete.
// Mounted only when OAuth sign-in is configured (no public user can exist otherwise), behind a signed-in guard that
// admits any role. Every handler is scoped to the session's user id; the owner uses /api/account instead.
import { countOtherSessions, createClaimStore, deleteUserAccount, OwnerAccountDeleteError, type ClaimSubject, type DatabaseHandle } from '@odw/db';
import { Hono, type Context } from 'hono';
import type { Logger } from '../../logger.js';
import type { ApiEnv } from '../env.js';
import { readReauthBody, reauthFailureResponse, isReauthFailure, type VerifyReauth } from '../reauth.js';

/** Phrase a self-delete must carry. */
export const SELF_DELETE_CONFIRMATION = 'DELETE MY ACCOUNT';

export interface MeRouteDeps {
  handle: DatabaseHandle;
  verifyReauth: VerifyReauth;
  revokeOtherSessions(headers: Headers): Promise<void>;
  authCookieNames: readonly string[];
  secureCookies: boolean;
  auditTombstone?: (accountId: string) => string;
  logger: Logger;
  now: () => Date;
  /** P2 (OAuth sign-in and the public lookup on): the session user's own lookup subject, for the export's opt-out state. */
  ownSubject?: (userId: string) => ClaimSubject | null;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * The user's own rows as an allow-list projection: no token, password, session token, key material or other user's
 * data. Exported for the projection test.
 */
export function userExport(handle: DatabaseHandle, userId: string, subject: ClaimSubject | null = null) {
  const user = handle.sqlite.prepare('SELECT id, name, role, created_at AS createdAt FROM "user" WHERE id = ?').get(userId) as
    | { id: string; name: string; role: string; createdAt: number }
    | undefined;
  if (user === undefined) return null;
  const signIns = (
    handle.sqlite
      .prepare('SELECT provider_id AS provider, created_at AS createdAt, token_last_used_at AS lastUsedAt FROM account WHERE user_id = ? ORDER BY created_at')
      .all(userId) as Array<{ provider: string; createdAt: number; lastUsedAt: number | null }>
  ).map((a) => ({ provider: a.provider, createdAt: iso(a.createdAt), tokenLastUsedAt: iso(a.lastUsedAt) }));
  const passkeys = (
    handle.sqlite.prepare('SELECT name, created_at AS createdAt FROM passkey WHERE user_id = ? ORDER BY created_at').all(userId) as Array<{
      name: string | null;
      createdAt: number | null;
    }>
  ).map((p) => ({ name: p.name, createdAt: iso(p.createdAt) }));
  const sessions = (handle.sqlite.prepare('SELECT count(*) AS n FROM session WHERE user_id = ?').get(userId) as { n: number }).n;
  const base = { user: { id: user.id, name: user.name, role: user.role, createdAt: iso(user.createdAt) }, signIns, passkeys, sessions };
  // P2: the claimed report (claim; per year the source, fetch time, publication and the stored allow-listed view model,
  // the same one /api/me/report/:year serves) and the own-account opt-out. Absent unless the claim tables hold rows
  // for this user or the caller passed the user's own subject.
  const claims = createClaimStore(handle.sqlite);
  const claim = claims.get(userId);
  const own = subject ?? claim;
  if (claim === null && own === null) return base;
  return {
    ...base,
    claim:
      claim === null
        ? null
        : {
            login: claim.login,
            createdAt: claim.createdAt,
            reports: claims.reports(userId).map((r) => ({
              year: r.year,
              source: r.source,
              fetchedAt: r.fetchedAt,
              publication: r.slug === null ? null : { slug: r.slug, path: `/u/${r.slug}`, publishedAt: r.publishedAt },
              report: JSON.parse(r.payloadJson) as unknown,
            })),
          },
    lookupBlock: own === null ? null : claims.blockState(own),
  };
}

export function meRoutes(deps: MeRouteDeps): Hono<ApiEnv> {
  const { handle, logger } = deps;
  const r = new Hono<ApiEnv>();
  const expireCookie = (c: Context<ApiEnv>, name: string) =>
    c.header('Set-Cookie', `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${deps.secureCookies ? '; Secure' : ''}`, { append: true });

  r.post('/me/export', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    const sessionUser = c.get('session').user.id;
    const data = userExport(handle, sessionUser, deps.ownSubject?.(sessionUser) ?? null);
    if (data === null) return c.json({ error: 'not_found' }, 404);
    logger.info({ event: 'account.user_exported' }, 'account export');
    c.header('Content-Disposition', 'attachment; filename="odw-account.json"');
    return c.json({ exportedAt: deps.now().toISOString(), ...data });
  });

  r.post('/me/sessions/revoke-others', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    const session = c.get('session');
    const revoked = countOtherSessions(handle, session.user.id, session.sessionId, deps.now());
    await deps.revokeOtherSessions(c.req.raw.headers);
    logger.warn({ event: 'account.sessions_revoked', count: revoked }, 'every other session was signed out');
    return c.json({ revoked });
  });

  r.post('/me/delete', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    if (body.body['confirm'] !== SELF_DELETE_CONFIRMATION) return c.json({ error: 'confirm_required' }, 400);
    const session = c.get('session');
    // The owner deletes the instance with /api/account/delete-everything; this route never removes it.
    if (session.user.role === 'owner') return c.json({ error: 'forbidden' }, 403);
    try {
      deleteUserAccount(handle, session.user.id, deps.auditTombstone !== undefined ? { auditTombstone: deps.auditTombstone } : {});
    } catch (err) {
      if (err instanceof OwnerAccountDeleteError) return c.json({ error: 'forbidden' }, 403);
      throw err;
    }
    for (const name of deps.authCookieNames) expireCookie(c, name);
    logger.warn({ event: 'account.user_deleted' }, 'a user deleted their account');
    return c.json({ status: 'deleted' });
  });

  return r;
}
