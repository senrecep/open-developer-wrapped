#!/usr/bin/env node
// S1: with a read:user-scoped token, does the viewer's contributionsCollection return restrictedContributionsCount
// and the owner's own private-repo breakdowns? Read-only (one GraphQL query). Needs ODW_SPIKE_GITHUB_TOKEN.
// Usage: node scripts/spikes/s1-github-own-private/run.mjs --scenario a-personal-private [--show-names]
import { emit, github, lastYear, parseArgs, requireEnv, tokenKind } from "../lib/common.mjs";

const { flags } = parseArgs();
const { value: token } = requireEnv("ODW_SPIKE_GITHUB_TOKEN");
const scenario = typeof flags.scenario === "string" ? flags.scenario : "unlabelled";
const showNames = flags["show-names"] === true;
const { from, to } = lastYear();

const QUERY = `query s1($from: DateTime!, $to: DateTime!) {
  viewer {
    login
    privateRepos: repositories(privacy: PRIVATE, first: 1) { totalCount }
    contributionsCollection(from: $from, to: $to) {
      restrictedContributionsCount
      hasAnyRestrictedContributions
      totalCommitContributions
      contributionCalendar { totalContributions }
      commitContributionsByRepository(maxRepositories: 100) {
        repository { nameWithOwner isPrivate owner { login } }
        contributions { totalCount }
      }
    }
  }
  rateLimit { cost remaining resetAt }
}`;

const res = await github(QUERY, { from, to }, token);
const viewer = res.json?.data?.viewer;
const cc = viewer?.contributionsCollection;
const breakdown = cc?.commitContributionsByRepository ?? [];
const priv = breakdown.filter((b) => b.repository.isPrivate);
const byOwner = {};
for (const b of breakdown) {
  const key = showNames ? b.repository.owner.login : "owner-hidden";
  byOwner[key] ??= { private: 0, public: 0 };
  byOwner[key][b.repository.isPrivate ? "private" : "public"] += 1;
}

const result = {
  scenario,
  window: { from, to },
  token: { kind: tokenKind(token), scopesHeader: res.headers["x-oauth-scopes"] ?? null, expiryHeader: res.headers["github-authentication-token-expiration"] ?? null },
  http: { status: res.status, ms: res.ms, errors: res.json?.errors?.map((e) => e.message) ?? null },
  rateLimit: res.json?.data?.rateLimit ?? null,
  observed: viewer ? {
    ownPrivateRepoCount: viewer.privateRepos.totalCount,
    restrictedContributionsCount: cc?.restrictedContributionsCount ?? null,
    hasAnyRestrictedContributions: cc?.hasAnyRestrictedContributions ?? null,
    totalCommitContributions: cc?.totalCommitContributions ?? null,
    calendarTotal: cc?.contributionCalendar?.totalContributions ?? null,
    commitBreakdownRepos: breakdown.length,
    privateReposInBreakdown: priv.length,
    privateRepoNames: showNames ? priv.map((b) => b.repository.nameWithOwner) : undefined,
    byOwner,
  } : null,
  // Heuristic only; the owner judges each matrix row (plan §11 S1: a, b, c, d-active-sso, d-no-sso, app-user-token).
  verdictHint: !viewer ? "ERROR" : priv.length > 0 || (cc?.restrictedContributionsCount ?? 0) > 0 ? "private data visible" : "no private data visible (check the account really has private activity)",
};
emit(import.meta.url, "S1", result);
