// Public lookup fast lane for gitlab.com (P3, ODW_GITLAB_LOOKUP): a bounded, read-only count of one user's public
// contribution events for one year. GitLab has no contribution-calendar API, so the figures are counted here from the
// user's event feed (`GET /users/:id/events`) and are approximate: a bulk push carries no commit count, and events
// older than GitLab's retention (about three years) are gone. Cold lookups send no token at all, so GitLab answers as
// to an anonymous visitor (public events only). A user's own sign-in token (read_user openid profile) is used only to
// refresh their own claimed report; it is sent only in the Authorization header and never appears in a result.
import type { HttpClient, HttpResponse } from '@odw/provider-sdk';
import { z } from 'zod';
import { API_VERSION, CLOUD_BASE_URL, PROVIDER_ID } from './manifest.js';

/** Provider id and API instance the lookup reads (gitlab.com only). */
export const LOOKUP_PROVIDER = { provider: PROVIDER_ID, instance: CLOUD_BASE_URL } as const;

/** Why a year (or the start of one) has no data. */
export const RETENTION_LABEL = 'GitLab event retention';

/** Texts the lookup page shows for this provider. Every count is labelled approximate. */
export const LOOKUP_LABELS = {
  providerName: 'GitLab',
  calendarLabel: 'Public events',
  calendarCaveat:
    'Counted from GitLab’s public event feed (pushes, merge requests, issues, comments and more), not commits; approximate. GitLab keeps events for about three years.',
  retentionLabel: RETENTION_LABEL,
  countLabels: {
    commits: ['pushed commit', 'pushed commits'],
    pullRequests: ['merge request opened', 'merge requests opened'],
    reviews: ['approval', 'approvals'],
    issues: ['issue opened', 'issues opened'],
  },
} as const;

/** The scopes a user's own sign-in token may carry when it refreshes their claimed report (P3); never read_api/api. */
export const OWN_TOKEN_SCOPES: readonly string[] = ['read_user', 'openid', 'profile'];

/** First year offered; years older than {@link EVENT_RETENTION_YEARS} answer "no data", never zero. */
export const LOOKUP_MIN_YEAR = 2012;
/** GitLab removes user activity events older than three years. */
export const EVENT_RETENTION_YEARS = 3;
/** Events per page (GitLab's maximum). */
export const EVENTS_PER_PAGE = 100;
/**
 * Default bounds of one fetch: event pages, and wall time from the first request (the own-token scope check and the
 * account lookup included, each request bounded by what is left of it). A read of events stopped by either is
 * labelled `partial`; a fetch whose time runs out before any event page is read is `unavailable`.
 */
export const LOOKUP_MAX_PAGES = 20;
export const LOOKUP_TIME_BUDGET_MS = 12_000;

/**
 * Usernames: letters, digits, `_`, `.` and `-`, starting with a letter, digit or `_`, not ending with `.`, `-`, `.git`
 * or `.atom`; at most 39 characters here (the lookup's stored login limit; longer GitLab usernames are refused).
 * Matched case-insensitively (GitLab's username lookup is); {@link canonicalLogin} lower-cases.
 */
const LOGIN_PATTERN = /^[a-z0-9_](?:[a-z0-9_.-]{0,37}[a-z0-9_])?$/i;

/** The canonical (lower-cased) login, or null when `raw` is not a valid login. Validate before any other use. */
export function canonicalLogin(raw: string): string | null {
  if (!LOGIN_PATTERN.test(raw) || /\.\.|\.(git|atom)$/i.test(raw)) return null;
  return raw.toLowerCase();
}

/** Public profile page of a validated login. */
export function publicProfileUrl(login: string): string {
  const canonical = canonicalLogin(login);
  if (canonical === null) throw new TypeError('invalid login');
  return `${CLOUD_BASE_URL}/${canonical}`;
}

export interface LookupBudget {
  limit: number;
  remaining: number;
  /** InstantUtc */
  resetAt: string | null;
}

/** What a report counted from events is based on (the view model's `basis`, without the labels). */
export interface EventsCoverage {
  /** First day still kept by GitLab, when the year starts before it (the range then starts there). */
  coverageStart: string | null;
  /** The whole year is older than the retention: nothing is fetched and nothing is shown as zero. */
  noData: boolean;
  /** The feed was cut short by the page or time budget (figures are lower bounds). */
  partial: boolean;
}

