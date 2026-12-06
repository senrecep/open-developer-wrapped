// `/api/account` security routes: change password, sign out other sessions, passkey enrollment and removal. Every
// change requires the current password in the same request, checked through the sign-in throttle (shared counters,
// lockout and 429), or, for the second step of passkey enrollment, a single-use step-up token minted by that check and
// bound to the session. Session age authorizes nothing. Better Auth does the work through `auth.api.*` server-side;
// none of these Better Auth endpoints is reachable under `/api/auth`.
import { countOtherSessions, type DatabaseHandle } from '@odw/db';
import { Hono, type Context } from 'hono';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../../admin.js';
import { AuthCallError, type OdwAccountApi } from '../../auth.js';
import type { Logger } from '../../logger.js';
import type { ApiEnv } from '../env.js';
import {
  INVALID_BODY,
  isPasswordInput,
  isReauthFailure,
  readBoundedJsonObject,
  readReauthBody,
  REAUTH_BODY_MAX_BYTES,
  reauthFailureResponse,
  type VerifyReauth,
} from '../reauth.js';
import { STEP_UP_TTL_MS, type StepUpStore } from '../step-up.js';

/** Largest accepted passkey registration body (a WebAuthn attestation is a few kilobytes). */
export const PASSKEY_REGISTER_BODY_MAX_BYTES = 32 * 1024;
export const PASSKEY_NAME_MAX_LENGTH = 64;
export const DEFAULT_PASSKEY_NAME = 'Passkey';

export interface AccountSecurityDeps {
  handle: DatabaseHandle;
  account: OdwAccountApi;
  verifyReauth: VerifyReauth;
  stepUps: StepUpStore;
  logger: Logger;
  now: () => Date;
}

function passkeyName(v: unknown): string | null {
  if (v === undefined || v === null) return DEFAULT_PASSKEY_NAME;
  if (typeof v !== 'string') return null;
  const name = v.trim();
  if (name === '') return DEFAULT_PASSKEY_NAME;
  return name.length <= PASSKEY_NAME_MAX_LENGTH ? name : null;
}

export function accountSecurityRoutes(deps: AccountSecurityDeps): Hono<ApiEnv> {
  const { handle, account, stepUps, logger } = deps;
  const r = new Hono<ApiEnv>();
  const headersOf = (c: Context<ApiEnv>) => c.req.raw.headers;

  r.get('/security', async (c) => {
    const session = c.get('session');
    const passkeys = await account.listPasskeys(headersOf(c));
    return c.json({ passkeys, otherSessions: countOtherSessions(handle, session.user.id, session.sessionId, deps.now()) });
  });

  r.post('/password', async (c) => {
    const read = await readBoundedJsonObject(c, REAUTH_BODY_MAX_BYTES);
    if (isReauthFailure(read)) return reauthFailureResponse(c, read);
    const { currentPassword, newPassword } = read.value;
    if (!isPasswordInput(currentPassword)) return reauthFailureResponse(c, INVALID_BODY);
    // New-password rules are checked before the password: a refused new password tells nothing about the current one.
    if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN_LENGTH || newPassword.length > PASSWORD_MAX_LENGTH) {
      return c.json({ error: 'validation', fields: ['newPassword'] }, 400);
    }
    if (newPassword === currentPassword) return c.json({ error: 'password_unchanged' }, 400);
    const verdict = await deps.verifyReauth(c, currentPassword);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    let setCookies: string[];
    try {
      ({ setCookies } = await account.changePassword(headersOf(c), currentPassword, newPassword));
    } catch (err) {
      if (!(err instanceof AuthCallError)) throw err;
      logger.warn({ event: 'account.password_change_failed', code: err.code }, 'password change refused by the auth layer');
      return err.code === 'INVALID_PASSWORD' ? c.json({ error: 'reauth_failed' }, 401) : c.json({ error: 'password_change_failed' }, 400);
    }
    stepUps.clear();
    // Better Auth deleted every session of the user and opened a new one for this browser: forward its cookie.
    for (const cookie of setCookies) c.header('Set-Cookie', cookie, { append: true });
    logger.warn({ event: 'account.password_changed' }, 'password changed; every other session was signed out');
    return c.json({ ok: true });
  });

  r.post('/sessions/revoke-others', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    const session = c.get('session');
    const revoked = countOtherSessions(handle, session.user.id, session.sessionId, deps.now());
    await account.revokeOtherSessions(headersOf(c));
    stepUps.clear();
    logger.warn({ event: 'account.sessions_revoked', count: revoked }, 'every other session was signed out');
    return c.json({ revoked });
  });

  r.post('/passkeys/options', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    const { options, challengeCookie } = await account.passkeyRegistrationOptions(headersOf(c));
    // The signed challenge cookie stays on the server, bound to this session through the step-up record: the browser
    // cannot swap in another challenge (an authentication challenge in particular).
    const stepUpToken = stepUps.mint(c.get('session').sessionId, 'passkey-register', challengeCookie);
    logger.info({ event: 'account.passkey_options' }, 'passkey registration options issued');
    return c.json({ options, stepUpToken, expiresInSeconds: STEP_UP_TTL_MS / 1000 });
  });

  r.post('/passkeys', async (c) => {
    const read = await readBoundedJsonObject(c, PASSKEY_REGISTER_BODY_MAX_BYTES);
    if (isReauthFailure(read)) return reauthFailureResponse(c, read);
    const { stepUpToken, response } = read.value;
    const name = passkeyName(read.value['name']);
    if (typeof stepUpToken !== 'string' || typeof response !== 'object' || response === null || Array.isArray(response)) {
      return reauthFailureResponse(c, INVALID_BODY);
    }
    if (name === null) return c.json({ error: 'validation', fields: ['name'] }, 400);
    const challengeCookie = stepUps.consume(stepUpToken, c.get('session').sessionId, 'passkey-register');
    if (challengeCookie === null) {
      logger.warn({ event: 'account.passkey_step_up_rejected' }, 'passkey registration refused: missing, used or expired confirmation');
      return c.json({ error: 'step_up_required' }, 403);
    }
    try {
      const passkey = await account.verifyPasskeyRegistration(headersOf(c), challengeCookie, response, name);
      logger.warn({ event: 'account.passkey_added' }, 'passkey added');
      return c.json({ passkey }, 201);
    } catch (err) {
      if (!(err instanceof AuthCallError)) throw err;
      logger.warn({ event: 'account.passkey_registration_failed', code: err.code }, 'passkey registration failed');
      return c.json({ error: 'passkey_registration_failed' }, 400);
    }
  });

  r.post('/passkeys/delete', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const id = body.body['id'];
    if (typeof id !== 'string' || id.length < 1 || id.length > 128) return reauthFailureResponse(c, INVALID_BODY);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    try {
      await account.deletePasskey(headersOf(c), id);
    } catch (err) {
      // Unknown id, or a passkey of another user (Better Auth answers 401 for that): the same 404 either way.
      if (!(err instanceof AuthCallError) || ![401, 403, 404].includes(err.status)) throw err;
      return c.json({ error: 'not_found' }, 404);
    }
    logger.warn({ event: 'account.passkey_deleted' }, 'passkey deleted');
    return c.json({ ok: true });
  });

  return r;
}
