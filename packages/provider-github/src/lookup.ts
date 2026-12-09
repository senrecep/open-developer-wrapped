// Public lookup fast lane (P1, ODW_PUBLIC_LOOKUP): one bounded, read-only GraphQL request that reads a public
// account's yearly contribution aggregate (calendar, provider totals, public repositories with commits). No viewer
// data, no pagination, no per-commit reads. The token is an instance-level read-only token from the server's
// environment; it is sent only in the Authorization header of this one request and never appears in a result.
import type { HttpClient, HttpResponse } from '@odw/provider-sdk';
import { z } from 'zod';
import { API_VERSION, CALENDAR_CAVEAT, CALENDAR_LABEL, DEFAULT_BASE_URL, PROVIDER_ID, githubManifest } from './manifest.js';

/** Provider id and API instance the lookup reads (github.com). */
export const LOOKUP_PROVIDER = { provider: PROVIDER_ID, instance: DEFAULT_BASE_URL } as const;

/** Texts the lookup page shows for this provider: its name (for "GitHub's count") and the calendar label and caveat. */
export const LOOKUP_LABELS = {
  providerName: githubManifest.displayName,
  calendarLabel: CALENDAR_LABEL,
  calendarCaveat: `${CALENDAR_CAVEAT} Contributions to private repositories are included only when the account shows them on its public profile.`,
} as const;

/** The only scope a user's own sign-in token may carry when it refreshes their claimed report (P2). */
export const OWN_TOKEN_SCOPES: readonly string[] = ['read:user'];

/** First year a contribution calendar can hold data. */
export const LOOKUP_MIN_YEAR = 2008;
/** Public repositories kept from the provider's per-repository list (private ones are dropped first). */
export const LOOKUP_TOP_REPOSITORIES = 5;
/** Repositories the provider is asked for (its maximum for this field is 100; 25 is its default). */
const REPOSITORIES_REQUESTED = 25;

/**
 * Account logins: letters, digits and inner hyphens, 1-39 characters, no leading or trailing hyphen. Matched
 * case-insensitively; {@link canonicalLogin} lower-cases.
 */
const LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;

/** The canonical (lower-cased) login, or null when `raw` is not a valid login. Validate before any other use. */
export function canonicalLogin(raw: string): string | null {
  return LOGIN_PATTERN.test(raw) ? raw.toLowerCase() : null;
}

/** Public profile page of a validated login. */
export function publicProfileUrl(login: string): string {
  const canonical = canonicalLogin(login);
  if (canonical === null) throw new TypeError('invalid login');
  return `https://github.com/${canonical}`;
}

const QUERY = `query OdwPublicLookup($login: String!, $from: DateTime!, $to: DateTime!) {
  rateLimit { limit remaining resetAt }
  repositoryOwner(login: $login) {
    __typename
    ... on User {
      databaseId
      login
      contributionsCollection(from: $from, to: $to) {
        hasAnyRestrictedContributions
        restrictedContributionsCount
        totalCommitContributions
        totalIssueContributions
        totalPullRequestContributions
        totalPullRequestReviewContributions
        totalRepositoriesWithContributedCommits
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
        commitContributionsByRepository(maxRepositories: ${REPOSITORIES_REQUESTED}) {
          repository { nameWithOwner isPrivate primaryLanguage { name } }
          contributions { totalCount }
        }
      }
    }
  }
}`;

