// Own-token report lane for Bitbucket Cloud (P4, ODW_BITBUCKET_LOOKUP): a bounded, read-only count of the signed-in
// user's own activity for one year, read with their own sign-in token (OAuth consumer permissions account, repository
// and pullrequest, read only). Bitbucket has no contribution calendar, no public event feed and no per-user activity
// search, so there is no lookup by username: the figures are counted here, repository by repository, from the
// repositories the user is a member of, within a repository cap and a request ceiling. A read cut short by either is
// `partial` ("N of M repositories"). Commit dates are the commit's own `date`, which may not be the author date, so
// commits are a lower bound read with a margin before the year. The token is sent only in the Authorization header
// and never appears in a result.
import { z } from 'zod';
import { API_VERSION, AUTH_ORIGIN, AUTHORIZE_PATH, DEFAULT_BASE_URL, INSTANCE_BASE_URL, PROVIDER_ID, TOKEN_PATH } from './manifest.js';
import type { HttpClient, HttpResponse } from './sdk-seam.js';

/** Provider id and instance the own-token lane keys its subjects by (bitbucket.org only). */
export const LOOKUP_PROVIDER = { provider: PROVIDER_ID, instance: INSTANCE_BASE_URL } as const;

/** The OAuth 2.0 endpoints of a Bitbucket sign-in (authorization code with PKCE; client authenticated with Basic). */
export const SIGN_IN_ENDPOINTS = {
  authorizationUrl: `${AUTH_ORIGIN}${AUTHORIZE_PATH}`,
  tokenUrl: `${AUTH_ORIGIN}${TOKEN_PATH}`,
} as const;

/** Texts the report shows for this provider. */
export const LOOKUP_LABELS = {
  providerName: 'Bitbucket',
  calendarLabel: 'Commits',
  calendarCaveat: 'Bitbucket has no contribution calendar; commits and pull requests are counted from your repositories.',
  countLabels: {
    commits: ['commit', 'commits'],
    pullRequests: ['pull request opened', 'pull requests opened'],
  },
} as const;

/**
 * The only OAuth consumer permissions a sign-in token may carry (read only). A token with any other scope (email,
 * write, admin, ...) is refused before anything else is read; so is a token whose scopes Bitbucket does not report.
 */
export const OWN_TOKEN_SCOPES: readonly string[] = ['account', 'repository', 'pullrequest'];

/** First year offered (Bitbucket Cloud opened in 2008). */
export const LOOKUP_MIN_YEAR = 2008;
/** Repositories read per report (newest update first); more are left out and the report is `partial`. */
export const LOOKUP_REPO_CAP = 20;
/** Provider requests per report, all included (the account, the repository list, pull requests and commits). */
export const LOOKUP_REQUEST_CEILING = 200;
/** Wall time of one report from its first request; each request is bounded by what is left of it. */
export const LOOKUP_TIME_BUDGET_MS = 60_000;
/** Commits are read back to this many days before the year (a commit's `date` may not be its author date). */
export const COMMIT_DATE_MARGIN_DAYS = 30;
/** Repository list pages read at most (100 repositories each). */
export const REPOSITORY_LIST_MAX_PAGES = 5;
/** All four pull request states: Bitbucket lists only OPEN unless each state is asked for. */
export const ALL_PULL_REQUEST_STATES = ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'] as const;

const DAY_MS = 86_400_000;
const API = `/${API_VERSION}`;
const UUID = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/;
const LOGIN = /^[a-z0-9_][a-z0-9_.-]{0,38}$/;
const SEGMENT = /^[A-Za-z0-9_.~-]{1,255}$/;

/**
 * The canonical form of a Bitbucket account UUID: lower case, in braces (`{xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx}`),
 * or null when `raw` is not one. The one form subjects are keyed by: the sign-in stores it and every comparison uses it.
 */
export function canonicalAccountUuid(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toLowerCase();
  const braced = t.startsWith('{') ? t : `{${t}}`;
  return UUID.test(braced) ? braced : null;
}

