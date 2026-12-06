// Re-authentication for destructive or bulk-read account actions (report §11.6): the signed-in admin repeats the
// password. Failures share the sign-in throttle (§11.7), so re-auth cannot be used to guess passwords faster.
import type { DatabaseHandle } from '@odw/db';
import { verifyPassword } from 'better-auth/crypto';
import type { Context } from 'hono';
import { PASSWORD_MAX_LENGTH } from '../admin.js';
import type { Logger } from '../logger.js';
import type { ApiEnv } from './env.js';
import { isJson } from './body.js';
import type { LoginThrottle } from './login-throttle.js';

/** Largest accepted re-auth request body. */
export const REAUTH_BODY_MAX_BYTES = 4 * 1024;

export type ReauthFailure =
  | { status: 400; body: { error: 'invalid_body' } }
  | { status: 401; body: { error: 'reauth_failed' } }
  | { status: 429; body: { error: 'too_many_attempts' }; retryAfter: number };

export const INVALID_BODY: ReauthFailure = { status: 400, body: { error: 'invalid_body' } };
const REAUTH_FAILED: ReauthFailure = { status: 401, body: { error: 'reauth_failed' } };

export interface ReauthDeps {
  handle: DatabaseHandle;
  /** The sign-in throttle instance (one per process): re-auth failures and sign-in failures share a budget. */
  throttle: LoginThrottle;
  /** Throttle key of the requesting client (same derivation as for sign-in). */
  clientKey(c: Context<ApiEnv>): string;
  logger: Logger;
}

export type VerifyReauth = (c: Context<ApiEnv>, password: string) => Promise<'ok' | ReauthFailure>;

/**
 * Reads a JSON object body of at most `maxBytes` with a JSON content type. Returns `{ value }` (wrapped, so a body
 * shaped like a failure cannot pass for one), or the 400 failure for anything else (wrong content type, empty, too large, invalid UTF-8 or JSON, not an object).
 */
export async function readBoundedJsonObject(c: Context<ApiEnv>, maxBytes: number): Promise<{ value: Record<string, unknown> } | ReauthFailure> {
  if (!isJson(c)) return INVALID_BODY;
  const declared = c.req.header('content-length');
  if (declared !== undefined && /^\d+$/.test(declared.trim()) && Number(declared) > maxBytes) return INVALID_BODY;
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) return INVALID_BODY;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)) as unknown;
  } catch {
    return INVALID_BODY;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return INVALID_BODY;
  return { value: body as Record<string, unknown> };
}

/** True for a password field value the re-auth check accepts: a string of 1-128 characters. */
export function isPasswordInput(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= PASSWORD_MAX_LENGTH;
}

/**
 * Reads a small JSON object body for a re-auth route: at most {@link REAUTH_BODY_MAX_BYTES}, JSON content type,
 * an object with `password` of 1-128 characters. Returns the parsed object or the 400 failure.
 */
export async function readReauthBody(c: Context<ApiEnv>): Promise<{ password: string; body: Record<string, unknown> } | ReauthFailure> {
  const read = await readBoundedJsonObject(c, REAUTH_BODY_MAX_BYTES);
  if (isReauthFailure(read)) return read;
  const password = read.value['password'];
  if (!isPasswordInput(password)) return INVALID_BODY;
  return { password, body: read.value };
}

export function isReauthFailure(v: unknown): v is ReauthFailure {
  return typeof v === 'object' && v !== null && 'status' in v && 'body' in v;
}

/** Sends a re-auth failure (with Retry-After on 429). */
export function reauthFailureResponse(c: Context<ApiEnv>, f: ReauthFailure): Response {
  if (f.status === 429) c.header('Retry-After', String(f.retryAfter));
  return c.json(f.body, f.status);
}

/**
 * Builds `verifyReauth(c, password)`: checks `password` against the session user's Better Auth credential account
 * (provider_id 'credential'). 'ok' on success; 401 on a wrong password or when the user has no password account;
 * 429 with `retryAfter` while the client is locked out by the shared sign-in throttle. Only the outcome is logged.
 */
export function createReauthVerifier(deps: ReauthDeps): VerifyReauth {
  const { handle, throttle, logger } = deps;
  return async (c, password) => {
    const decision = throttle.begin(deps.clientKey(c));
    if (!decision.allowed) {
      logger.warn({ event: 'auth.reauth', outcome: 'throttled' }, 're-authentication refused: too many failed attempts');
      return { status: 429, body: { error: 'too_many_attempts' }, retryAfter: decision.retryAfterSeconds };
    }
    try {
      const userId = c.get('session').user.id;
      const row = handle.sqlite.prepare("SELECT password AS hash FROM account WHERE user_id = ? AND provider_id = 'credential'").get(userId) as
        | { hash: string | null }
        | undefined;
      if (row?.hash === null || row?.hash === undefined) {
        decision.finish('neutral');
        logger.warn({ event: 'auth.reauth', outcome: 'no_password' }, 're-authentication failed: no password account');
        return REAUTH_FAILED;
      }
      const ok = await verifyPassword({ hash: row.hash, password });
      decision.finish(ok ? 'success' : 'failure');
      logger.info({ event: 'auth.reauth', outcome: ok ? 'ok' : 'failed' }, ok ? 're-authentication succeeded' : 're-authentication failed');
      return ok ? 'ok' : REAUTH_FAILED;
    } catch (err) {
      decision.finish('neutral');
      throw err;
    }
  };
}
