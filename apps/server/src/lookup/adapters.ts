// Provider seam of the public lookup: one adapter per provider lane, so the service (cache, quotas, challenge, gate,
// breakers, audit, claims) is written once. Each adapter turns its provider package's own read into the same result
// kinds and into a LookupSource for the allow-listed view model; nothing else of a provider answer passes the seam.
import * as gh from '@odw/provider-github';
import * as gl from '@odw/provider-gitlab';
import type { HttpClient } from '@odw/provider-sdk';
import type { LookupSource } from '@odw/reports';

export interface LookupBudget {
  limit: number;
  remaining: number;
  resetAt: string | null;
}

/** The view model source of an answer, without the fetch instant (added by the service). */
export type LookupSourceDraft = Omit<LookupSource, 'fetchedAt'>;

export type AdapterResult =
  | { kind: 'ok'; externalId: string; login: string; source: LookupSourceDraft; partial: boolean; budget: LookupBudget | null }
  /** The account exists and is blocked from the lookup: nothing beyond its id was read. */
  | { kind: 'blocked'; externalId: string; login: string; budget: LookupBudget | null }
  | { kind: 'not_found'; budget: LookupBudget | null }
  | { kind: 'organization'; budget: LookupBudget | null }
  | { kind: 'rate_limited'; retryAfterSeconds: number; budget: LookupBudget | null }
  | { kind: 'unauthorized'; reason: 'refused' | 'scoped' }
  | { kind: 'unavailable' };

export type LoginByIdResult =
  | { kind: 'ok'; login: string }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable' };

export interface FetchArgs {
  http: HttpClient;
  login: string;
  year: number;
  now: Date;
  signal: AbortSignal;
}

export interface LookupAdapter {
  readonly provider: string;
  readonly instance: string;
  readonly minYear: number;
  /**
   * Environment variable of the instance token, named in operator log messages; null when cold lookups send no token
   * (the provider then answers as to an anonymous visitor).
   */
  readonly tokenName: string | null;
  canonicalLogin(raw: string): string | null;
  /**
   * The canonical form of an account id of this lane, or null when `raw` is not one. Absent: a numeric id (GitHub,
   * GitLab). Bitbucket keys accounts by UUID.
   */
  canonicalExternalId?(raw: string): string | null;
  /**
   * True for a lane with no lookup by username (Bitbucket): only the signed-in user's own report, with their own
   * token. Such a lane is never served by the lookup routes, listed in the lookup marker or claimable from a lookup.
   */
  readonly ownOnly?: boolean;
  /** A cold lookup with the instance token (or none). `isBlocked` may be checked before the figures are read. */
  fetchPublic(a: FetchArgs & { token: string | null; isBlocked: (externalId: string) => boolean }): Promise<AdapterResult>;
  /** A refresh with the account holder's own sign-in token, projected exactly like a public lookup. */
  fetchOwn(a: FetchArgs & { token: string }): Promise<AdapterResult>;
  /** Current login of an account id with the holder's own token (rename-safe refresh). */
  fetchLoginById(a: { http: HttpClient; token: string; externalId: string; now: Date; signal: AbortSignal }): Promise<LoginByIdResult>;
}

function fromGithub(r: gh.PublicLookupResult): AdapterResult {
  if (r.kind !== 'ok') return r.kind === 'organization' ? { kind: 'organization', budget: r.budget } : r;
  const a = r.aggregate;
  return {
    kind: 'ok',
    externalId: r.externalId,
    login: r.login,
    budget: r.budget,
    partial: false,
    source: {
      provider: gh.LOOKUP_PROVIDER.provider,
      instance: gh.LOOKUP_PROVIDER.instance,
      providerName: gh.LOOKUP_LABELS.providerName,
      externalId: r.externalId,
      login: r.login,
      profileUrl: gh.publicProfileUrl(r.login),
      year: a.year,
      from: a.from,
      to: a.to,
      calendar: a.calendar,
      calendarLabel: gh.LOOKUP_LABELS.calendarLabel,
      calendarCaveat: gh.LOOKUP_LABELS.calendarCaveat,
      totals: {
        commits: a.totals.commits,
        pullRequests: a.totals.pullRequests,
        reviews: a.totals.reviews,
        issues: a.totals.issues,
        restricted: a.totals.restricted,
        repositoriesWithCommits: a.totals.repositoriesWithCommits,
      },
      topRepositories: a.topRepositories,
      repositoriesTruncated: a.repositoriesTruncated,
    },
  };
}