export interface PublicEventsAggregate {
  year: number;
  /** Inclusive start and exclusive end of the range counted (ISO instants). */
  from: string;
  to: string;
  /** Public events per UTC day of the range (days without events are left out). */
  calendar: Array<{ date: string; count: number }>;
  totals: { events: number; commits: number; pullRequests: number; reviews: number; issues: number; projectsWithPushes: number };
  coverage: EventsCoverage;
}

export type PublicEventsResult =
  | { kind: 'ok'; externalId: string; login: string; aggregate: PublicEventsAggregate; budget: LookupBudget | null }
  /** The account exists but is blocked from the lookup (the caller's `isBlocked`): its events were not read. */
  | { kind: 'blocked'; externalId: string; login: string; budget: LookupBudget | null }
  | { kind: 'not_found'; budget: LookupBudget | null }
  /** 429; `retryAfterSeconds` from Retry-After, else RateLimit-Reset, else 60 (1..3600). Nothing partial is kept. */
  | { kind: 'rate_limited'; retryAfterSeconds: number; budget: LookupBudget | null }
  /** A token was sent and refused (401), or it carries a scope beyond `allowedScopes` (`scoped`, its answer unread). */
  | { kind: 'unauthorized'; reason: 'refused' | 'scoped' }
  /** Network error, 5xx, an unexpected status or a response that does not parse. */
  | { kind: 'unavailable' };

export interface PublicEventsRequest {
  http: HttpClient;
  /**
   * Null for a public lookup (no Authorization header: GitLab answers as to an anonymous visitor). A user's own
   * sign-in token only together with `allowedScopes`: its scopes are read first and any other scope refuses it.
   */
  token: string | null;
  allowedScopes?: readonly string[];
  /** Canonical login (see {@link canonicalLogin}). */
  login: string;
  year: number;
  /** Current instant; the range of the current year ends here, and the retention is counted back from it. */
  now: Date;
  signal: AbortSignal;
  /** Checked after the account is resolved and before any event is read. */
  isBlocked?: (externalId: string) => boolean;
  /** Bounds (defaults {@link LOOKUP_MAX_PAGES}, {@link LOOKUP_TIME_BUDGET_MS}); `clock` measures the time budget. */
  maxPages?: number;
  timeBudgetMs?: number;
  clock?: () => number;
}

const API = `/api/${API_VERSION}`;
const DAY_MS = 86_400_000;
const numeric = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const UserRow = z.object({ id: numeric, username: z.string().min(1).max(255), state: z.string().optional() });
const Users = z.array(UserRow).max(100);
const Event = z.object({
  created_at: z.string(),
  action_name: z.string().max(100).nullable().optional(),
  target_type: z.string().max(100).nullable().optional(),
  project_id: z.number().int().nullable().optional(),
  push_data: z.object({ commit_count: z.number().int().nonnegative().nullable().optional() }).nullable().optional(),
});
const Events = z.array(Event).max(EVENTS_PER_PAGE);
const TokenInfo = z.object({ scope: z.union([z.array(z.string()), z.string()]).optional(), scopes: z.union([z.array(z.string()), z.string()]).optional() });

