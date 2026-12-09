// Public username lookup (ODW_PUBLIC_LOOKUP=on): a bounded, read-only aggregate of one account's public contribution
// calendar for one year, built through @odw/analytics and @odw/reports and cached in SQLite.
//
// Order of the checks (cheap and local first, the provider last):
//   validate (route) -> login resolution, block, cache -> challenge token shape -> per-client quota already used up
//   (read only, so an over-quota client causes no siteverify call) -> Turnstile siteverify (fail-closed) -> per-client
//   DB quota (counted, also for a request that joins a lookup already in flight) -> join a lookup in flight ->
//   per-login cooldown -> circuit breaker and upstream budget -> bounded gate -> circuit breaker again -> global DB
//   quota (counted only for a lookup that reaches the provider) -> audit row (fail-closed) -> one provider request.
// Whenever a cold lookup cannot run and a stale snapshot exists, the stale snapshot is served instead.
import { createHash } from 'node:crypto';
import type { LookupSnapshotRow, LookupStore, LookupSubjectKey } from '@odw/db';
import type { HttpClient } from '@odw/provider-sdk';
import { buildLookupViewModel, LOOKUP_VIEW_VERSION } from '@odw/reports';
import { githubLookupAdapter, type AdapterResult, type LookupAdapter, type LookupBudget } from './adapters.js';
import type { AnalyticsForwarder } from '../analytics/events.js';
import type { AuditEntry, AuditLog } from '../audit/audit-log.js';
import type { LookupQuotaAlarm } from '../config.js';
import { GateFullError, LruCache } from '../http/public-rate-limit.js';
import type { Logger } from '../logger.js';
import type { TurnstileVerifier } from './turnstile.js';
import { plausibleTurnstileToken, TURNSTILE_TIMEOUT_MS } from './turnstile.js';
import type { LookupBreakerStatus, LookupLaneStatus, LookupOutcome, LookupRequest, LookupService, OwnFetchOutcome, OwnFetchRequest } from './types.js';

export interface LookupLimits {
  perClientPerDay: number;
  currentFreshMs: number;
  currentStaleMs: number;
  pastYearMs: number;
  loginMs: number;
  cooldownMs: number;
  cooldownEntries: number;
  concurrency: number;
  queue: number;
  queueWaitMs: number;
  providerTimeoutMs: number;
  budgetFloor: number;
  breakerFailures: number;
  breakerOpenMs: number;
  unauthorizedOpenMs: number;
  partialFreshMs: number;
  pruneEveryMs: number;
  quotaAlarmMinGapMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LOOKUP_LIMITS: Readonly<LookupLimits> = {
  /** Cold lookups per client address (hashed) per day, kept in the database (survives restarts). */
  perClientPerDay: 50,
  /** Current year: served fresh for 6 h, then stale (while a refresh cannot run) up to 24 h. */
  currentFreshMs: 6 * HOUR,
  currentStaleMs: 24 * HOUR,
  /** A past year no longer changes much: 30 days. */
  pastYearMs: 30 * DAY,
  /** Negative login resolutions (unknown, organization); a user's lasts as long as its snapshots. */
  loginMs: HOUR,
  /** One cold lookup per login and year per minute, whichever client asks. */
  cooldownMs: MINUTE,
  cooldownEntries: 10_000,
  /** Provider requests at once, waiting requests, longest wait. */
  concurrency: 8,
  queue: 32,
  queueWaitMs: 15_000,
  providerTimeoutMs: 20_000,
  /** No cold lookup while the upstream budget is below this share of its limit (until it resets). */
  budgetFloor: 0.2,
  /** Consecutive upstream failures that open the breaker, and for how long. */
  breakerFailures: 5,
  breakerOpenMs: MINUTE,
  /** The instance token was refused: no cold lookup for this long (the operator must fix the token). */
  unauthorizedOpenMs: 5 * MINUTE,
  /** A report cut short by the request or time budget (labelled partial) is fetched again sooner. */
  partialFreshMs: HOUR,
  pruneEveryMs: 10 * MINUTE,
  /**
   * Shortest time between two quota alarms of one lane (ODW_LOOKUP_QUOTA_ALARM): a provider whose rate-limit window
   * is short (gitlab.com resets every minute) would otherwise warn, and send `provider_quota`, once a window.
   */
  quotaAlarmMinGapMs: 15 * MINUTE,
};

/** Async semaphore with a bounded queue and a bounded wait (GateFullError either way). */
export class BoundedGate {
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(
    readonly concurrency: number,
    readonly queue: number,
    readonly waitMs: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.concurrency) {
      if (this.#waiting.length >= this.queue) throw new GateFullError();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const i = this.#waiting.indexOf(wake);
          if (i >= 0) this.#waiting.splice(i, 1);
          reject(new GateFullError());
        }, this.waitMs);
        timer.unref?.();
        this.#waiting.push(wake);
      });
    } else {
      this.#running += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next !== undefined) next();
      else this.#running -= 1;
    }
  }
}