const count = z.number().int().nonnegative();
const Collection = z.object({
  hasAnyRestrictedContributions: z.boolean(),
  restrictedContributionsCount: count,
  totalCommitContributions: count,
  totalIssueContributions: count,
  totalPullRequestContributions: count,
  totalPullRequestReviewContributions: count,
  totalRepositoriesWithContributedCommits: count,
  contributionCalendar: z.object({
    totalContributions: count,
    weeks: z
      .array(z.object({ contributionDays: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), contributionCount: count })).max(7) }))
      .max(54),
  }),
  commitContributionsByRepository: z
    .array(
      z.object({
        repository: z.object({
          nameWithOwner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
          isPrivate: z.boolean(),
          primaryLanguage: z.object({ name: z.string().max(100) }).nullable(),
        }),
        contributions: z.object({ totalCount: count }),
      }),
    )
    .max(100),
});
const Response = z.object({
  data: z
    .object({
      rateLimit: z.object({ limit: count, remaining: count, resetAt: z.string() }).nullable().optional(),
      repositoryOwner: z
        .union([
          z.object({ __typename: z.literal('User'), databaseId: z.number().int().positive(), login: z.string(), contributionsCollection: Collection }),
          z.object({ __typename: z.string() }),
        ])
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ type: z.string().optional() })).optional(),
});

export interface LookupBudget {
  limit: number;
  remaining: number;
  /** InstantUtc */
  resetAt: string | null;
}

export interface PublicContributionAggregate {
  year: number;
  /** Inclusive start and exclusive end of the range read (ISO instants). */
  from: string;
  to: string;
  /** The provider's contribution calendar, one row per day of the range. */
  calendar: Array<{ date: string; count: number }>;
  /** The provider's own counts for the range. `restricted` = contributions to private repositories (a count only). */
  totals: {
    contributions: number;
    commits: number;
    pullRequests: number;
    reviews: number;
    issues: number;
    restricted: number;
    repositoriesWithCommits: number;
  };
  /** Public repositories with the most commit contributions, at most {@link LOOKUP_TOP_REPOSITORIES}. */
  topRepositories: Array<{ nameWithOwner: string; commits: number; language: string | null }>;
  /** The provider listed fewer repositories than the account committed to (the list is a lower bound). */
  repositoriesTruncated: boolean;
}

export type PublicLookupResult =
  | { kind: 'ok'; externalId: string; login: string; aggregate: PublicContributionAggregate; budget: LookupBudget | null }
  | { kind: 'not_found'; budget: LookupBudget | null }
  | { kind: 'organization'; externalId: null; budget: LookupBudget | null }
  /** Primary or secondary rate limit; `retryAfterSeconds` from the provider's headers (at least 1). */
  | { kind: 'rate_limited'; retryAfterSeconds: number; budget: LookupBudget | null }
  /**
   * The instance token cannot be used (operator problem; never retried): `refused` = GitHub answered 401; `scoped` =
   * GitHub reported OAuth scopes for it (a classic token with scopes can count private contributions it can see, so its
   * answer is discarded unread).
   */
  | { kind: 'unauthorized'; reason: 'refused' | 'scoped' }
  /** Network error, timeout, 5xx, an unexpected status or a response that does not parse. */
  | { kind: 'unavailable' };

export interface PublicLookupRequest {
  http: HttpClient;
  /** Instance-level read-only token, or (with {@link OWN_TOKEN_SCOPES}) the account holder's own sign-in token. */
  token: string;
  /**
   * Scopes the token may carry. Default: none (the instance token must be unscoped). A user's own sign-in token is
   * requested with `read:user` only; it may pass exactly that. Any other scope (`repo` above all) is refused unread.
   */
  allowedScopes?: readonly string[];
  /** Canonical login (see {@link canonicalLogin}). */
  login: string;
  year: number;
  /** Current instant; the range of the current year ends here. */
  now: Date;
  signal: AbortSignal;
}

