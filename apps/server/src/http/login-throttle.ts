/**
 * Login throttle (report §11.7: 5 failed attempts per 15 min per IP).
 *
 * - A client (its client address, see `client-ip.ts`; one shared bucket when the address is unknown) may fail at
 *   most {@link LOGIN_MAX_FAILURES} credential checks within a sliding {@link LOGIN_WINDOW_MS}. While that many
 *   failures are inside the window, every further sign-in attempt is refused until the oldest of them leaves it.
 *   There is no escalation: a lockout never lasts longer than one window.
 * - Only genuine credential failures count ({@link classifySignInResponse}): malformed requests, rate-limited
 *   requests and server errors do not, so a client cannot lock anyone out without guessing credentials, and the
 *   lockout only ever affects the guessing client's own address.
 * - A successful sign-in clears the client's failures. An attempt in flight counts as a failure until its response
 *   says otherwise, so parallel requests cannot slip past the limit before the first failures are recorded.
 *
 * State is in memory (single process, report §12), resets on restart, and is bounded to {@link LOGIN_MAX_CLIENTS}
 * clients.
 */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_CLIENTS = 10_000;
/**
 * Tracked clients examined per insert while the map is over {@link LOGIN_MAX_CLIENTS}: eviction is amortized O(1) per
 * new client instead of a full scan, so a flood of new addresses against a map full of active clients stays cheap.
 */
export const LOGIN_EVICT_BATCH = 64;

export type SignInOutcome = 'success' | 'failure' | 'neutral';

/**
 * What a sign-in response means for the throttle.
 * - `password` (`/sign-in/email`): 2xx is a success; 401 (Better Auth's INVALID_EMAIL_OR_PASSWORD) is a failure.
 * - `passkey` (`/passkey/verify-authentication`): 2xx is a success; 401 (unknown credential, bad signature) is a
 *   failure, and so is 400 with code AUTHENTICATION_FAILED, which the plugin returns when the assertion for a known
 *   credential fails verification by throwing (wrong challenge or origin, counter regression).
 * Everything else (400 validation or CHALLENGE_NOT_FOUND, 403, 413, 415, 429, 5xx) is neutral.
 */
export function classifySignInResponse(kind: 'password' | 'passkey', status: number, code: string | undefined): SignInOutcome {
  if (status >= 200 && status < 300) return 'success';
  if (status === 401) return 'failure';
  if (kind === 'passkey' && status === 400 && code === 'AUTHENTICATION_FAILED') return 'failure';
  return 'neutral';
}

interface ClientState {
  /** Failure times inside the window, oldest first; at most LOGIN_MAX_FAILURES entries. */
  failures: number[];
  inFlight: number;
}

export type ThrottleDecision = { allowed: true; finish(outcome: SignInOutcome): void } | { allowed: false; retryAfterSeconds: number };

export class LoginThrottle {
  readonly #clients = new Map<string, ClientState>();
  #evictVisits = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Number of clients currently tracked (bounded by {@link LOGIN_MAX_CLIENTS} unless all hold in-window failures or in-flight requests). */
  get size(): number {
    return this.#clients.size;
  }

  /** Tracked clients examined by eviction so far (diagnostics and tests: bounded by {@link LOGIN_EVICT_BATCH} per insert). */
  get evictVisits(): number {
    return this.#evictVisits;
  }

  /** Seconds until `client` may try again, or 0 when it is not locked out. */
  lockedFor(client: string): number {
    const state = this.#clients.get(client);
    if (!state) return 0;
    const t = this.now();
    this.#prune(state, t);
    return this.#lockSeconds(state, t);
  }

  /** Starts a sign-in attempt. Call `finish` exactly once with the outcome when the response is known. */
  begin(client: string): ThrottleDecision {
    const t = this.now();
    const state = this.#state(client, t);
    const locked = this.#lockSeconds(state, t);
    if (locked > 0) return { allowed: false, retryAfterSeconds: locked };
    if (state.failures.length + state.inFlight >= LOGIN_MAX_FAILURES) {
      // Only in-flight attempts can get here (recorded failures at the limit lock immediately): wait for them.
      return { allowed: false, retryAfterSeconds: 1 };
    }
    state.inFlight += 1;
    let done = false;
    return {
      allowed: true,
      finish: (outcome) => {
        if (done) return;
        done = true;
        state.inFlight -= 1;
        if (outcome === 'success') state.failures = [];
        else if (outcome === 'failure') {
          const end = this.now();
          this.#prune(state, end);
          state.failures.push(end);
          if (state.failures.length > LOGIN_MAX_FAILURES) state.failures.shift();
        }
      },
    };
  }

  #lockSeconds(state: ClientState, t: number): number {
    if (state.failures.length < LOGIN_MAX_FAILURES) return 0;
    const oldest = state.failures[state.failures.length - LOGIN_MAX_FAILURES] ?? t;
    return Math.max(1, Math.ceil((oldest + LOGIN_WINDOW_MS - t) / 1000));
  }

  #state(client: string, t: number): ClientState {
    let state = this.#clients.get(client);
    if (state) {
      this.#prune(state, t);
      // Refresh insertion order so the eviction below drops the least recently seen client.
      this.#clients.delete(client);
      this.#clients.set(client, state);
      return state;
    }
    state = { failures: [], inFlight: 0 };
    this.#clients.set(client, state);
    if (this.#clients.size > LOGIN_MAX_CLIENTS) this.#evict(t, client);
    return state;
  }

  #prune(state: ClientState, t: number): void {
    while (state.failures.length > 0 && t - (state.failures[0] ?? t) >= LOGIN_WINDOW_MS) state.failures.shift();
  }

  /**
   * Drops only clients that hold nothing: no failure inside the window and no request in flight. The client being
   * inserted is never dropped. When every tracked client is active the map is allowed to grow past the cap rather
   * than evicting someone's failures (which would let a key-cycling attacker reset its own count) or refusing new
   * clients (which would let an attacker lock the sole admin out); expiry pruning shrinks it again.
   *
   * Amortized: each call examines at most {@link LOGIN_EVICT_BATCH} of the least recently seen clients (the front of
   * the Map's insertion order). An active one is moved to the back, so the next call looks at different clients and
   * the sweep cycles through the whole map instead of rescanning the same active front.
   */
  #evict(t: number, keep: string): void {
    for (let i = 0; i < LOGIN_EVICT_BATCH && this.#clients.size > LOGIN_MAX_CLIENTS; i++) {
      const first = this.#clients.entries().next();
      if (first.done === true) return;
      const [key, s] = first.value;
      if (key === keep) return;
      this.#evictVisits += 1;
      this.#clients.delete(key);
      this.#prune(s, t);
      if (s.inFlight > 0 || s.failures.length > 0) this.#clients.set(key, s);
    }
  }
}