/**
 * A display login from a Bitbucket nickname: lower-cased when it is a plain name (letters, digits, `_`, `.`, `-`, at
 * most 39 characters), else a short name derived from the account UUID. Display only: subjects are keyed by UUID.
 */
export function displayLogin(nickname: string | null | undefined, uuid: string): string {
  const n = typeof nickname === 'string' ? nickname.trim().toLowerCase() : '';
  return LOGIN.test(n) ? n : `user-${uuid.slice(1, 9)}`;
}

/** The scopes of an `x-oauth-scopes` header (space or comma separated), or null when the header is missing or empty. */
export function parseScopes(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const list = raw.split(/[\s,]+/).filter((s) => s.length > 0);
  return list.length > 0 ? list : null;
}

/**
 * Wait before the next request after a 429: Retry-After (seconds or an HTTP date), else 60 (Bitbucket's anonymous 429
 * is plain text without the header). Clamped to 1..3600.
 */
export function retryAfterSeconds(res: HttpResponse, now: Date): number {
  const raw = res.headers['retry-after']?.trim();
  if (raw !== undefined && /^\d{1,7}$/.test(raw)) return Math.max(1, Math.min(Number(raw), 3600));
  if (raw !== undefined && raw !== '') {
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.max(1, Math.min(Math.ceil((at - now.getTime()) / 1000), 3600));
  }
  return 60;
}

/** How much of the user's repositories a report read (the view model's `repoCoverage`, without the labels). */
export interface RepoCoverage {
  /** Cut short by the repository cap, the request ceiling, the time budget or an unreadable repository. */
  partial: boolean;
  /** Repositories whose pull requests and commits were read in full. */
  repositoriesRead: number;
  /** Repositories updated since the year started (those that can hold activity of the year). */
  repositoriesTotal: number;
  /** Provider requests the report used (at most {@link LOOKUP_REQUEST_CEILING}). */
  requests: number;
}

export interface OwnActivityAggregate {
  year: number;
  /** Inclusive start and exclusive end of the range counted (ISO instants). */
  from: string;
  to: string;
  totals: { commits: number; pullRequests: number; repositoriesWithCommits: number };
  /**
   * The counted commits by UTC day of their `date` (days without one left out, oldest first): a lower bound like the
   * total, never the provider's contribution calendar (Bitbucket has none). The counts add up to `totals.commits`.
   */
  calendar: Array<{ date: string; count: number }>;
  /**
   * The repositories with counted commits (`workspace/slug`, most commits first, then by name) and their commit
   * counts, lower bounds too. Their commits add up to `totals.commits`; there are `totals.repositoriesWithCommits`.
   */
  repositories: Array<{ fullName: string; commits: number }>;
  coverage: RepoCoverage;
}

export type OwnActivityResult =
  | { kind: 'ok'; externalId: string; login: string; profileUrl: string; aggregate: OwnActivityAggregate }
  /** 429; `retryAfterSeconds` from Retry-After, else 60. Nothing read before it is kept. */
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  /** The token was refused (401), or its scopes are beyond `allowedScopes` or not reported (`scoped`, nothing read). */
  | { kind: 'unauthorized'; reason: 'refused' | 'scoped' }
  /** Network error, 5xx, an unexpected status, a response that does not parse, or no repository read in time. */
  | { kind: 'unavailable' };

export interface OwnActivityRequest {
  http: HttpClient;
  /** The user's own sign-in token; its scopes are checked first (see {@link OWN_TOKEN_SCOPES}). */
  token: string;
  allowedScopes: readonly string[];
  year: number;
  /** Current instant; the range of the current year ends here. */
  now: Date;
  signal: AbortSignal;
  /** Bounds (defaults {@link LOOKUP_REPO_CAP}, {@link LOOKUP_REQUEST_CEILING}, {@link LOOKUP_TIME_BUDGET_MS}). */
  repoCap?: number;
  requestCeiling?: number;
  timeBudgetMs?: number;
  /** Measures the time budget. */
  clock?: () => number;
}

