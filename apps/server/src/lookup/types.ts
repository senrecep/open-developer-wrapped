// The public lookup as the HTTP layer sees it. Kept apart from service.ts so the routes, the app and the API do not
// load the provider package: it is imported (dynamically, in bootstrap.ts) only with ODW_PUBLIC_LOOKUP=on.

export interface LookupRequest {
  /** Canonical login (see {@link LookupService.canonicalLogin}). */
  login: string;
  year: number;
  /** Throttle key of the client address (client-ip.ts throttleKey, or `unknown`); hashed before it is stored. */
  clientKey: string;
  /** The Turnstile token the browser sent (`X-Turnstile-Token`), if any. */
  challenge: string | undefined;
}

export type LookupOutcome =
  /** The allow-listed view model as stored (LookupViewModel JSON). `stale`: served past its freshness. */
  | { kind: 'ok'; payloadJson: string; etag: string; stale: boolean }
  /** Unknown login, or an account that asked not to be looked up: the same answer for both. */
  | { kind: 'not_found' }
  | { kind: 'organization' }
  /** Nothing cached and no challenge token: the browser must solve the challenge and retry. */
  | { kind: 'challenge_required' }
  | { kind: 'challenge_failed' }
  /** This client is over its budget. */
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  /** The instance cannot serve a cold lookup now (capacity, upstream limits, upstream failure). */
  | { kind: 'unavailable'; retryAfterSeconds: number };

export interface OwnFetchRequest {
  /** The account holder's own sign-in token (read server-side, never logged or returned). */
  token: string;
  /** Canonical login of the claimed account. */
  login: string;
  year: number;
  /** The claimed account's provider id; an answer for any other account is refused. */
  externalId: string;
}

export type OwnFetchOutcome =
  | { kind: 'ok'; login: string; payloadJson: string; etag: string; fetchedAt: string }
  /** The login now names another account (or none): the claim's account cannot be fetched by it. */
  | { kind: 'mismatch' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  /** The provider refused the token, or it carries a scope wider than read-only profile access. */
  | { kind: 'refused' }
  /** The bounded provider gate is full right now: nothing was asked of the provider; retry after a few seconds. */
  | { kind: 'busy'; retryAfterSeconds: number }
  | { kind: 'unavailable' };

/** A lane breaker as the owner health report shows it: `openUntil` is set while it is open. */
export interface LookupBreakerStatus {
  state: 'open' | 'closed';
  openUntil: string | null;
}

/**
 * Operational snapshot of one lookup lane (owner only, `GET /api/owner/health` `lookup`): the last rate-limit budget
 * the provider reported and the breaker states. Counts and times only: never a token, login or account.
 */
export interface LookupLaneStatus {
  provider: string;
  instance: string;
  /**
   * The last budget the provider reported for this lane's cold lookups (the instance token, or anonymous reads), kept
   * after its reset; null before the first. Own-token refreshes never change it. `low`: below the quota alarm
   * threshold and the reported reset not yet passed (false when the alarm is off; without a usable reset time, as
   * observed).
   */
  quota: { remaining: number; limit: number; resetAt: string | null; observedAt: string; low: boolean } | null;
  /** Breaker of cold lookups. */
  breaker: LookupBreakerStatus;
  /** Breaker of refreshes with users' own tokens. */
  ownBreaker: LookupBreakerStatus;
}

export interface LookupService {
  /**
   * Provider id in the route (`/api/lookup/:provider/:login`); also the id of the sign-in provider whose accounts
   * are lookup subjects (a public user's claim reads their own `account` row of this provider).
   */
  readonly provider: string;
  /** Instance of the lookup subjects (with `provider`, the key of every lookup row). */
  readonly instance: string;
  /** Turnstile site key for the browser, or null when the challenge is off (http instances only). */
  readonly turnstileSiteKey: string | null;
  /** The canonical login, or null when `raw` cannot be a login. */
  canonicalLogin(raw: string): string | null;
  /** The canonical account id of this lane, or null (absent: numeric ids). See LookupAdapter.canonicalExternalId. */
  canonicalExternalId?(raw: string): string | null;
  /** Years that can be looked up, inclusive. */
  years(): { min: number; max: number };
  lookup(req: LookupRequest): Promise<LookupOutcome>;
  /** Fetches the claimed account's report with the account holder's own token (P2 refresh); at most once a minute per account. */
  fetchOwn(req: OwnFetchRequest): Promise<OwnFetchOutcome>;
  /** The lane's operational snapshot (owner health). Absent on test fakes. */
  status?(): LookupLaneStatus;
  /** Stops the prune timer and aborts requests in flight. */
  close(): void;
}

/** One service, or one per provider lane (ODW_GITLAB_LOOKUP=on adds gitlab.com after github.com). */
export type LookupLanes = LookupService | readonly LookupService[];

/** The lanes as a list, in display order (the first is the default lane); empty when the lookup is off. */
export function lookupLanes(lanes: LookupLanes | undefined): readonly LookupService[] {
  if (lanes === undefined) return [];
  return Array.isArray(lanes) ? (lanes as readonly LookupService[]) : [lanes as LookupService];
}