function header(res: HttpResponse, name: string): number | undefined {
  const raw = res.headers[name];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

/**
 * The OAuth scopes GitHub reports for the token in `x-oauth-scopes` (classic tokens and OAuth tokens; comma-separated,
 * empty for a token without scopes). Fine-grained and app tokens send no such header: an empty list either way.
 */
export function grantedScopes(res: HttpResponse): string[] {
  const raw = res.headers['x-oauth-scopes'];
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function retryAfterSeconds(res: HttpResponse, now: Date): number {
  const after = header(res, 'retry-after');
  if (after !== undefined) return Math.max(1, Math.min(after, 3600));
  const reset = header(res, 'x-ratelimit-reset');
  if (reset !== undefined) return Math.max(1, Math.min(Math.ceil(reset - now.getTime() / 1000), 3600));
  return 60;
}

function headerBudget(res: HttpResponse): LookupBudget | null {
  const limit = header(res, 'x-ratelimit-limit');
  const remaining = header(res, 'x-ratelimit-remaining');
  if (limit === undefined || remaining === undefined) return null;
  const reset = header(res, 'x-ratelimit-reset');
  return { limit, remaining, resetAt: reset === undefined ? null : new Date(reset * 1000).toISOString() };
}

/** The range read for `year`: the calendar year in UTC, ending at `now` for the current year. */
export function lookupRange(year: number, now: Date): { from: string; to: string } {
  const from = new Date(Date.UTC(year, 0, 1));
  const end = new Date(Date.UTC(year + 1, 0, 1));
  const to = now.getTime() < end.getTime() ? now : end;
  return { from: from.toISOString(), to: to.toISOString() };
}

/**
 * Reads the public contribution aggregate of `login` for `year` in one request. Never throws for provider or network
 * failures (they map to a result kind); throws only when `signal` aborts or the arguments are invalid.
 */
export async function fetchPublicContributions(req: PublicLookupRequest): Promise<PublicLookupResult> {
  const login = canonicalLogin(req.login);
  if (login === null || login !== req.login) throw new TypeError('login must be canonical');
  const currentYear = req.now.getUTCFullYear();
  if (!Number.isInteger(req.year) || req.year < LOOKUP_MIN_YEAR || req.year > currentYear) throw new RangeError('year out of range');
  const { from, to } = lookupRange(req.year, req.now);

  let res: HttpResponse;
  try {
    res = await req.http.send(
      {
        method: 'POST',
        url: new URL('/graphql', DEFAULT_BASE_URL),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-github-api-version': API_VERSION,
          authorization: `Bearer ${req.token}`,
        },
        body: JSON.stringify({ query: QUERY, variables: { login, from, to } }),
      },
      req.signal,
    );
  } catch (err) {
    if (req.signal.aborted) throw err;
    return { kind: 'unavailable' };
  }

  // A token with any scope is refused before anything of the response is read: the lookup must see only what GitHub
  // shows an anonymous visitor, and a scoped token can add private contributions to the counts.
  const allowed = req.allowedScopes ?? [];
  if (grantedScopes(res).some((s) => !allowed.includes(s))) return { kind: 'unauthorized', reason: 'scoped' };
  const budget = headerBudget(res);
  if (res.status === 401) return { kind: 'unauthorized', reason: 'refused' };
  if (res.status === 429 || (res.status === 403 && (header(res, 'x-ratelimit-remaining') === 0 || res.headers['retry-after'] !== undefined))) {
    return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now), budget };
  }
  if (res.status !== 200) return { kind: 'unavailable' };

  let parsed: z.infer<typeof Response>;
  try {
    parsed = Response.parse(JSON.parse(res.bodyText));
  } catch {
    return { kind: 'unavailable' };
  }
  const rate = parsed.data?.rateLimit;
  const bodyBudget: LookupBudget | null =
    rate === undefined || rate === null ? budget : { limit: rate.limit, remaining: rate.remaining, resetAt: Number.isNaN(Date.parse(rate.resetAt)) ? null : new Date(rate.resetAt).toISOString() };
  if ((parsed.errors ?? []).some((e) => e.type === 'RATE_LIMITED')) {
    return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now), budget: bodyBudget };
  }
  const owner = parsed.data?.repositoryOwner;
  if (owner === undefined) return { kind: 'unavailable' };
  if (owner === null) {
    // Only a NOT_FOUND error (or none) means "no such account"; any other error is a provider failure.
    const other = (parsed.errors ?? []).some((e) => e.type !== 'NOT_FOUND');
    return other ? { kind: 'unavailable' } : { kind: 'not_found', budget: bodyBudget };
  }
  if (owner.__typename !== 'User' || !('contributionsCollection' in owner)) {
    return owner.__typename === 'Organization' ? { kind: 'organization', externalId: null, budget: bodyBudget } : { kind: 'not_found', budget: bodyBudget };
  }
  if (owner.login.toLowerCase() !== login) return { kind: 'unavailable' };

  const c = owner.contributionsCollection;
  const fromDay = from.slice(0, 10);
  const toDay = to.slice(0, 10);
  const calendar = c.contributionCalendar.weeks
    .flatMap((w) => w.contributionDays)
    .filter((d) => d.date >= fromDay && (d.date < toDay || (d.date === toDay && to.slice(11) !== '00:00:00.000Z')))
    .map((d) => ({ date: d.date, count: d.contributionCount }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const listed = c.commitContributionsByRepository;
  const publicRepos = listed
    .filter((r) => !r.repository.isPrivate)
    .map((r) => ({ nameWithOwner: r.repository.nameWithOwner, commits: r.contributions.totalCount, language: r.repository.primaryLanguage?.name ?? null }))
    .sort((a, b) => b.commits - a.commits || (a.nameWithOwner < b.nameWithOwner ? -1 : 1));

  return {
    kind: 'ok',
    externalId: String(owner.databaseId),
    login,
    budget: bodyBudget,
    aggregate: {
      year: req.year,
      from,
      to,
      calendar,
      totals: {
        contributions: c.contributionCalendar.totalContributions,
        commits: c.totalCommitContributions,
        pullRequests: c.totalPullRequestContributions,
        reviews: c.totalPullRequestReviewContributions,
        issues: c.totalIssueContributions,
        restricted: c.restrictedContributionsCount,
        repositoriesWithCommits: c.totalRepositoriesWithContributedCommits,
      },
      topRepositories: publicRepos.slice(0, LOOKUP_TOP_REPOSITORIES),
      repositoriesTruncated: c.totalRepositoriesWithContributedCommits > listed.length,
    },
  };
}

export type LoginByIdResult =
  | { kind: 'ok'; login: string }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable' };

const UserById = z.object({ login: z.string(), id: z.number().int(), type: z.string() });

/**
 * Current login of a user account by its numeric account id (`GET /user/{account_id}`): a login can be renamed, the id
 * cannot. Used only with a user's own sign-in token to find their claimed account after a rename; the same scope rule
 * as {@link fetchPublicContributions} applies. An answer for another id, or for an organization, is `not_found`.
 */
export async function fetchLoginById(req: {
  http: HttpClient;
  token: string;
  externalId: string;
  now: Date;
  signal: AbortSignal;
  allowedScopes?: readonly string[];
}): Promise<LoginByIdResult> {
  if (!/^[1-9][0-9]{0,19}$/.test(req.externalId)) throw new TypeError('externalId must be a numeric account id');
  let res: HttpResponse;
  try {
    res = await req.http.send(
      {
        method: 'GET',
        url: new URL(`/user/${req.externalId}`, DEFAULT_BASE_URL),
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, authorization: `Bearer ${req.token}` },
      },
      req.signal,
    );
  } catch (err) {
    if (req.signal.aborted) throw err;
    return { kind: 'unavailable' };
  }
  const allowed = req.allowedScopes ?? [];
  if (grantedScopes(res).some((s) => !allowed.includes(s))) return { kind: 'unauthorized' };
  if (res.status === 401) return { kind: 'unauthorized' };
  if (res.status === 429 || (res.status === 403 && (header(res, 'x-ratelimit-remaining') === 0 || res.headers['retry-after'] !== undefined))) {
    return { kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds(res, req.now) };
  }
  if (res.status === 404) return { kind: 'not_found' };
  if (res.status !== 200) return { kind: 'unavailable' };
  let user: z.infer<typeof UserById>;
  try {
    user = UserById.parse(JSON.parse(res.bodyText));
  } catch {
    return { kind: 'unavailable' };
  }
  const login = canonicalLogin(user.login);
  if (String(user.id) !== req.externalId || user.type !== 'User' || login === null) return { kind: 'not_found' };
  return { kind: 'ok', login };
}