export interface LookupServiceDeps {
  store: LookupStore;
  /** The provider lane (default: github.com). One service per lane: its gate, breakers and cooldowns are its own. */
  adapter?: LookupAdapter;
  /** Provider client (no retries; the instance token is added per request and never logged). */
  http: HttpClient;
  /** Instance token of cold lookups; null for a lane that reads anonymously (gitlab.com). */
  token: string | null;
  /** Null with ODW_TURNSTILE=off (http instances only). */
  turnstile: { siteKey: string; verifier: TurnstileVerifier } | null;
  /** ODW_LOOKUP_DAILY_LIMIT. */
  dailyLimit: number;
  /** Keyed hash of a client throttle key (HMAC with a key derived from the master key). */
  clientHash: (clientKey: string) => string;
  audit: AuditLog;
  logger: Logger;
  now?: () => Date;
  /**
   * ODW_LOOKUP_QUOTA_ALARM: one `lookup.quota_low` warning per reset window when the budget the provider reports for
   * this lane's cold lookups drops below it. Absent or null: no alarm.
   */
  quotaAlarm?: LookupQuotaAlarm | null;
  /** Analytics sink (ODW_ANALYTICS_SINK=umami only): the alarm also forwards `provider_quota`. Absent: no call. */
  analytics?: AnalyticsForwarder;
  /** Overrides for tests. */
  limits?: Partial<LookupLimits>;
}

/** Why the cold-lookup breaker opened (logged with `lookup.breaker_open`). */
type BreakerReason = 'rate_limited' | 'unauthorized' | 'failures';

/**
 * Backoff after a refresh with the user's own token ended `unavailable` (capped by `cooldownMs`): short enough for a
 * prompt retry after a provider hiccup, long enough that a failure the user can provoke cannot be looped.
 */
export const OWN_UNAVAILABLE_BACKOFF_MS = 10_000;
/** Retry-After of an own-token read refused because the bounded provider gate is full (`busy`). */
export const OWN_BUSY_RETRY_SECONDS = 5;

const NOT_FOUND: LookupOutcome = { kind: 'not_found' };
const ORGANIZATION: LookupOutcome = { kind: 'organization' };

const plus = (now: Date, ms: number) => new Date(now.getTime() + ms).toISOString();
const secondsUntil = (now: Date, iso: string | null, fallback: number) => {
  const t = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(t) ? Math.max(1, Math.ceil((t - now.getTime()) / 1000)) : fallback;
};

/** Strong ETag of a stored payload. */
export function lookupEtag(payloadJson: string): string {
  return `"${createHash('sha256').update(payloadJson, 'utf8').digest('hex').slice(0, 32)}"`;
}

type ColdOutcome = Extract<LookupOutcome, { kind: 'ok' | 'not_found' | 'organization' | 'unavailable' }>;

