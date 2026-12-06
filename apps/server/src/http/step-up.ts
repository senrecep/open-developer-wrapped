// Step-up tokens for two-request account actions (passkey enrollment): the first request checks the password through
// the sign-in throttle and mints a token; the second presents it. A token is single-use, lives at most five minutes,
// is bound to one session id and one purpose, and is stored in the database (`step_up_token`, ACC-A8) as a SHA-256 hash
// only, so it survives a restart and works across processes that share the database. Deleting the session deletes its
// tokens; the maintenance job prunes expired rows.
import { createHash, randomBytes } from 'node:crypto';
import { countLiveStepUpTokens, deleteAllStepUpTokens, insertStepUpToken, takeStepUpToken, type DatabaseHandle } from '@odw/db';

export const STEP_UP_TTL_MS = 5 * 60 * 1000;
/** Upper bound on stored tokens; the oldest is dropped first. One admin needs at most a handful. */
export const STEP_UP_MAX_TOKENS = 32;

export type StepUpPurpose = 'passkey-register';

/** SHA-256 hex of a token: the only form in which a token is stored. */
export function stepUpTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class StepUpStore {
  constructor(
    private readonly handle: Pick<DatabaseHandle, 'sqlite'>,
    private readonly clock: () => number = Date.now,
    private readonly ttlMs: number = STEP_UP_TTL_MS,
    private readonly maxTokens: number = STEP_UP_MAX_TOKENS,
  ) {}

  /**
   * Mints a token for `sessionId` (a `session.id` that exists) and `purpose`; returns the token (32 random bytes,
   * base64url).
   */
  mint(sessionId: string, purpose: StepUpPurpose, data: string): string {
    const token = randomBytes(32).toString('base64url');
    const now = this.clock();
    insertStepUpToken(this.handle, { tokenHash: stepUpTokenHash(token), sessionId, purpose, data, expiresAt: now + this.ttlMs }, now, this.maxTokens);
    return token;
  }

  /**
   * Redeems a token. Any presented token that exists is deleted, whether or not it matches: a token tried from another
   * session, for another purpose or after expiry is burned. The delete is one statement, so a token is redeemed at
   * most once even by concurrent requests. Returns the stored data, or null.
   */
  consume(token: unknown, sessionId: string, purpose: StepUpPurpose): string | null {
    if (typeof token !== 'string' || token.length === 0 || token.length > 128) return null;
    const row = takeStepUpToken(this.handle, stepUpTokenHash(token));
    if (row === null) return null;
    if (row.sessionId !== sessionId || row.purpose !== purpose || this.clock() >= row.expiresAt) return null;
    return row.data;
  }

  /** Drops every token (after a password change or a session revocation). */
  clear(): void {
    deleteAllStepUpTokens(this.handle);
  }

  /** Live (unexpired) tokens; for tests. */
  size(): number {
    return countLiveStepUpTokens(this.handle, this.clock());
  }
}