/** github.com: one GraphQL request with the instance token (ODW_GITHUB_LOOKUP_TOKEN, no scopes). */
export const githubLookupAdapter: LookupAdapter = {
  provider: gh.LOOKUP_PROVIDER.provider,
  instance: gh.LOOKUP_PROVIDER.instance,
  minYear: gh.LOOKUP_MIN_YEAR,
  tokenName: 'ODW_GITHUB_LOOKUP_TOKEN',
  canonicalLogin: gh.canonicalLogin,
  async fetchPublic(a) {
    if (a.token === null) return { kind: 'unauthorized', reason: 'refused' };
    return fromGithub(await gh.fetchPublicContributions({ http: a.http, token: a.token, login: a.login, year: a.year, now: a.now, signal: a.signal }));
  },
  async fetchOwn(a) {
    return fromGithub(
      await gh.fetchPublicContributions({ http: a.http, token: a.token, login: a.login, year: a.year, now: a.now, signal: a.signal, allowedScopes: gh.OWN_TOKEN_SCOPES }),
    );
  },
  fetchLoginById: (a) => gh.fetchLoginById({ ...a, allowedScopes: gh.OWN_TOKEN_SCOPES }),
};

function fromGitlab(r: gl.PublicEventsResult): AdapterResult {
  if (r.kind !== 'ok') return r;
  const a = r.aggregate;
  return {
    kind: 'ok',
    externalId: r.externalId,
    login: r.login,
    budget: r.budget,
    partial: a.coverage.partial,
    source: {
      provider: gl.LOOKUP_PROVIDER.provider,
      instance: gl.LOOKUP_PROVIDER.instance,
      providerName: gl.LOOKUP_LABELS.providerName,
      externalId: r.externalId,
      login: r.login,
      profileUrl: gl.publicProfileUrl(r.login),
      year: a.year,
      from: a.from,
      to: a.to,
      calendar: a.calendar,
      calendarLabel: gl.LOOKUP_LABELS.calendarLabel,
      calendarCaveat: gl.LOOKUP_LABELS.calendarCaveat,
      // The event feed has no private-contribution count and no repository names: both are listed as not available
      // by the view model's events basis, never shown as zero.
      totals: { commits: a.totals.commits, pullRequests: a.totals.pullRequests, reviews: a.totals.reviews, issues: a.totals.issues, restricted: null, repositoriesWithCommits: a.totals.projectsWithPushes },
      topRepositories: [],
      repositoriesTruncated: false,
      basis: {
        kind: 'events',
        approximate: true,
        partial: a.coverage.partial,
        coverageStart: a.coverage.coverageStart,
        noData: a.coverage.noData,
        retentionLabel: gl.LOOKUP_LABELS.retentionLabel,
        countLabels: gl.LOOKUP_LABELS.countLabels,
      },
    },
  };
}

/** gitlab.com: the public event feed, read without any token (public events only). */
export const gitlabLookupAdapter: LookupAdapter = {
  provider: gl.LOOKUP_PROVIDER.provider,
  instance: gl.LOOKUP_PROVIDER.instance,
  minYear: gl.LOOKUP_MIN_YEAR,
  tokenName: null,
  canonicalLogin: gl.canonicalLogin,
  async fetchPublic(a) {
    // Never the instance's or anyone's token: GitLab then shows only what an anonymous visitor sees.
    return fromGitlab(await gl.fetchPublicEvents({ http: a.http, token: null, login: a.login, year: a.year, now: a.now, signal: a.signal, isBlocked: a.isBlocked }));
  },
  async fetchOwn(a) {
    return fromGitlab(
      await gl.fetchPublicEvents({ http: a.http, token: a.token, allowedScopes: gl.OWN_TOKEN_SCOPES, login: a.login, year: a.year, now: a.now, signal: a.signal }),
    );
  },
  fetchLoginById: (a) => gl.fetchLoginById(a),
};

/** Every lookup lane this server knows, in display order (the first is the default lane). */
export const LOOKUP_ADAPTERS: readonly LookupAdapter[] = [githubLookupAdapter, gitlabLookupAdapter];

/** The adapter of `provider`, or undefined. */
export function lookupAdapter(provider: string): LookupAdapter | undefined {
  return LOOKUP_ADAPTERS.find((a) => a.provider === provider);
}
