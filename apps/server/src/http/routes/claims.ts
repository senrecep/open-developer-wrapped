// A public user's claimed lookup report (P2): claim, refresh with their own read-only token, publish/unpublish, and
// the self opt-out from the public lookup. No route takes an account, user or subject identifier: the subject is the
// session user's own sign-in `account` row of the lookup provider, read on the server, and every statement is keyed
// by the session's user id. The only path parameter is the report year. Bodies must be the empty JSON object.
import { randomBytes } from 'node:crypto';
import { type ClaimStore, type ClaimSubject, type DatabaseHandle, type LookupStore } from '@odw/db';
import { Hono, type Context } from 'hono';
import type { Cidr } from '../../client-ip.js';
import type { Logger } from '../../logger.js';
import type { LookupService } from '../../lookup/types.js';
import type { ApiEnv } from '../env.js';
import { rateLimited, type SlidingWindowLimiter } from '../public-rate-limit.js';
import { ReportJobs, type ReportJobOutcome } from '../report-jobs.js';
import { readBoundedJsonObject } from '../reauth.js';

/** Revalidated on every view, so an unpublished page is gone at once from any cache that honours HTTP. */
export const USER_PAGE_CACHE_CONTROL = 'public, no-cache';
const SLUG = /^[A-Za-z0-9_-]{22}$/;
const EMPTY_BODY_MAX_BYTES = 64;

export interface ClaimRouteDeps {
  handle: DatabaseHandle;
  claims: ClaimStore;
  lookupStore: LookupStore;
  /** The lookup lanes (one service per provider); a claim is served only by its own provider's lane. */
  lookups: readonly Lane[];
  /**
   * Own-token-only lanes (P4, ODW_BITBUCKET_LOOKUP=on): no lookup by username, so no claim from the cache, no
   * opt-out; the user's report of such a lane is generated in the background with their own token
   * (`POST /me/report/:year/generate`, then `GET /me/report-jobs/:jobId`). Empty or absent: neither route exists.
   */
  ownLookups?: readonly Lane[];
  /** Job store of the own-lane generation (tests); a new one by default. */
  jobs?: ReportJobs;
  /** The session user's own sealed sign-in access token for `providerId`, opened server-side; null when none. */
  readOwnToken: ReadOwnToken | undefined;
  logger: Logger;
  now: () => Date;
}

/**
 * What an own-token read gives: a token, or null when there is none (a plain reader), or the outcome of a read that
 * refreshes an expiring token first (connections/login-tokens.ts `createLoginTokenSource`).
 */
export type OwnToken = string | null | { kind: 'ok'; token: string } | { kind: 'sign_in_again' } | { kind: 'unavailable' };
export type ReadOwnToken = (userId: string, providerId: string) => OwnToken | Promise<OwnToken>;

/** The token of an own-token read, or the error answer when there is none. */
async function ownToken(read: ReadOwnToken | undefined, userId: string, providerId: string): Promise<{ token: string } | { error: 'sign_in_again' | 'unavailable' }> {
  const got = read === undefined ? null : await read(userId, providerId);
  if (typeof got === 'string') return { token: got };
  if (got === null || got.kind === 'sign_in_again') return { error: 'sign_in_again' };
  if (got.kind === 'unavailable') return { error: 'unavailable' };
  return { token: got.token };
}

type Lane = Pick<LookupService, 'provider' | 'instance' | 'years' | 'fetchOwn' | 'canonicalExternalId'>;
type LaneKey = Pick<LookupService, 'provider' | 'instance' | 'canonicalExternalId'>;