const User = z.object({
  uuid: z.string(),
  nickname: z.string().max(255).nullish(),
  links: z.object({ html: z.object({ href: z.string().nullish() }).nullish() }).nullish(),
});
const Next = z.string().max(4096).nullish();
const Repos = z.object({
  size: z.number().int().nonnegative().nullish(),
  next: Next,
  values: z.array(z.object({ full_name: z.string().max(512), updated_on: z.string().nullish() })).max(100),
});
const Pulls = z.object({
  next: Next,
  values: z.array(z.object({ state: z.string().max(32), created_on: z.string(), author: z.object({ uuid: z.string().nullish() }).nullish() })).max(100),
});
const Commits = z.object({
  next: Next,
  values: z.array(z.object({ date: z.string(), author: z.object({ user: z.object({ uuid: z.string().nullish() }).nullish() }).nullish() })).max(100),
});

function authHeaders(token: string): Record<string, string> {
  // The token goes only in this header, never in a query string.
  return { accept: 'application/json', authorization: `Bearer ${token}` };
}

/** The profile URL of a user answer: its own `links.html.href` on bitbucket.org, else the site. */
function profileUrlOf(user: z.infer<typeof User>): string {
  const href = user.links?.html?.href;
  if (typeof href === 'string') {
    try {
      const u = new URL(href);
      if (u.origin === INSTANCE_BASE_URL) return `${u.origin}${u.pathname}`;
    } catch {
      // fall through
    }
  }
  return `${INSTANCE_BASE_URL}/`;
}

/**
 * A `next` link of a list answer, followed only on the API origin and the same path as the page it came from, or
 * null. A link elsewhere is never followed (`malformed`): the list is then cut short, not complete.
 */
function nextUrl(next: string | null | undefined, page: URL): URL | null | 'malformed' {
  if (next === null || next === undefined || next === '') return null;
  let u: URL;
  try {
    u = new URL(next);
  } catch {
    return 'malformed';
  }
  return u.origin === page.origin && u.pathname === page.pathname ? u : 'malformed';
}

function repoPath(fullName: string): string | null {
  const parts = fullName.split('/');
  if (parts.length !== 2 || !parts.every((p) => SEGMENT.test(p) && p !== '.' && p !== '..')) return null;
  return `${API}/repositories/${parts[0]}/${parts[1]}`;
}

type Stop = { stop: 'ceiling' | 'budget' };
type Sent = { res: HttpResponse } | { failed: true } | Stop;

/** The signed-in account behind a token after its scope check: shared by the sign-in and the report. */
type AccountResult =
  | { kind: 'ok'; uuid: string; login: string; profileUrl: string; res: HttpResponse }
  | Extract<OwnActivityResult, { kind: 'rate_limited' | 'unauthorized' | 'unavailable' }>;

function accountOf(res: HttpResponse, allowedScopes: readonly string[], now: Date): AccountResult {
  if (res.status === 401 || res.status === 403) return { kind: 'unauthorized', reason: 'refused' };
  if (res.status === 429) return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, now) };
  if (res.status !== 200) return { kind: 'unavailable' };
  // Scopes are checked before the answer is read: a token whose scopes are not reported, or go beyond the read-only
  // permissions, is refused and its answer discarded.
  const scopes = parseScopes(res.headers['x-oauth-scopes']);
  if (scopes === null || scopes.some((s) => !allowedScopes.includes(s))) return { kind: 'unauthorized', reason: 'scoped' };
  let user: z.infer<typeof User>;
  try {
    user = User.parse(JSON.parse(res.bodyText));
  } catch {
    return { kind: 'unavailable' };
  }
  const uuid = canonicalAccountUuid(user.uuid);
  if (uuid === null) return { kind: 'unavailable' };
  return { kind: 'ok', uuid, login: displayLogin(user.nickname, uuid), profileUrl: profileUrlOf(user), res };
}