function header(res: HttpResponse, name: string): number | undefined {
  const raw = res.headers[name];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

/** Wait before the next request after a 429: Retry-After (seconds), else RateLimit-Reset (epoch seconds), else 60. */
export function retryAfterSeconds(res: HttpResponse, now: Date): number {
  const after = header(res, 'retry-after');
  if (after !== undefined) return Math.max(1, Math.min(after, 3600));
  const reset = header(res, 'ratelimit-reset');
  if (reset !== undefined) return Math.max(1, Math.min(Math.ceil(reset - now.getTime() / 1000), 3600));
  return 60;
}

function headerBudget(res: HttpResponse): LookupBudget | null {
  const limit = header(res, 'ratelimit-limit');
  const remaining = header(res, 'ratelimit-remaining');
  if (limit === undefined || remaining === undefined) return null;
  const reset = header(res, 'ratelimit-reset');
  return { limit, remaining, resetAt: reset === undefined ? null : new Date(reset * 1000).toISOString() };
}

const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * The range counted for `year`: the calendar year in UTC, ending at `now` for the current year, and starting no
 * earlier than the day after `now` minus {@link EVENT_RETENTION_YEARS} (that day may already be partly pruned).
 */
export function lookupRange(year: number, now: Date): { from: string; to: string; coverageStart: string | null; noData: boolean } {
  const start = Date.UTC(year, 0, 1);
  const end = Date.UTC(year + 1, 0, 1);
  const to = Math.min(now.getTime(), end);
  const kept = Date.UTC(now.getUTCFullYear() - EVENT_RETENTION_YEARS, now.getUTCMonth(), now.getUTCDate()) + DAY_MS;
  if (end <= kept) return { from: new Date(start).toISOString(), to: new Date(to).toISOString(), coverageStart: null, noData: true };
  const from = Math.max(start, kept);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), coverageStart: from > start ? isoDay(from) : null, noData: false };
}

function authHeaders(token: string | null): Record<string, string> {
  // The token goes only in this header, never in a query string.
  return token === null ? { accept: 'application/json' } : { accept: 'application/json', authorization: `Bearer ${token}` };
}

type Sent = { res: HttpResponse } | { failed: true };

async function get(req: PublicEventsRequest, url: URL, signal: AbortSignal): Promise<Sent> {
  try {
    return { res: await req.http.send({ method: 'GET', url, headers: authHeaders(req.token) }, signal) };
  } catch (err) {
    if (req.signal.aborted) throw err;
    return { failed: true };
  }
}

/** The scopes GitLab reports for an OAuth token (`GET /oauth/token/info`), or a result kind when it cannot. */
async function tokenScopes(
  req: PublicEventsRequest,
  signal: AbortSignal,
): Promise<string[] | Extract<PublicEventsResult, { kind: 'unauthorized' | 'rate_limited' | 'unavailable' }>> {
  const sent = await get(req, new URL('/oauth/token/info', CLOUD_BASE_URL), signal);
  if ('failed' in sent) return { kind: 'unavailable' };
  const res = sent.res;
  if (res.status === 401) return { kind: 'unauthorized', reason: 'refused' };
  if (res.status === 429) return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now), budget: headerBudget(res) };
  if (res.status !== 200) return { kind: 'unavailable' };
  try {
    const info = TokenInfo.parse(JSON.parse(res.bodyText));
    const raw = info.scope ?? info.scopes;
    if (raw === undefined) return { kind: 'unavailable' };
    return (Array.isArray(raw) ? raw : raw.split(/\s+/)).map((s) => s.trim()).filter((s) => s !== '');
  } catch {
    return { kind: 'unavailable' };
  }
}

/**
 * The next page number of an events answer: `x-next-page`, else the `page` of a same-path Link rel="next". Null: the
 * feed ends here (an empty `x-next-page`, or neither header names a next page). `malformed`: a next page is named but
 * cannot be read (not a page number, or a link elsewhere), so the feed is cut short, not complete.
 */
function nextPage(res: HttpResponse, pageUrl: URL): number | null | 'malformed' {
  const raw = res.headers['x-next-page'];
  if (raw !== undefined) {
    const v = raw.trim();
    if (v === '') return null;
    return /^\d{1,6}$/.test(v) ? Number(v) : 'malformed';
  }
  const link = res.headers['link'];
  if (link === undefined) return null;
  for (const part of link.split(',')) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="?next"?\s*$/i.exec(part);
    if (m === null) continue;
    let u: URL;
    try {
      u = new URL(m[1] as string);
    } catch {
      return 'malformed';
    }
    // The link is never followed as given: only its page number is taken, and only from our own endpoint.
    if (u.origin !== pageUrl.origin || u.pathname !== pageUrl.pathname) return 'malformed';
    const page = u.searchParams.get('page');
    return page !== null && /^\d{1,6}$/.test(page) ? Number(page) : 'malformed';
  }
  return null;
}