/** The lookup subject that is `userId`'s own sign-in account of `lane`'s provider, or null (not linked). */
export function laneSubject(handle: DatabaseHandle, lane: LaneKey, userId: string): ClaimSubject | null {
  const row = handle.sqlite.prepare('SELECT account_id AS accountId FROM account WHERE user_id = ? AND provider_id = ?').get(userId, lane.provider) as
    | { accountId: string }
    | undefined;
  // Lookup subjects are keyed by the provider's numeric account id, which is what the sign-in stores (Bitbucket: its
  // account UUID, in the one canonical form the sign-in stores). The subject is always (provider, instance, id): the
  // same id at another provider is another account.
  if (row === undefined) return null;
  const canonical = lane.canonicalExternalId;
  if (canonical !== undefined ? canonical(row.accountId) !== row.accountId : !/^\d{1,20}$/.test(row.accountId)) return null;
  return { provider: lane.provider, instance: lane.instance, externalId: row.accountId };
}

/** `userId`'s own lookup subjects, one per lane with a linked sign-in account, in lane order. */
export function ownSubjects(handle: DatabaseHandle, lanes: readonly LaneKey[], userId: string): ClaimSubject[] {
  const out: ClaimSubject[] = [];
  for (const lane of lanes) {
    const s = laneSubject(handle, lane, userId);
    if (s !== null) out.push(s);
  }
  return out;
}

/** `userId`'s first own lookup subject (in lane order), or null (no linked sign-in account of any lane). */
export function ownSubject(handle: DatabaseHandle, lanes: readonly LaneKey[], userId: string): ClaimSubject | null {
  return ownSubjects(handle, lanes, userId)[0] ?? null;
}

const sameSubject = (a: ClaimSubject, b: ClaimSubject) => a.provider === b.provider && a.instance === b.instance && a.externalId === b.externalId;

async function emptyBody(c: Context<ApiEnv>): Promise<boolean> {
  const read = await readBoundedJsonObject(c, EMPTY_BODY_MAX_BYTES);
  return 'value' in read && Object.keys(read.value).length === 0;
}

function parseYear(raw: string | undefined, years: { min: number; max: number }): number | null {
  if (raw === undefined || !/^\d{4}$/.test(raw)) return null;
  const y = Number(raw);
  return y >= years.min && y <= years.max ? y : null;
}

/** The view of one claimed report for its owner: the stored view model plus where it came from and its page. */
function reportView(r: { year: number; source: string; fetchedAt: string; slug: string | null; publishedAt: string | null }) {
  return { year: r.year, source: r.source, fetchedAt: r.fetchedAt, publication: r.slug === null ? null : { slug: r.slug, path: `/u/${r.slug}`, publishedAt: r.publishedAt } };
}

