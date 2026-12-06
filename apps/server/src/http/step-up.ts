// Step-up tokens for two-request account actions (passkey enrollment): the first request checks the password through
// the sign-in throttle and mints a token; the second presents it. A token is single-use, lives at most five minutes,
// is bound to one session id and one purpose, and is kept in memory as a SHA-256 hash only.
import { createHash, randomBytes } from 'node:crypto';

export const STEP_UP_TTL_MS = 5 * 60 * 1000;
/** Upper bound on live tokens; the oldest is dropped first. One admin needs at most a handful. */
export const STEP_UP_MAX_TOKENS = 32;

export type StepUpPurpose = 'passkey-register';

interface Entry {
  sessionId: string;
  purpose: StepUpPurpose;
  expiresAt: number;
  /** Server-side data the second request needs (the signed passkey challenge cookie value). */
  data: string;
}

function digest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class StepUpStore {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly ttlMs: number = STEP_UP_TTL_MS,
    private readonly maxTokens: number = STEP_UP_MAX_TOKENS,
  ) {}

  /** Mints a token for `sessionId` and `purpose`; returns the token (32 random bytes, base64url). */
  mint(sessionId: string, purpose: StepUpPurpose, data: string): string {
    this.sweep();
    while (this.entries.size >= this.maxTokens) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
    const token = randomBytes(32).toString('base64url');
    this.entries.set(digest(token), { sessionId, purpose, expiresAt: this.clock() + this.ttlMs, data });
    return token;
  }

  /**
   * Redeems a token. Any presented token that exists is deleted, whether or not it matches: a token tried from another
   * session, for another purpose or after expiry is burned. Returns the stored data, or null.
   */
  consume(token: unknown, sessionId: string, purpose: StepUpPurpose): string | null {
    if (typeof token !== 'string' || token.length === 0 || token.length > 128) return null;
    const key = digest(token);
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    this.entries.delete(key);
    if (entry.sessionId !== sessionId || entry.purpose !== purpose || this.clock() >= entry.expiresAt) return null;
    return entry.data;
  }

  /** Drops every token (after a password change or a session revocation). */
  clear(): void {
    this.entries.clear();
  }

  /** Live (unexpired) tokens; for tests. */
  size(): number {
    this.sweep();
    return this.entries.size;
  }

  private sweep(): void {
    const now = this.clock();
    for (const [key, entry] of this.entries) if (now >= entry.expiresAt) this.entries.delete(key);
  }
}
