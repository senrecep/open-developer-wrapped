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

export interface LookupService {
  /** Provider id in the route (`/api/lookup/:provider/:login`). */
  readonly provider: string;
  /** Turnstile site key for the browser, or null when the challenge is off (http instances only). */
  readonly turnstileSiteKey: string | null;
  /** The canonical login, or null when `raw` cannot be a login. */
  canonicalLogin(raw: string): string | null;
  /** Years that can be looked up, inclusive. */
  years(): { min: number; max: number };
  lookup(req: LookupRequest): Promise<LookupOutcome>;
  /** Stops the prune timer and aborts requests in flight. */
  close(): void;
}