export function createLookupService(deps: LookupServiceDeps): LookupService {
  const limits = { ...LOOKUP_LIMITS, ...deps.limits };
  const adapter = deps.adapter ?? githubLookupAdapter;
  const KEY: LookupSubjectKey = { provider: adapter.provider, instance: adapter.instance };
  const now = deps.now ?? (() => new Date());
  const { store, logger } = deps;
  const gate = new BoundedGate(limits.concurrency, limits.queue, limits.queueWaitMs);
  const cooldown = new LruCache<number>(limits.cooldownEntries);
  const flights = new Map<string, Promise<ColdOutcome>>();
  const breaker = { failures: 0, openUntil: 0 };
  // Own-token refreshes have their own breaker, so a failure a user can provoke never pauses anonymous lookups. It
  // counts only provider failures (5xx, network), each account at most once per window of `breakerOpenMs`, so it
  // opens only when that many different accounts fail within one window (`counted` never holds more ids than that).
  // Own-token refreshes may hold at most a quarter of the shared gate's slots (no queue), so public lookups keep room.
  const ownGate = new BoundedGate(Math.max(1, Math.floor(limits.concurrency / 4)), 0, limits.queueWaitMs);
  const ownBreaker = { openUntil: 0, windowStart: 0, counted: new Set<string>() };
  let budget: LookupBudget | null = null;
  // Operations signals (owner health): the last budget seen (kept past its reset, unlike `budget`), whether each
  // breaker was last seen open (so open and close are each logged once per transition), and the quota alarm: null
  // while armed; once fired, the reset it waits for (null: none known, it re-arms when the budget recovers).
  let lastQuota: { budget: LookupBudget; observedAt: string } | null = null;
  const seenOpen = { breaker: false, own: false };
  let alarmFired: { resetAt: number | null } | null = null;
  // When the alarm last fired (warning and analytics event together), for limits.quotaAlarmMinGapMs.
  let lastAlarmAt: number | null = null;
  const quotaAlarm = deps.quotaAlarm ?? null;
  const closing = new AbortController();

  const prune = () => {
    try {
      store.prune(now().toISOString());
    } catch (err) {
      logger.warn({ event: 'lookup.prune_failed', err }, 'expired lookup rows could not be pruned');
    }
  };
  const pruneTimer = setInterval(prune, limits.pruneEveryMs);
  pruneTimer.unref?.();

  const served = (row: LookupSnapshotRow, stale: boolean): LookupOutcome => ({ kind: 'ok', payloadJson: row.payloadJson, etag: row.etag, stale });

  const iso = (ms: number) => new Date(ms).toISOString();

  /** Logs a breaker that closed since it was last seen open (noticed lazily: by the next request or status read). */
  function noticeClosed(t: number): void {
    if (seenOpen.breaker && breaker.openUntil <= t) {
      seenOpen.breaker = false;
      logger.info({ event: 'lookup.breaker_closed', provider: adapter.provider, closedAt: iso(breaker.openUntil) }, 'the lookup breaker closed; cold lookups run again');
    }
    if (seenOpen.own && ownBreaker.openUntil <= t) {
      seenOpen.own = false;
      logger.info({ event: 'lookup.own_breaker_closed', provider: adapter.provider, closedAt: iso(ownBreaker.openUntil) }, 'the own-token breaker closed; refreshes run again');
    }
  }

  const openBreaker = (ms: number, reason: BreakerReason) => {
    const t = now().getTime();
    noticeClosed(t);
    breaker.openUntil = Math.max(breaker.openUntil, t + ms);
    breaker.failures = 0;
    // One line per closed -> open transition; extending a breaker that is already open logs nothing.
    if (!seenOpen.breaker) {
      seenOpen.breaker = true;
      logger.warn({ event: 'lookup.breaker_open', provider: adapter.provider, reason, openUntil: iso(breaker.openUntil) }, 'the lookup breaker opened; cold lookups pause until it closes');
    }
  };

  const belowAlarm = (b: LookupBudget): boolean =>
    quotaAlarm !== null && b.limit > 0 && b.remaining < ('percent' in quotaAlarm ? (b.limit * quotaAlarm.percent) / 100 : quotaAlarm.remaining);

  /** A reset time the provider reported that was still ahead when `observedAt` was seen, else null (no usable reset). */
  const usableReset = (b: LookupBudget, observedAt: number): number | null => {
    const reset = b.resetAt === null ? Number.NaN : Date.parse(b.resetAt);
    return Number.isFinite(reset) && reset > observedAt ? reset : null;
  };

  /**
   * A budget the provider reported for a cold lookup. The alarm fires once when it is below the threshold, then stays
   * quiet until the reset it reported has passed (a late answer of the same window that reports more never re-arms
   * it), or, without a usable reset time, until a budget above the threshold is seen. Two alarms of this lane are at
   * least limits.quotaAlarmMinGapMs apart: a low budget seen sooner leaves the alarm armed, so the first one seen
   * after the gap fires.
   */
  function observeBudget(b: LookupBudget): void {
    const at = now();
    const t = at.getTime();
    budget = b;
    lastQuota = { budget: b, observedAt: at.toISOString() };
    if (quotaAlarm === null) return;
    const low = belowAlarm(b);
    if (alarmFired !== null && (alarmFired.resetAt !== null ? t >= alarmFired.resetAt : !low)) alarmFired = null;
    if (!low || alarmFired !== null) return;
    if (lastAlarmAt !== null && t - lastAlarmAt < limits.quotaAlarmMinGapMs) return;
    alarmFired = { resetAt: usableReset(b, t) };
    lastAlarmAt = t;
    logger.warn(
      { event: 'lookup.quota_low', provider: adapter.provider, remaining: b.remaining, limit: b.limit, resetAt: b.resetAt },
      adapter.tokenName === null ? 'the anonymous lookup quota is running low' : `the lookup quota of ${adapter.tokenName} is running low`,
    );
    try {
      deps.analytics?.forward({ name: 'provider_quota', provider: adapter.provider, remaining: b.remaining });
    } catch {
      // Best-effort: analytics never affects a lookup.
    }
  }

  /**
   * Whether the last budget seen is still below the alarm threshold at `t`: no longer once the reset it reported has
   * passed (the provider has refilled it since; it is only stale). Without a usable reset time it stays as observed.
   */
  const lowNow = (q: { budget: LookupBudget; observedAt: string }, t: number): boolean => {
    if (!belowAlarm(q.budget)) return false;
    const reset = usableReset(q.budget, Date.parse(q.observedAt));
    return reset === null || t < reset;
  };

  const breakerStatus = (openUntil: number, t: number): LookupBreakerStatus =>
    openUntil > t ? { state: 'open', openUntil: iso(openUntil) } : { state: 'closed', openUntil: null };

  /** The reason a cold lookup may not start now, or null. */
  function upstreamBlocked(at: Date): LookupOutcome | null {
    const t = at.getTime();
    noticeClosed(t);
    if (breaker.openUntil > t) return { kind: 'unavailable', retryAfterSeconds: Math.max(1, Math.ceil((breaker.openUntil - t) / 1000)) };
    if (budget !== null && budget.limit > 0 && budget.remaining < budget.limit * limits.budgetFloor) {
      const resetAt = budget.resetAt === null ? Number.NaN : Date.parse(budget.resetAt);
      if (Number.isFinite(resetAt) && resetAt > t) return { kind: 'unavailable', retryAfterSeconds: Math.ceil((resetAt - t) / 1000) };
      budget = null;
    }
    return null;
  }

  async function fetchOnce(login: string, year: number, at: Date): Promise<AdapterResult> {
    const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(limits.providerTimeoutMs)]);
    try {
      return await adapter.fetchPublic({ http: deps.http, token: deps.token, login, year, now: at, signal, isBlocked: (id) => store.isBlocked(KEY, id) });
    } catch {
      return { kind: 'unavailable' };
    }
  }

  /** The allow-listed view model of a provider answer, as stored and served. */
  function project(r: Extract<AdapterResult, { kind: 'ok' }>, at: Date): { payloadJson: string; etag: string; fetchedAt: string } {
    const fetchedAt = at.toISOString();
    const view = buildLookupViewModel({ ...r.source, fetchedAt });
    const payloadJson = JSON.stringify(view);
    const etag = lookupEtag(payloadJson);
    return { payloadJson, etag, fetchedAt };
  }

  function store200(login: string, year: number, at: Date, r: Extract<AdapterResult, { kind: 'ok' }>): ColdOutcome {
    const { payloadJson, etag, fetchedAt } = project(r, at);
    const current = year >= at.getUTCFullYear();
    const staleUntil = plus(at, current ? limits.currentStaleMs : limits.pastYearMs);
    // The login -> account mapping lives only as long as a current-year snapshot is fresh: a login can be renamed
    // or reused, and an expired mapping is re-resolved by a cold lookup instead of serving the old account's report
    // under the new holder's login.
    store.putLogin({ ...KEY, login, kind: 'user', externalId: r.externalId, resolvedAt: fetchedAt, expiresAt: plus(at, limits.currentFreshMs) });
    store.putSnapshot({
      ...KEY,
      externalId: r.externalId,
      year,
      scope: 'aggregate',
      login,
      schemaVersion: LOOKUP_VIEW_VERSION,
      payloadJson,
      etag,
      fetchedAt,
      freshUntil: plus(at, Math.min(current ? limits.currentFreshMs : limits.pastYearMs, r.partial ? limits.partialFreshMs : Number.POSITIVE_INFINITY)),
      staleUntil,
    });
    return { kind: 'ok', payloadJson, etag, stale: false };
  }

  /** One provider request for `login`/`year`, audited. Throws AuditUnavailableError when the audit row fails. */
  async function cold(login: string, year: number): Promise<ColdOutcome> {
    try {
      return await gate.run(async () => {
        const at = now();
        // A breaker opened while this lookup waited in the gate.
        const blocked = upstreamBlocked(at);
        if (blocked !== null) return blocked as ColdOutcome;
        // The instance's daily quota counts only a lookup that reaches the provider (not gate or breaker refusals).
        const global = store.hit('global', at.toISOString(), DAY);
        if (global.count > deps.dailyLimit) return { kind: 'unavailable', retryAfterSeconds: secondsUntil(at, global.resetAt, 3600) };
        const entry: AuditEntry = deps.audit.begin({ action: 'lookup.cold', target: { kind: 'lookup_subject' } });
        let r: AdapterResult;
        try {
          r = await fetchOnce(login, year, at);
          if ('budget' in r && r.budget !== null) observeBudget(r.budget);
          switch (r.kind) {
            case 'ok':
            case 'blocked': {
              breaker.failures = 0;
              if (r.kind === 'blocked' || store.isBlocked(KEY, r.externalId)) {
                // Only the login -> account mapping is kept (no report), so the next request answers not_found from
                // the cache like an unknown login, without another provider call.
                store.putLogin({ ...KEY, login, kind: 'user', externalId: r.externalId, resolvedAt: at.toISOString(), expiresAt: plus(at, limits.loginMs) });
                entry.finish('denied', { targetId: r.externalId });
                return NOT_FOUND as ColdOutcome;
              }
              const out = store200(login, year, at, r);
              entry.finish('ok', { targetId: r.externalId });
              return out;
            }
            case 'not_found':
              breaker.failures = 0;
              store.putLogin({ ...KEY, login, kind: 'unknown', externalId: null, resolvedAt: at.toISOString(), expiresAt: plus(at, limits.loginMs) });
              entry.finish('denied');
              return NOT_FOUND as ColdOutcome;
            case 'organization':
              breaker.failures = 0;
              store.putLogin({ ...KEY, login, kind: 'organization', externalId: null, resolvedAt: at.toISOString(), expiresAt: plus(at, limits.loginMs) });
              entry.finish('denied');
              return ORGANIZATION as ColdOutcome;
            case 'rate_limited':
              openBreaker(r.retryAfterSeconds * 1000, 'rate_limited');
              logger.warn(
                { event: 'lookup.upstream_rate_limited', provider: adapter.provider, retryAfterSeconds: r.retryAfterSeconds },
                adapter.tokenName === null ? 'the provider rate-limited anonymous lookups' : 'the provider rate-limited the lookup token',
              );
              entry.finish('error');
              return { kind: 'unavailable', retryAfterSeconds: r.retryAfterSeconds };
            case 'unauthorized':
              openBreaker(limits.unauthorizedOpenMs, 'unauthorized');
              if (r.reason === 'scoped') {
                logger.error(
                  { event: 'lookup.token_scoped', provider: adapter.provider },
                  `the lookup token has OAuth scopes, so its answers were discarded; ${adapter.tokenName ?? 'the lookup token'} must be a token without scopes`,
                );
              } else {
                logger.error({ event: 'lookup.token_refused', provider: adapter.provider }, `the provider refused the lookup token; check ${adapter.tokenName ?? 'the lookup token'}`);
              }
              entry.finish('error');
              return { kind: 'unavailable', retryAfterSeconds: Math.ceil(limits.unauthorizedOpenMs / 1000) };
            case 'unavailable':
              breaker.failures += 1;
              if (breaker.failures >= limits.breakerFailures) openBreaker(limits.breakerOpenMs, 'failures');
              entry.finish('error');
              return { kind: 'unavailable', retryAfterSeconds: 30 };
          }
        } catch (err) {
          entry.finish('error');
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof GateFullError) return { kind: 'unavailable', retryAfterSeconds: 5 };
      throw err;
    }
  }

  /** The provider requests of an own-token refresh, through `http`. */
  async function ownUpstream(req: OwnFetchRequest, at: Date, http: HttpClient): Promise<OwnFetchOutcome> {
    const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(limits.providerTimeoutMs)]);
    // The user's own sign-in token, with exactly OWN_TOKEN_SCOPES; the answer is projected exactly like a public
    // lookup, so nothing their token can see beyond the public profile reaches the report.
    // Bitbucket own-token reports name private repositories, which is safe only because own-token rows can never be
    // published (no public page, card or share serves them); the public profile projection does not apply to that lane.
    const fetchAs = (login: string) => adapter.fetchOwn({ http, token: req.token, login, year: req.year, now: at, signal });
    let r: AdapterResult;
    try {
      r = await fetchAs(req.login);
      // The stored login no longer names this account (renamed, or the old name now belongs to someone else): the
      // current login is resolved by the numeric account id, which never changes, and fetched once more.
      // An own-token-only lane (Bitbucket) reads the token's own account as the first request inside its request
      // ceiling, so there is no rename to resolve: another account is a mismatch, with no request beyond the ceiling.
      if (adapter.ownOnly !== true && (r.kind === 'not_found' || r.kind === 'organization' || r.kind === 'blocked' || (r.kind === 'ok' && r.externalId !== req.externalId))) {
        const byId = await adapter.fetchLoginById({ http, token: req.token, externalId: req.externalId, now: at, signal });
        switch (byId.kind) {
          case 'ok':
            if (byId.login === req.login) return { kind: 'mismatch' };
            r = await fetchAs(byId.login);
            break;
          case 'not_found':
            return { kind: 'mismatch' };
          case 'rate_limited':
            return { kind: 'rate_limited', retryAfterSeconds: byId.retryAfterSeconds };
          case 'unauthorized':
            return { kind: 'refused' };
          default:
            return { kind: 'unavailable' };
        }
      }
    } catch {
      return { kind: 'unavailable' };
    }
    switch (r.kind) {
      case 'ok':
        // Same account id as the claim, checked again after a rename lookup.
        if (r.externalId !== req.externalId) return { kind: 'mismatch' };
        return { kind: 'ok', login: r.login, ...project(r, at) };
      case 'not_found':
      case 'organization':
      case 'blocked':
        return { kind: 'mismatch' };
      case 'rate_limited':
        return { kind: 'rate_limited', retryAfterSeconds: r.retryAfterSeconds };
      case 'unauthorized':
        return { kind: 'refused' };
      default:
        return { kind: 'unavailable' };
    }
  }

  return {
    provider: adapter.provider,
    instance: adapter.instance,
    turnstileSiteKey: deps.turnstile?.siteKey ?? null,
    canonicalLogin: (raw) => adapter.canonicalLogin(raw),
    ...(adapter.canonicalExternalId !== undefined ? { canonicalExternalId: (raw: string) => adapter.canonicalExternalId!(raw) } : {}),
    years: () => ({ min: adapter.minYear, max: now().getUTCFullYear() }),

    async fetchOwn(req: OwnFetchRequest): Promise<OwnFetchOutcome> {
      const at = now();
      const key = `own:${req.externalId}`;
      const until = cooldown.get(key);
      if (until !== undefined && until > at.getTime()) return { kind: 'rate_limited', retryAfterSeconds: Math.ceil((until - at.getTime()) / 1000) };
      noticeClosed(at.getTime());
      if (ownBreaker.openUntil > at.getTime()) return { kind: 'unavailable' };
      cooldown.set(key, at.getTime() + limits.cooldownMs);
      // A provider failure is not necessarily the user's doing, so the full cooldown becomes a short backoff; it still
      // throttles a failure the user can provoke.
      const unavailable = (): OwnFetchOutcome => {
        cooldown.set(key, now().getTime() + Math.min(limits.cooldownMs, OWN_UNAVAILABLE_BACKOFF_MS));
        return { kind: 'unavailable' };
      };
      // Whether the provider itself failed (a 5xx or a network error, not our own timeout): only that is counted.
      let providerFailed = false;
      const http: HttpClient = {
        async send(r, signal, observer) {
          try {
            const res = await deps.http.send(r, signal, observer);
            if (res.status >= 500) providerFailed = true;
            return res;
          } catch (err) {
            if (!signal.aborted) providerFailed = true;
            throw err;
          }
        },
      };
      let out: OwnFetchOutcome;
      try {
        // The same bounded gate as cold lookups: own-token refreshes add no provider requests beyond its bound.
        out = await ownGate.run(() => gate.run(() => (ownBreaker.openUntil > now().getTime() ? Promise.resolve<OwnFetchOutcome>({ kind: 'unavailable' }) : ownUpstream(req, at, http))));
      } catch (err) {
        // A full gate is not the user's doing: no cooldown, a short wait (OWN_BUSY_RETRY_SECONDS) and a distinct answer.
        if (err instanceof GateFullError) {
          cooldown.delete(key);
          return { kind: 'busy', retryAfterSeconds: OWN_BUSY_RETRY_SECONDS };
        }
        throw err;
      }
      if (out.kind === 'unavailable') {
        const t = now().getTime();
        if (t - ownBreaker.windowStart >= limits.breakerOpenMs) {
          ownBreaker.windowStart = t;
          ownBreaker.counted.clear();
        }
        if (providerFailed) {
          ownBreaker.counted.add(req.externalId);
          if (ownBreaker.counted.size >= limits.breakerFailures) {
            noticeClosed(t);
            ownBreaker.openUntil = t + limits.breakerOpenMs;
            ownBreaker.counted.clear();
            if (!seenOpen.own) {
              seenOpen.own = true;
              logger.warn(
                { event: 'lookup.own_breaker_open', provider: adapter.provider, openUntil: iso(ownBreaker.openUntil) },
                'refreshes with own tokens keep failing; they pause for a minute',
              );
            }
          }
        }
        return unavailable();
      }
      if (out.kind === 'ok') ownBreaker.counted.clear();
      return out;
    },

    async lookup(req: LookupRequest): Promise<LookupOutcome> {
      const { login, year } = req;
      const at = now();
      const iso = at.toISOString();

      // Cache: a resolved login answers without the provider; a blocked account is not_found like an unknown one.
      let stale: LookupSnapshotRow | null = null;
      const resolved = store.getLogin(KEY, login, iso);
      if (resolved !== null) {
        if (resolved.kind === 'unknown') return NOT_FOUND;
        if (resolved.kind === 'organization') return ORGANIZATION;
        if (resolved.externalId !== null) {
          if (store.isBlocked(KEY, resolved.externalId)) return NOT_FOUND;
          const snap = store.getSnapshot(KEY, resolved.externalId, year, iso);
          if (snap !== null && snap.schemaVersion === LOOKUP_VIEW_VERSION) {
            if (snap.freshUntil > iso) return served(snap, false);
            stale = snap;
          }
        }
      }
      const orStale = (out: LookupOutcome): LookupOutcome => (stale !== null ? served(stale, true) : out);

      const clientKey = `client:${deps.clientHash(req.clientKey)}`;
      const overClientQuota = (): LookupOutcome => {
        // Counting one more hit past the limit changes nothing and yields the end of the window.
        const client = store.hit(clientKey, iso, DAY);
        return orStale({ kind: 'rate_limited', retryAfterSeconds: secondsUntil(at, client.resetAt, 3600) });
      };

      // Challenge (fail-closed): no plausible token, no cold lookup.
      if (deps.turnstile !== null) {
        if (!plausibleTurnstileToken(req.challenge)) return orStale({ kind: 'challenge_required' });
        if (store.peek(clientKey, iso) >= limits.perClientPerDay) return overClientQuota();
        const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(TURNSTILE_TIMEOUT_MS)]);
        const verdict = await deps.turnstile.verifier.verify(req.challenge, signal);
        if (verdict === 'invalid') return { kind: 'challenge_failed' };
        if (verdict === 'unavailable') {
          logger.warn({ event: 'lookup.challenge_unavailable' }, 'the challenge could not be verified; the lookup was refused');
          return orStale({ kind: 'unavailable', retryAfterSeconds: 10 });
        }
      }

      const flightKey = `${login}\u0000${year}`;
      const settle = (out: ColdOutcome): LookupOutcome => (out.kind === 'unavailable' ? orStale(out) : out);

      // Quota in the database per client address (keyed hash), per day; a request joining a lookup in flight counts too.
      const client = store.hit(clientKey, iso, DAY);
      if (client.count > limits.perClientPerDay) return orStale({ kind: 'rate_limited', retryAfterSeconds: secondsUntil(at, client.resetAt, 3600) });

      const inFlight = flights.get(flightKey);
      if (inFlight !== undefined) return settle(await inFlight);

      const last = cooldown.get(flightKey);
      if (last !== undefined && at.getTime() - last < limits.cooldownMs) {
        return orStale({ kind: 'rate_limited', retryAfterSeconds: Math.max(1, Math.ceil((last + limits.cooldownMs - at.getTime()) / 1000)) });
      }
      const blocked = upstreamBlocked(at);
      if (blocked !== null) return orStale(blocked);

      cooldown.set(flightKey, at.getTime());
      const flight = cold(login, year).finally(() => flights.delete(flightKey));
      flights.set(flightKey, flight);
      return settle(await flight);
    },

    status(): LookupLaneStatus {
      const t = now().getTime();
      noticeClosed(t);
      const q = lastQuota;
      return {
        provider: adapter.provider,
        instance: adapter.instance,
        quota: q === null ? null : { remaining: q.budget.remaining, limit: q.budget.limit, resetAt: q.budget.resetAt, observedAt: q.observedAt, low: lowNow(q, t) },
        breaker: breakerStatus(breaker.openUntil, t),
        ownBreaker: breakerStatus(ownBreaker.openUntil, t),
      };
    },

    close() {
      clearInterval(pruneTimer);
      closing.abort();
    },
  };
}