/**
 * Counts the public events of `login` for `year`: resolves the account (`GET /users?username=`), checks `isBlocked`,
 * then reads `GET /users/:id/events` page by page (oldest first) within the page and time budget. An empty page does
 * not end the feed: only a missing next page does. Never throws for provider or network failures; throws only when
 * `signal` aborts or the arguments are invalid.
 */
export async function fetchPublicEvents(req: PublicEventsRequest): Promise<PublicEventsResult> {
  const login = canonicalLogin(req.login);
  if (login === null || login !== req.login) throw new TypeError('login must be canonical');
  if (!Number.isInteger(req.year) || req.year < LOOKUP_MIN_YEAR || req.year > req.now.getUTCFullYear()) throw new RangeError('year out of range');
  if (req.token !== null && req.allowedScopes === undefined) throw new TypeError('a token needs allowedScopes');
  const clock = req.clock ?? Date.now;
  const started = clock();
  const maxPages = req.maxPages ?? LOOKUP_MAX_PAGES;
  const timeBudgetMs = req.timeBudgetMs ?? LOOKUP_TIME_BUDGET_MS;
  const spent = () => clock() - started >= timeBudgetMs;
  // Every request is bounded by what is left of the time budget, so a stalled answer ends the fetch at the budget,
  // not at the caller's (longer) request timeout.
  const bounded = (): { signal: AbortSignal; budget: AbortSignal } => {
    const budget = AbortSignal.timeout(Math.max(1, timeBudgetMs - (clock() - started)));
    return { signal: AbortSignal.any([req.signal, budget]), budget };
  };

  if (req.token !== null) {
    // A token with any scope beyond the sign-in's is refused before anything else is read.
    const scopes = await tokenScopes(req, bounded().signal);
    if (!Array.isArray(scopes)) return scopes;
    if (scopes.some((s) => !(req.allowedScopes ?? []).includes(s))) return { kind: 'unauthorized', reason: 'scoped' };
    if (spent()) return { kind: 'unavailable' };
  }

  const usersUrl = new URL(`${API}/users`, CLOUD_BASE_URL);
  usersUrl.searchParams.set('username', login);
  const first = await get(req, usersUrl, bounded().signal);
  if ('failed' in first) return { kind: 'unavailable' };
  let budget = headerBudget(first.res);
  const fail = (res: HttpResponse): PublicEventsResult => {
    if (res.status === 429) return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now), budget: headerBudget(res) ?? budget };
    if (res.status === 401 && req.token !== null) return { kind: 'unauthorized', reason: 'refused' };
    return { kind: 'unavailable' };
  };
  if (first.res.status !== 200) return fail(first.res);
  let user: z.infer<typeof UserRow> | undefined;
  try {
    user = Users.parse(JSON.parse(first.res.bodyText)).find((u) => u.username.toLowerCase() === login);
  } catch {
    return { kind: 'unavailable' };
  }
  // Groups are not users; a blocked, banned or deactivated user is not offered either.
  if (user === undefined || (user.state !== undefined && user.state !== 'active')) return { kind: 'not_found', budget };
  const externalId = String(user.id);
  if (req.isBlocked?.(externalId) === true) return { kind: 'blocked', externalId, login, budget };

  const range = lookupRange(req.year, req.now);
  const coverage: EventsCoverage = { coverageStart: range.coverageStart, noData: range.noData, partial: false };
  const days = new Map<string, number>();
  const totals = { events: 0, commits: 0, pullRequests: 0, reviews: 0, issues: 0, projectsWithPushes: 0 };
  const projects = new Set<number>();
  if (!range.noData) {
    const fromMs = Date.parse(range.from);
    const toMs = Date.parse(range.to);
    // GitLab compares `after`/`before` by date, both exclusive: the day before `from` and the day after `to`.
    const after = isoDay(fromMs - DAY_MS);
    const before = isoDay(Date.parse(`${range.to.slice(0, 10)}T00:00:00.000Z`) + (range.to.slice(11) === '00:00:00.000Z' ? 0 : DAY_MS));
    let page: number | null = 1;
    let pages = 0;
    while (page !== null) {
      // With no event page read there is nothing to show: an all-zero report would read as "at least 0 events".
      if (pages === 0 && spent()) return { kind: 'unavailable' };
      if (pages >= maxPages || spent()) {
        coverage.partial = true;
        break;
      }
      const url = new URL(`${API}/users/${externalId}/events`, CLOUD_BASE_URL);
      url.searchParams.set('after', after);
      url.searchParams.set('before', before);
      url.searchParams.set('sort', 'asc');
      url.searchParams.set('per_page', String(EVENTS_PER_PAGE));
      url.searchParams.set('page', String(page));
      const limit = bounded();
      const sent = await get(req, url, limit.signal);
      if ('failed' in sent && limit.budget.aborted) {
        // What was read so far is a lower bound; with nothing read there is no report to show.
        if (pages === 0) return { kind: 'unavailable' };
        coverage.partial = true;
        break;
      }
      pages += 1;
      if ('failed' in sent) return { kind: 'unavailable' };
      budget = headerBudget(sent.res) ?? budget;
      if (sent.res.status === 404) return { kind: 'not_found', budget };
      if (sent.res.status !== 200) return fail(sent.res);
      let events: z.infer<typeof Events>;
      try {
        events = Events.parse(JSON.parse(sent.res.bodyText));
      } catch {
        return { kind: 'unavailable' };
      }
      for (const e of events) {
        const t = Date.parse(e.created_at);
        if (!Number.isFinite(t) || t < fromMs || t >= toMs) continue;
        const day = isoDay(t);
        days.set(day, (days.get(day) ?? 0) + 1);
        totals.events += 1;
        const commits = e.push_data?.commit_count ?? 0;
        if (e.push_data != null) {
          totals.commits += commits;
          if (commits > 0 && typeof e.project_id === 'number') projects.add(e.project_id);
        }
        if (e.target_type === 'MergeRequest' && e.action_name === 'opened') totals.pullRequests += 1;
        if (e.target_type === 'MergeRequest' && e.action_name === 'approved') totals.reviews += 1;
        if (e.target_type === 'Issue' && e.action_name === 'opened') totals.issues += 1;
      }
      const next = nextPage(sent.res, url);
      // A next page that cannot be read, or that does not move forward (it would loop): the feed is cut short.
      if (next === 'malformed' || (next !== null && next <= page)) {
        coverage.partial = true;
        break;
      }
      page = next;
    }
  }
  totals.projectsWithPushes = projects.size;
  const calendar = [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, count]) => ({ date, count }));
  return { kind: 'ok', externalId, login, budget, aggregate: { year: req.year, from: range.from, to: range.to, calendar, totals, coverage } };
}

