import type { AuthSession } from '../auth.js';

/**
 * Hono environment of the `/api` sub-application: the session set by requireSession, and `cacheControl`, which a
 * route sets only when its answer may be cached (the public lookup); every other API answer is `no-store`.
 */
export type ApiEnv = { Variables: { session: AuthSession; cacheControl: string } };