async function getUser(http: HttpClient, token: string, signal: AbortSignal): Promise<HttpResponse | null> {
  try {
    return await http.send({ method: 'GET', url: new URL(`${API}/user`, DEFAULT_BASE_URL), headers: authHeaders(token) }, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    return null;
  }
}

export type SignInProfileResult =
  | { kind: 'ok'; uuid: string; login: string; profileUrl: string }
  | Extract<OwnActivityResult, { kind: 'rate_limited' | 'unauthorized' | 'unavailable' }>;

/**
 * The account behind a freshly issued sign-in token (`GET /2.0/user`), after its scope check. Used by the sign-in:
 * only the UUID (the account id) and a display login are taken; no email is read.
 */
export async function fetchSignInProfile(req: { http: HttpClient; token: string; allowedScopes: readonly string[]; now: Date; signal: AbortSignal }): Promise<SignInProfileResult> {
  const res = await getUser(req.http, req.token, req.signal);
  if (res === null) return { kind: 'unavailable' };
  const a = accountOf(res, req.allowedScopes, req.now);
  return a.kind === 'ok' ? { kind: 'ok', uuid: a.uuid, login: a.login, profileUrl: a.profileUrl } : a;
}

/**
 * Counts the signed-in user's own commits and opened pull requests of `year` over the repositories they are a member
 * of (newest update first, at most `repoCap`, at most `requestCeiling` requests in all, within the time budget). Pull
 * requests are listed in all four states. Never throws for provider or network failures; throws only when `signal`
 * aborts or the arguments are invalid.
 */
export async function fetchOwnActivity(req: OwnActivityRequest): Promise<OwnActivityResult> {
  if (!Number.isInteger(req.year) || req.year < LOOKUP_MIN_YEAR || req.year > req.now.getUTCFullYear()) throw new RangeError('year out of range');
  const clock = req.clock ?? Date.now;
  const started = clock();
  const repoCap = req.repoCap ?? LOOKUP_REPO_CAP;
  const ceiling = req.requestCeiling ?? LOOKUP_REQUEST_CEILING;
  const timeBudgetMs = req.timeBudgetMs ?? LOOKUP_TIME_BUDGET_MS;
  let requests = 0;

  /** One request, counted against the ceiling and bounded by what is left of the time budget. */
  const get = async (url: URL): Promise<Sent> => {
    if (requests >= ceiling) return { stop: 'ceiling' };
    const left = timeBudgetMs - (clock() - started);
    if (left <= 0) return { stop: 'budget' };
    requests += 1;
    const budget = AbortSignal.timeout(left);
    try {
      return { res: await req.http.send({ method: 'GET', url, headers: authHeaders(req.token) }, AbortSignal.any([req.signal, budget])) };
    } catch (err) {
      if (req.signal.aborted) throw err;
      return budget.aborted ? { stop: 'budget' } : { failed: true };
    }
  };

  const first = await get(new URL(`${API}/user`, DEFAULT_BASE_URL));
  if (!('res' in first)) return { kind: 'unavailable' };
  const account = accountOf(first.res, req.allowedScopes, req.now);
  if (account.kind !== 'ok') return account;
  const me = account.uuid;

  const fromMs = Date.UTC(req.year, 0, 1);
  const toMs = Math.min(req.now.getTime(), Date.UTC(req.year + 1, 0, 1));
  const commitsBackTo = fromMs - COMMIT_DATE_MARGIN_DAYS * DAY_MS;
  const iso = (t: number) => new Date(t).toISOString();
  const coverage: RepoCoverage = { partial: false, repositoriesRead: 0, repositoriesTotal: 0, requests: 0 };
  const totals = { commits: 0, pullRequests: 0, repositoriesWithCommits: 0 };
  /** Counted commits by UTC day (YYYY-MM-DD) and by repository. */
  const days = new Map<string, number>();
  const repositories: Array<{ fullName: string; commits: number }> = [];
  /** A provider answer that ends the whole report (nothing partial is kept), or null to go on. */
  const fatal = (res: HttpResponse): OwnActivityResult | null => {
    if (res.status === 429) return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now) };
    if (res.status === 401) return { kind: 'unauthorized', reason: 'refused' };
    if (res.status >= 500 || (res.status !== 200 && res.status !== 403 && res.status !== 404)) return { kind: 'unavailable' };
    return null;
  };

  // The repositories the user is a member of, newest update first; those not updated since the year started cannot
  // hold activity of the year and end the list.
  const candidates: string[] = [];
  const listUrl = new URL(`${API}/repositories`, DEFAULT_BASE_URL);
  listUrl.searchParams.set('role', 'member');
  listUrl.searchParams.set('sort', '-updated_on');
  listUrl.searchParams.set('pagelen', '100');
  let page: URL | null = listUrl;
  let listPages = 0;
  list: while (page !== null) {
    if (listPages >= REPOSITORY_LIST_MAX_PAGES) {
      coverage.partial = true;
      break;
    }
    const sent = await get(page);
    if ('stop' in sent) {
      coverage.partial = true;
      break;
    }
    if ('failed' in sent) return { kind: 'unavailable' };
    listPages += 1;
    const end = fatal(sent.res);
    if (end !== null) return end;
    if (sent.res.status !== 200) return { kind: 'unavailable' };
    let body: z.infer<typeof Repos>;
    try {
      body = Repos.parse(JSON.parse(sent.res.bodyText));
    } catch {
      return { kind: 'unavailable' };
    }
    for (const r of body.values) {
      const updated = r.updated_on == null ? Number.NaN : Date.parse(r.updated_on);
      if (Number.isFinite(updated) && updated < fromMs) break list;
      candidates.push(r.full_name);
    }
    const next = nextUrl(body.next, page);
    if (next === 'malformed') {
      coverage.partial = true;
      break;
    }
    page = next;
  }
  coverage.repositoriesTotal = candidates.length;
  if (candidates.length > repoCap) coverage.partial = true;

  /**
   * Reads every page of a list from `start`, calling `take` with each page's values (`take` returns false to stop
   * early), at most `maxPages` pages. `done`: the list was read to its end (or `take` stopped it); `cut`: the page cap,
   * the ceiling, the budget, an unreadable next link or a 403/404 left it unread; otherwise a result that ends the report.
   */
  async function readList<S extends z.ZodType<{ next?: string | null | undefined; values: unknown[] }>>(
    start: URL,
    schema: S,
    take: (values: z.infer<S>['values']) => boolean,
    maxPages = Number.POSITIVE_INFINITY,
  ): Promise<'done' | 'cut' | OwnActivityResult> {
    let url: URL | null = start;
    let pages = 0;
    while (url !== null) {
      if (pages >= maxPages) return 'cut';
      pages += 1;
      const sent = await get(url);
      if ('stop' in sent) return 'cut';
      if ('failed' in sent) return { kind: 'unavailable' };
      const end = fatal(sent.res);
      if (end !== null) return end;
      if (sent.res.status !== 200) return 'cut';
      let body: z.infer<S>;
      try {
        body = schema.parse(JSON.parse(sent.res.bodyText)) as z.infer<S>;
      } catch {
        return { kind: 'unavailable' };
      }
      if (!take(body.values)) return 'done';
      const next = nextUrl(body.next, url);
      if (next === 'malformed') return 'cut';
      url = next;
    }
    return 'done';
  }

  const toRead = candidates.slice(0, repoCap);
  // Repositories with something read (their counts are kept, as lower bounds when not read in full).
  let touched = 0;
  for (const [i, fullName] of toRead.entries()) {
    // Each repository gets an even share of the requests left, so one long history cannot use up the ceiling.
    const share = Math.max(2, Math.floor((ceiling - requests) / (toRead.length - i)));
    const path = repoPath(fullName);
    if (path === null) {
      coverage.partial = true;
      continue;
    }
    // Pull requests the user opened in the year, in every state (filtered by Bitbucket and checked again here). That
    // Bitbucket applies the repeated `state` parameters together with `q` is not yet checked live (S4 spike question).
    const pulls = new URL(`${path}/pullrequests`, DEFAULT_BASE_URL);
    for (const s of ALL_PULL_REQUEST_STATES) pulls.searchParams.append('state', s);
    pulls.searchParams.set('q', `author.uuid="${me}" AND created_on>=${iso(fromMs)} AND created_on<${iso(toMs)}`);
    pulls.searchParams.set('pagelen', '50');
    const before = requests;
    const pr = await readList(pulls, Pulls, (values) => {
      for (const p of values) {
        const t = Date.parse(p.created_on);
        if (canonicalAccountUuid(p.author?.uuid) === me && Number.isFinite(t) && t >= fromMs && t < toMs) totals.pullRequests += 1;
      }
      return true;
    });
    if (typeof pr === 'object') return pr;
    const used = requests;

    // Commits newest first, back to the margin before the year: those of the year whose author is this account.
    let mine = 0;
    const cm =
      pr === 'cut'
        ? 'cut'
        : await readList(new URL(`${path}/commits?pagelen=100`, DEFAULT_BASE_URL), Commits, (values) => {
            let older = values.length > 0;
            for (const c of values) {
              const t = Date.parse(c.date);
              if (!Number.isFinite(t) || t >= commitsBackTo) older = false;
              if (Number.isFinite(t) && t >= fromMs && t < toMs && canonicalAccountUuid(c.author?.user?.uuid) === me) {
                mine += 1;
                const day = iso(t).slice(0, 10);
                days.set(day, (days.get(day) ?? 0) + 1);
              }
            }
            // A page wholly older than the margin ends the walk.
            return !older;
          }, Math.max(1, share - (used - before)));
    if (typeof cm === 'object') return cm;
    if (requests > before) touched += 1;
    totals.commits += mine;
    if (mine > 0) {
      totals.repositoriesWithCommits += 1;
      repositories.push({ fullName, commits: mine });
    }
    if (pr === 'done' && cm === 'done') coverage.repositoriesRead += 1;
    else coverage.partial = true;
    if (requests >= ceiling || clock() - started >= timeBudgetMs) {
      if (coverage.repositoriesRead < coverage.repositoriesTotal) coverage.partial = true;
      break;
    }
  }
  // Repositories to read but nothing read from any: an all-zero report would read as "at least 0".
  if (coverage.repositoriesTotal > 0 && touched === 0) return { kind: 'unavailable' };
  coverage.requests = requests;
  const calendar = [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, count]) => ({ date, count }));
  repositories.sort((a, b) => b.commits - a.commits || (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0));
  return {
    kind: 'ok',
    externalId: me,
    login: account.login,
    profileUrl: account.profileUrl,
    aggregate: { year: req.year, from: iso(fromMs), to: iso(toMs), totals, calendar, repositories, coverage },
  };
}

export type LoginByIdResult =
  | { kind: 'ok'; login: string }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable' };

/**
 * Current display login of the account `externalId` (a UUID) behind the user's own token (`GET /2.0/user`): `not_found`
 * when the token belongs to another account. A nickname can change; the UUID cannot.
 */
export async function fetchLoginById(req: { http: HttpClient; token: string; externalId: string; now: Date; signal: AbortSignal }): Promise<LoginByIdResult> {
  const want = canonicalAccountUuid(req.externalId);
  if (want === null || want !== req.externalId) throw new TypeError('externalId must be a canonical account UUID');
  const res = await getUser(req.http, req.token, req.signal);
  if (res === null) return { kind: 'unavailable' };
  const a = accountOf(res, OWN_TOKEN_SCOPES, req.now);
  if (a.kind === 'unauthorized') return { kind: 'unauthorized' };
  if (a.kind !== 'ok') return a;
  return a.uuid === want ? { kind: 'ok', login: a.login } : { kind: 'not_found' };
}