export type LoginByIdResult =
  | { kind: 'ok'; login: string }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable' };

/**
 * Current username of a user by numeric id (`GET /users/:id`): a username can be renamed, the id cannot. Used only
 * with a user's own sign-in token to find their claimed account after a rename. A username this lookup cannot store
 * (see {@link canonicalLogin}), an inactive account or an answer for another id is `not_found`.
 */
export async function fetchLoginById(req: { http: HttpClient; token: string; externalId: string; now: Date; signal: AbortSignal }): Promise<LoginByIdResult> {
  if (!/^[1-9][0-9]{0,19}$/.test(req.externalId)) throw new TypeError('externalId must be a numeric account id');
  let res: HttpResponse;
  try {
    res = await req.http.send({ method: 'GET', url: new URL(`${API}/users/${req.externalId}`, CLOUD_BASE_URL), headers: authHeaders(req.token) }, req.signal);
  } catch (err) {
    if (req.signal.aborted) throw err;
    return { kind: 'unavailable' };
  }
  if (res.status === 401) return { kind: 'unauthorized' };
  if (res.status === 429) return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now) };
  if (res.status === 404) return { kind: 'not_found' };
  if (res.status !== 200) return { kind: 'unavailable' };
  let user: z.infer<typeof UserRow>;
  try {
    user = UserRow.parse(JSON.parse(res.bodyText));
  } catch {
    return { kind: 'unavailable' };
  }
  const login = canonicalLogin(user.username);
  if (String(user.id) !== req.externalId || login === null || (user.state !== undefined && user.state !== 'active')) return { kind: 'not_found' };
  return { kind: 'ok', login };
}
