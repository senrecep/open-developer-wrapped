// The Bitbucket Cloud own-token lane (P4, ODW_BITBUCKET_LOOKUP=on). Bitbucket has no public contribution calendar,
// event feed or activity search, so the lane has no lookup by username: `fetchPublic` answers not_found without any
// request, the lane is never listed in the lookup marker or the CLI's lanes (LOOKUP_ADAPTERS), and its only report is
// the signed-in user's own, counted repository by repository with their own read-only token. Loaded (dynamically, in
// bootstrap.ts) only with the flag on.
import * as bb from '@odw/provider-bitbucket';
import type { AdapterResult, LookupAdapter } from './adapters.js';

/** Wall time of one own-token report through the service (the provider's own budget plus margin for the gate). */
export const BITBUCKET_PROVIDER_TIMEOUT_MS = bb.LOOKUP_TIME_BUDGET_MS + 30_000;

function fromBitbucket(r: bb.OwnActivityResult): AdapterResult {
  if (r.kind === 'rate_limited') return { kind: 'rate_limited', retryAfterSeconds: r.retryAfterSeconds, budget: null };
  if (r.kind !== 'ok') return r;
  const a = r.aggregate;
  return {
    kind: 'ok',
    externalId: r.externalId,
    login: r.login,
    budget: null,
    partial: a.coverage.partial,
    source: {
      provider: bb.LOOKUP_PROVIDER.provider,
      instance: bb.LOOKUP_PROVIDER.instance,
      providerName: bb.LOOKUP_LABELS.providerName,
      externalId: r.externalId,
      login: r.login,
      profileUrl: r.profileUrl,
      year: a.year,
      from: a.from,
      to: a.to,
      // The counted commits by day (a lower bound, like the commit total): active days, the longest run and commits by
      // month come from it. It is not a contribution calendar (Bitbucket has none): `contribution_calendar` stays
      // listed as not available and the page draws no calendar.
      calendar: a.calendar,
      calendarLabel: bb.LOOKUP_LABELS.calendarLabel,
      calendarCaveat: bb.LOOKUP_LABELS.calendarCaveat,
      // Reviews and issues are not counted and there is no private-contribution count: all three are listed as not
      // available by the view model's repository basis (the zeros below are never shown).
      totals: { commits: a.totals.commits, pullRequests: a.totals.pullRequests, reviews: 0, issues: 0, restricted: null, repositoriesWithCommits: a.totals.repositoriesWithCommits },
      // The repositories read with commits counted in them: lower bounds like the commit total, even when every
      // repository was read (`commitsLowerBound`), so always marked as such.
      topRepositories: a.repositories.map((r) => ({ nameWithOwner: r.fullName, commits: r.commits, language: null })),
      repositoriesTruncated: true,
      repoCoverage: {
        kind: 'repos',
        partial: a.coverage.partial,
        repositoriesRead: a.coverage.repositoriesRead,
        repositoriesTotal: a.coverage.repositoriesTotal,
        commitsLowerBound: true,
        countLabels: {
          commits: [bb.LOOKUP_LABELS.countLabels.commits[0], bb.LOOKUP_LABELS.countLabels.commits[1]],
          pullRequests: [bb.LOOKUP_LABELS.countLabels.pullRequests[0], bb.LOOKUP_LABELS.countLabels.pullRequests[1]],
        },
      },
    },
  };
}

/** bitbucket.org, own token only. Subjects are keyed by the account UUID, which a rename never changes. */
export const bitbucketLookupAdapter: LookupAdapter = {
  provider: bb.LOOKUP_PROVIDER.provider,
  instance: bb.LOOKUP_PROVIDER.instance,
  minYear: bb.LOOKUP_MIN_YEAR,
  tokenName: null,
  ownOnly: true,
  canonicalLogin: (raw) => {
    const t = raw.trim().toLowerCase();
    return /^[a-z0-9_][a-z0-9_.-]{0,38}$/.test(t) ? t : null;
  },
  canonicalExternalId: (raw) => bb.canonicalAccountUuid(raw),
  // No username lookup: nothing is sent.
  fetchPublic: async () => ({ kind: 'not_found', budget: null }),
  // The token's own account, whatever `login` says: the service then checks its UUID against the claim's.
  fetchOwn: async (a) => fromBitbucket(await bb.fetchOwnActivity({ http: a.http, token: a.token, allowedScopes: bb.OWN_TOKEN_SCOPES, year: a.year, now: a.now, signal: a.signal })),
  fetchLoginById: (a) => bb.fetchLoginById(a),
};