/** Signed-in routes under `/me` (mounted behind the signed-in guard). */
export function claimRoutes(deps: ClaimRouteDeps): Hono<ApiEnv> {
  const { handle, claims, lookups, logger } = deps;
  const ownLookups = deps.ownLookups ?? [];
  const allLanes = [...lookups, ...ownLookups];
  const r = new Hono<ApiEnv>();
  const userId = (c: Context<ApiEnv>) => c.get('session').user.id;
  const badBody = (c: Context<ApiEnv>) => c.json({ error: 'invalid_body' }, 400);
  const laneOf = (s: { provider: string; instance: string }) => lookups.find((l) => l.provider === s.provider && l.instance === s.instance);
  const anyLaneOf = (s: { provider: string; instance: string }) => allLanes.find((l) => l.provider === s.provider && l.instance === s.instance);
  /** The lane of the user's claim, else of their first own subject, else the default lane (for the year range). */
  const laneFor = (id: string): Lane => {
    const claim = claims.get(id);
    const subject = ownSubject(handle, allLanes, id);
    return (claim !== null ? anyLaneOf(claim) : undefined) ?? (subject !== null ? anyLaneOf(subject) : undefined) ?? lookups[0]!;
  };
  /** The user's own subject of an own-token-only lane, with that lane, or null. */
  const ownLaneSubject = (id: string): { lane: Lane; subject: ClaimSubject } | null => {
    for (const lane of ownLookups) {
      const subject = laneSubject(handle, lane, id);
      if (subject !== null) return { lane, subject };
    }
    return null;
  };

  /**
   * True while `subject` is under a block the user cannot lift (an operator takedown or a subject request): nothing is
   * fetched for it and its pages stay down. The one check of refresh, generate and unblock; it reads the subject, so it
   * also holds for a generation that runs before any claim exists.
   */
  const operatorBlocked = (subject: ClaimSubject): boolean => claims.blockState(subject) === 'other';
  /**
   * The opt-out state over every own subject: `other` when any is under a block the user cannot lift (unblocking then
   * refuses), else `self` when any is self-blocked, else null.
   */
  const blockStateOf = (subjects: readonly ClaimSubject[]): 'self' | 'other' | null => {
    const states = subjects.map((s) => claims.blockState(s));
    return states.includes('other') ? 'other' : states.includes('self') ? 'self' : null;
  };

  r.get('/me/claim', (c) => {
    const id = userId(c);
    const subjects = ownSubjects(handle, lookups, id);
    const claim = claims.get(id);
    return c.json({
      linked: subjects.length > 0,
      claim: claim === null ? null : { login: claim.login, createdAt: claim.createdAt },
      // With an own-token-only lane on, each row says whether it is that lane's (generated again) or refreshed.
      reports:
        claim === null
          ? []
          : claims.reports(id).map((r) => ({ ...reportView(r), ...(ownLookups.length > 0 ? { generate: ownLookups.some((l) => l.provider === claim.provider && l.instance === claim.instance) } : {}) })),
      lookupBlock: subjects.length === 0 ? null : blockStateOf(subjects),
      years: laneFor(id).years(),
      // Only with an own-token-only lane on, so the answer is unchanged without it.
      ...(ownLookups.length > 0 ? { ownLane: ownLaneSubject(id) === null ? null : { generate: true } } : {}),
    });
  });

  r.get('/me/report/:year', (c) => {
    const year = parseYear(c.req.param('year'), laneFor(userId(c)).years());
    const report = year === null ? null : claims.report(userId(c), year);
    if (report === null) return c.json({ error: 'not_found' }, 404);
    return c.json({ ...reportView(report), report: JSON.parse(report.payloadJson) as unknown });
  });

  r.post('/me/claim', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const id = userId(c);
    const subjects = ownSubjects(handle, lookups, id);
    if (subjects.length === 0) return c.json({ error: 'no_linked_account' }, 409);
    // Each own subject in lane order: the first that has a report (or is taken) decides. A subject other than the
    // user's existing claim (`other_subject`) passes to the next, so re-claiming a later lane's subject works. Only
    // the user's own (provider, instance, id) subjects are tried; the same number at another provider never is.
    const at = deps.now().toISOString();
    let out = claims.claim(id, subjects[0]!, at);
    for (const subject of subjects.slice(1)) {
      if (out.kind !== 'no_report' && out.kind !== 'other_subject') break;
      out = claims.claim(id, subject, at);
    }
    switch (out.kind) {
      case 'claimed':
        logger.info({ event: 'lookup.claimed', copied: out.copied }, 'lookup report claimed');
        return c.json({ claimed: true, copied: out.copied });
      case 'no_report':
        return c.json({ error: 'no_report' }, 404);
      case 'taken':
      case 'other_subject':
        return c.json({ error: 'claim_conflict' }, 409);
    }
  });

  r.post('/me/unclaim', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    return c.json({ unclaimed: claims.unclaim(userId(c)) });
  });

  r.post('/me/report/:year/refresh', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const id = userId(c);
    const year = parseYear(c.req.param('year'), laneFor(id).years());
    if (year === null) return c.json({ error: 'not_found' }, 404);
    const claim = claims.get(id);
    // The claim's own provider lane (a lane turned off serves no refresh), and the user's sign-in account of that
    // provider: the claim must still be exactly that subject (provider, instance and id), never just the same number.
    const lane = claim === null ? undefined : laneOf(claim);
    const subject = lane === undefined ? null : laneSubject(handle, lane, id);
    if (claim === null || lane === undefined || subject === null || !sameSubject(claim, subject)) return c.json({ error: 'not_claimed' }, 404);
    // An operator or subject-request block takes the account's pages down; nothing new is fetched for it either.
    if (operatorBlocked(subject)) return c.json({ error: 'operator_block' }, 403);
    const own = await ownToken(deps.readOwnToken, id, lane.provider);
    if ('error' in own) return own.error === 'unavailable' ? c.json({ error: 'unavailable' }, 503) : c.json({ error: 'sign_in_again' }, 409);
    const out = await lane.fetchOwn({ token: own.token, login: claim.login, year, externalId: claim.externalId });
    switch (out.kind) {
      case 'ok': {
        const now = deps.now().toISOString();
        claims.putOwnReport(id, { year, login: out.login, payloadJson: out.payloadJson, etag: out.etag, fetchedAt: out.fetchedAt }, now);
        const stored = claims.report(id, year)!;
        return c.json({ ...reportView(stored), report: JSON.parse(stored.payloadJson) as unknown });
      }
      case 'mismatch':
        return c.json({ error: 'account_changed' }, 409);
      case 'rate_limited':
        c.header('Retry-After', String(out.retryAfterSeconds));
        return c.json({ error: 'rate_limited', retryAfterSeconds: out.retryAfterSeconds }, 429);
      case 'refused':
        return c.json({ error: 'sign_in_again' }, 409);
      case 'busy':
        c.header('Retry-After', String(out.retryAfterSeconds));
        return c.json({ error: 'busy', retryAfterSeconds: out.retryAfterSeconds }, 503);
      case 'unavailable':
        return c.json({ error: 'unavailable' }, 503);
    }
  });

  if (ownLookups.length > 0) {
    const jobs = deps.jobs ?? new ReportJobs({ onError: (err) => logger.error({ event: 'lookup.own_job_failed', errName: err instanceof Error ? err.name : 'non-error', errMessage: err instanceof Error ? err.message : String(err) }, 'an own-token report job failed') });

    r.post('/me/report/:year/generate', async (c) => {
      if (!(await emptyBody(c))) return badBody(c);
      const id = userId(c);
      const own = ownLaneSubject(id);
      if (own === null) return c.json({ error: 'not_claimed' }, 404);
      const { lane, subject } = own;
      const year = parseYear(c.req.param('year'), lane.years());
      if (year === null) return c.json({ error: 'not_found' }, 404);
      const claim = claims.get(id);
      if (claim !== null && !sameSubject(claim, subject)) return c.json({ error: 'claim_conflict' }, 409);
      // An operator or subject-request block of the account: nothing is fetched for it.
      if (operatorBlocked(subject)) return c.json({ error: 'operator_block' }, 403);
      // An expiring token is refreshed here, before the job starts, so a refused grant still answers 409 at once.
      const read = await ownToken(deps.readOwnToken, id, lane.provider);
      if ('error' in read) return read.error === 'unavailable' ? c.json({ error: 'unavailable' }, 503) : c.json({ error: 'sign_in_again' }, 409);
      const token = read.token;
      const subjectKey = `${subject.provider}\u0000${subject.instance}\u0000${subject.externalId}`;
      const login = claim?.login ?? '';
      const started = jobs.start(id, subjectKey, year, async (): Promise<ReportJobOutcome> => {
        const out = await lane.fetchOwn({ token, login, year, externalId: subject.externalId });
        switch (out.kind) {
          case 'ok': {
            // Checked again in the storing transaction: an unclaim, an operator block or a self-delete during the read wins.
            const row = { year, login: out.login, payloadJson: out.payloadJson, etag: out.etag, fetchedAt: out.fetchedAt };
            const stored = claims.putOwnLaneReport(id, subject, row, deps.now().toISOString(), claim !== null);
            switch (stored) {
              case 'stored':
                return { kind: 'done' };
              case 'subject_blocked':
                return { kind: 'failed', error: 'operator_block' };
              case 'unclaimed':
                return { kind: 'failed', error: 'unclaimed' };
              case 'unlinked':
                return { kind: 'failed', error: 'sign_in_again' };
              case 'taken':
              case 'other_subject':
                return { kind: 'failed', error: 'claim_conflict' };
            }
          }
          case 'mismatch':
            return { kind: 'failed', error: 'account_changed' };
          case 'rate_limited':
            return { kind: 'failed', error: 'rate_limited', retryAfterSeconds: out.retryAfterSeconds };
          case 'refused':
            return { kind: 'failed', error: 'sign_in_again' };
          case 'busy':
            return { kind: 'failed', error: 'busy', retryAfterSeconds: out.retryAfterSeconds };
          case 'unavailable':
            return { kind: 'failed', error: 'unavailable' };
        }
      });
      switch (started.kind) {
        case 'started':
        case 'joined':
          return c.json({ jobId: started.jobId }, 202);
        case 'busy':
          // Another year or account of this user is being generated: one at a time per user.
          c.header('Retry-After', '5');
          return c.json({ error: 'rate_limited', retryAfterSeconds: 5 }, 429);
        case 'full':
          c.header('Retry-After', '5');
          return c.json({ error: 'unavailable' }, 503);
      }
    });

    r.get('/me/report-jobs/:jobId', (c) => {
      const id = userId(c);
      const job = jobs.get(c.req.param('jobId'), id);
      // Another user's job, an expired one and an unknown id: the same 404.
      if (job === null) return c.json({ error: 'not_found' }, 404);
      if (job.status !== 'done') return c.json(job);
      const stored = claims.report(id, job.year);
      if (stored === null) return c.json({ error: 'not_found' }, 404);
      return c.json({ status: 'done', ...reportView(stored), report: JSON.parse(stored.payloadJson) as unknown });
    });
  }

  r.post('/me/report/:year/publish', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const year = parseYear(c.req.param('year'), laneFor(userId(c)).years());
    const out = year === null ? 'not_found' : claims.publish(userId(c), year, randomBytes(16).toString('base64url'), deps.now().toISOString());
    if (out === 'not_found') return c.json({ error: 'not_found' }, 404);
    // A copy fetched with the user's own token is never published (claims.ts `publish`).
    if (out === 'own_token') return c.json({ error: 'own_token_report' }, 409);
    if (out === 'subject_blocked') return c.json({ error: 'operator_block' }, 403);
    return c.json({ slug: out.slug, path: `/u/${out.slug}` });
  });

  r.post('/me/report/:year/unpublish', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const year = parseYear(c.req.param('year'), laneFor(userId(c)).years());
    if (year === null || claims.report(userId(c), year) === null) return c.json({ error: 'not_found' }, 404);
    return c.json({ unpublished: claims.unpublish(userId(c), year, deps.now().toISOString()) });
  });

  r.post('/me/lookup-block', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const subjects = ownSubjects(handle, lookups, userId(c));
    if (subjects.length === 0) return c.json({ error: 'no_linked_account' }, 409);
    // Same effect as an operator block (cached public data deleted, same answer as an unknown login), but liftable by
    // the account holder. Every own subject (each lane) opts out together. An existing block of another reason is kept.
    const at = deps.now().toISOString();
    for (const subject of subjects) deps.lookupStore.block(subject, subject.externalId, 'self', at);
    return c.json({ lookupBlock: blockStateOf(subjects) });
  });

  r.post('/me/lookup-unblock', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const subjects = ownSubjects(handle, lookups, userId(c));
    if (subjects.length === 0) return c.json({ error: 'no_linked_account' }, 409);
    // An operator block of any own subject is not the user's to lift: nothing is lifted then.
    if (subjects.some(operatorBlocked)) return c.json({ error: 'operator_block' }, 403);
    for (const subject of subjects) claims.selfUnblock(subject);
    return c.json({ lookupBlock: null });
  });

  return r;
}

