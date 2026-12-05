import type { AuthSession } from '../auth.js';

/** Hono environment of the `/api` sub-application: the session set by requireSession. */
export type ApiEnv = { Variables: { session: AuthSession } };
