// Shared infrastructure injected into adapters (report §9.4) and the credential boundary (rule R11).
// Interfaces only. Implementations: HttpClient in src/http/, RateGovernor in governor.ts; the logger is the app's.
import type { ConnectionId, InstantUtc } from '@odw/domain';
import type { RateLimitScope } from './errors.js';

// ---------- secrets & credentials ----------

/**
 * A secret value that never prints itself. Implementations (connections module) return a redacted placeholder from
 * toString/toJSON/inspect; only `reveal()` yields the raw value, and only inside AuthStrategy.authorize().
 */
export interface Secret {
  reveal(): string;
}

export interface TokenSet {
  accessToken: Secret;
  refreshToken?: Secret;
  /** e.g. 'bearer'. */
  tokenType: string;
  expiresAt?: InstantUtc;
  refreshTokenExpiresAt?: InstantUtc;
  scopes?: string[];
}

/** Decrypted credential material for one connection, in memory only. */
export type Credentials =
  | { kind: 'oauth'; authMethodId: string; tokens: TokenSet }
  | {
      kind: 'token';
      authMethodId: string;
      token: Secret;
      /** Extra fields some token kinds need (AuthMethodDescriptor.extraFields). */
      email?: string;
      username?: string;
      /** Account or organization the token was issued for; checked on connect, never stored with the credential. */
      resourceOwner?: string;
      expiresAt?: InstantUtc;
    };

/**
 * Per-connection credential access handed to adapters via ProviderDeps. Refresh is single-flight inside the
 * connections module; adapters never persist or log what they receive.
 */
export interface CredentialHandle {
  readonly connectionId: ConnectionId;
  /** Current credentials (refreshing first if they are known to be expired). */
  get(signal: AbortSignal): Promise<Credentials>;
  /** Forces a refresh after an AuthExpired{refreshable:true}; rejects with AuthExpired{refreshable:false} otherwise. */
  refresh(signal: AbortSignal): Promise<Credentials>;
}

/**
 * R11: `packages/sync` receives credentials only through this interface. Defined here, implemented by
 * `apps/server/src/connections` (the only module allowed to import the secrets module).
 */
export interface CredentialSource {
  forConnection(connectionId: ConnectionId, signal: AbortSignal): Promise<CredentialHandle>;
}

// ---------- HTTP ----------

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'DELETE';

export interface HttpRequest {
  method: HttpMethod;
  url: URL;
  /** Lowercase header names. */
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  /** Lowercase header names. */
  headers: Readonly<Record<string, string>>;
  bodyText: string;
}

/**
 * One transport attempt of a request (P6 outbound audit). A transport that retries reports every attempt, the
 * retried ones included. Carries no URL, header, body or token.
 */
export interface TransportAttempt {
  /** 1-based attempt number within one `send`. */
  attempt: number;
  /** The response status, or null when the attempt produced no response. */
  status: number | null;
  durationMs: number;
  /**
   * 'response': a status arrived; 'network_error': the connection or body read failed; 'timeout': the per-attempt
   * timeout fired; 'aborted': the caller's signal aborted the attempt while it was in flight; 'response_too_large':
   * the body (or its declared Content-Length) exceeded the client's byte cap and the request failed without a retry.
   */
  outcome: 'response' | 'network_error' | 'timeout' | 'aborted' | 'response_too_large';
}

/** Receives one call per transport attempt. Exceptions thrown by `onAttempt` are swallowed by the transport. */
export interface TransportObserver {
  onAttempt(a: TransportAttempt): void;
}

/**
 * Outbound HTTP for adapters (§9.5, §11.7). The guarded client (createGuardedHttpClient) enforces
 * manifest.allowedRoutes and their query rules, pins the origin and follows only allowed same-origin redirects.
 * Adapters apply AuthStrategy.authorize and the rate governor around `send`. A transport that supports it reports
 * each attempt to the optional `observer`; a client that ignores the parameter stays valid.
 */
export interface HttpClient {
  send(req: HttpRequest, signal: AbortSignal, observer?: TransportObserver): Promise<HttpResponse>;
}

// ---------- rate governor ----------

export interface BucketKey {
  host: string;
  providerUserId: string;
  bucket: string;
}

export interface RateObservation {
  remaining?: number;
  limit?: number;
  resetAt?: InstantUtc;
  retryAfterMs?: number;
  status?: number;
  /**
   * Set when the adapter classified the response as a rate limit (e.g. a GraphQL 200 whose error names a secondary
   * limit, §9.3 rows 6-7). A 429 counts as a limit even without it; a 403 only with it or with `remaining: 0`.
   */
  limited?: RateLimitScope;
}

/**
 * Per-key token buckets (§9.4). Every `acquire` takes a concurrency slot that the next `observe` for the same key
 * releases (call `observe` after every acquired request, also after failures, or `release` when there is nothing to
 * observe); a slot that is never released expires after the governor's lease time.
 */
export interface RateGovernor {
  acquire(bucket: BucketKey, cost: number, signal: AbortSignal): Promise<void>;
  observe(bucket: BucketKey, o: RateObservation): void;
  /** Releases one concurrency slot of the key without an observation. */
  release?(bucket: BucketKey): void;
}

/** Persisted governor state of one key (table rate_bucket_state). */
export interface BucketState extends BucketKey {
  remaining: number;
  resetAt: InstantUtc;
  updatedAt: InstantUtc;
}

/** Synchronous persistence port for governor state; the db layer implements it. */
export interface GovernorStore {
  load(k: BucketKey): BucketState | undefined;
  save(states: readonly BucketState[]): void;
}

/** Manifest seed for one governor bucket (§9.4 table). */
export interface RateBucketSeed {
  bucket: string;
  /** Units per window (requests or points). */
  capacity: number;
  windowMs: number;
  /** Fraction of capacity ODW paces to, e.g. 0.8. Defaults to 1. */
  paceFraction?: number;
  /** Who the provider counts against. */
  keyedBy: 'user' | 'app';
  /** 'headers' = corrected by rate-limit headers; 'client' = purely client-counted. */
  accounting: 'headers' | 'client';
  /** Max requests in flight for this bucket per user. */
  maxConcurrency?: number;
}

// ---------- clock & logging ----------

export interface Clock {
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** Structured fields only; typed serializers redact secrets, emails and query strings (§11.3, §11.7). */
export type LogFields = Readonly<Record<string, unknown>>;

export interface RedactingLogger {
  debug(fields: LogFields, msg: string): void;
  info(fields: LogFields, msg: string): void;
  warn(fields: LogFields, msg: string): void;
  error(fields: LogFields, msg: string): void;
  child(bindings: LogFields): RedactingLogger;
}

export interface ProviderDeps {
  /** Guarded for 'read' and 'graphql_read' routes: allow-list, host pinning, same-origin redirects only (§9.5, §11.7). */
  http: HttpClient;
  /** Guarded for 'token' and 'revoke' routes only (auth module and disconnect); may reach manifest.authOrigin. */
  authHttp: HttpClient;
  /** Buckets keyed (host, providerUserId, bucket). */
  governor: RateGovernor;
  /** From the connections module; refresh is single-flight there. */
  credentials: CredentialHandle;
  /** Injectable for tests. */
  clock: Clock;
  logger: RedactingLogger;
  /** Per connection; validated (§9.5). */
  baseUrl: string;
}
