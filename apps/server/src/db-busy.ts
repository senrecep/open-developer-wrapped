// SQLite "database is locked" detection for process role `web` (P1.5), which answers it with 503 + Retry-After.
import { AsyncLocalStorage } from 'node:async_hooks';

/** True for SQLite's "database is locked" (SQLITE_BUSY and its extended codes), also when wrapped as a cause. */
export function isSqliteBusy(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

const authCall = new AsyncLocalStorage<{ busy: unknown }>();

/** Better Auth's onAPIError hook: remembers a database-busy error of the tracked request (no-op when untracked). */
export function noteAuthError(err: unknown): void {
  const s = authCall.getStore();
  if (s !== undefined && s.busy === undefined && isSqliteBusy(err)) s.busy = err;
}

/**
 * Runs a Better Auth handler call. Better Auth turns an internal error into its own 500 response; when that error was
 * SQLITE_BUSY it is rethrown instead, so the app's error handler answers 503 + Retry-After like every other route.
 */
export async function rethrowAuthBusy(call: () => Promise<Response>): Promise<Response> {
  const s: { busy: unknown } = { busy: undefined };
  const res = await authCall.run(s, call);
  if (s.busy !== undefined && res.status >= 500) throw s.busy;
  return res;
}