/**
 * Text-only link-preview meta of a published claimed report: allow-listed fields of the stored view model (login,
 * year, the provider's public contribution total) and fixed templates. No image: a claimed report has no share card.
 */
export function userPageMeta(payloadJson: string): { title: string; description: string } {
  let vm: unknown;
  try {
    vm = JSON.parse(payloadJson);
  } catch {
    vm = null;
  }
  const v = vm as { account?: { login?: unknown }; year?: unknown; providerName?: unknown; period?: { complete?: unknown }; contributions?: { total?: unknown; label?: unknown } } | null;
  const login = v?.account?.login;
  const year = v?.year;
  const total = v?.contributions?.total;
  const label = v?.contributions?.label;
  const provider = v?.providerName;
  if (typeof login !== 'string' || typeof year !== 'number' || typeof provider !== 'string') {
    return { title: 'Published report · Open Developer Wrapped', description: 'A fast report from public totals, published from Open Developer Wrapped.' };
  }
  const title = `${login} · ${year} · Open Developer Wrapped`;
  const soFar = v?.period?.complete === false ? ' so far' : '';
  // An event-feed report (gitlab.com): its count is approximate, a cut-short read is a lower bound, and a year past
  // the provider's event retention is "no data", never zero.
  const basis = (vm as { basis?: { kind?: unknown; noData?: unknown; partial?: unknown; retentionLabel?: unknown } } | null)?.basis;
  if (basis !== undefined) {
    const retention = typeof basis.retentionLabel === 'string' ? basis.retentionLabel : 'event retention';
    if (basis.kind !== 'events' || basis.noData !== false) {
      return { title, description: `No data for ${year} (${retention}). Published from Open Developer Wrapped.` };
    }
    const description =
      typeof total === 'number' && Number.isInteger(total)
        ? `${basis.partial === false ? 'About' : 'At least'} ${total.toLocaleString('en-US')} public ${provider} ${total === 1 ? 'event' : 'events'} in ${year}${soFar} (approximate), from what ${provider} shows publicly. Published from Open Developer Wrapped.`
        : `A fast report of ${year} from the public ${provider} events (approximate). Published from Open Developer Wrapped.`;
    return { title, description };
  }
  const description =
    typeof total === 'number' && Number.isInteger(total) && typeof label === 'string'
      ? `${total.toLocaleString('en-US')} ${label} in ${year}${soFar}, from what ${provider} shows publicly. Published from Open Developer Wrapped.`
      : `A fast report of ${year} from what ${provider} shows publicly. Published from Open Developer Wrapped.`;
  return { title, description };
}

/** `GET /api/u/:slug`: a published claimed report, the stored allow-listed view model only; one 404 for the rest. */
export function userPageRoutes(deps: { claims: ClaimStore; limiter: SlidingWindowLimiter; trustedProxies: readonly Cidr[] }): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  r.get('/:slug', (c) => {
    const limited = rateLimited(c, deps.limiter, deps.trustedProxies);
    if (limited !== undefined) return limited;
    const slug = c.req.param('slug');
    const pub = SLUG.test(slug) ? deps.claims.published(slug) : null;
    if (pub === null) return c.json({ error: 'not_found' }, 404);
    c.set('cacheControl', USER_PAGE_CACHE_CONTROL);
    c.header('ETag', pub.etag);
    c.header('X-Robots-Tag', 'noindex');
    if (c.req.header('if-none-match') === pub.etag) return c.body(null, 304);
    return c.body(pub.payloadJson, 200, { 'Content-Type': 'application/json; charset=utf-8' });
  });
  r.all('*', (c) => c.json({ error: 'not_found' }, 404));
  return r;
}
