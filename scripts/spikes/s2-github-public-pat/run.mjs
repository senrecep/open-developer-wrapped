#!/usr/bin/env node
// S2: (1) unauthenticated GraphQL must be rejected (expect 401); (2) a public-read-only fine-grained PAT reads another
// user's public contributionsCollection; (3) no private repo shows up (isPrivate filter). Read-only.
// Needs ODW_SPIKE_GITHUB_PUBLIC_TOKEN (fine-grained PAT, "Public repositories (read-only)", no org membership).
// Usage: node scripts/spikes/s2-github-public-pat/run.mjs octocat other-user
import { emit, github, lastYear, parseArgs, readTargets, requireEnv, tokenKind } from "../lib/common.mjs";

const args = parseArgs();
const targets = readTargets(import.meta.url, args);
const { value: token } = requireEnv("ODW_SPIKE_GITHUB_PUBLIC_TOKEN");
const { from, to } = lastYear();

const QUERY = `query s2($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      restrictedContributionsCount
      hasAnyRestrictedContributions
      contributionCalendar { totalContributions }
      commitContributionsByRepository(maxRepositories: 100) { repository { isPrivate } contributions { totalCount } }
      pullRequestContributionsByRepository(maxRepositories: 100) { repository { isPrivate } contributions { totalCount } }
      issueContributionsByRepository(maxRepositories: 100) { repository { isPrivate } contributions { totalCount } }
      pullRequestReviewContributionsByRepository(maxRepositories: 100) { repository { isPrivate } contributions { totalCount } }
    }
  }
  rateLimit { cost remaining }
}`;

const unauth = await github("query { viewer { login } }", {}, null);
const perTarget = [];
for (const login of targets) {
  const res = await github(QUERY, { login, from, to }, token);
  const cc = res.json?.data?.user?.contributionsCollection;
  const all = cc ? [cc.commitContributionsByRepository, cc.pullRequestContributionsByRepository, cc.issueContributionsByRepository, cc.pullRequestReviewContributionsByRepository].flat() : [];
  perTarget.push({
    target: login,
    status: res.status,
    ms: res.ms,
    errors: res.json?.errors?.map((e) => e.message) ?? null,
    calendarTotal: cc?.contributionCalendar?.totalContributions ?? null,
    restrictedContributionsCount: cc?.restrictedContributionsCount ?? null,
    breakdownEntries: all.length,
    privateEntries: all.filter((e) => e.repository.isPrivate).length, // pass criterion: 0
    rateLimitCost: res.json?.data?.rateLimit?.cost ?? null,
  });
}

const unauthRejected = unauth.status === 401;
const readable = perTarget.every((t) => t.status === 200 && t.calendarTotal !== null);
const noPrivate = perTarget.every((t) => t.privateEntries === 0);
emit(import.meta.url, "S2", {
  token: { kind: tokenKind(token) },
  unauthenticated: { status: unauth.status, expected: 401, ok: unauthRejected, headers: unauth.headers },
  perTarget,
  checks: { unauthRejected, publicPatReadsOthers: readable, noPrivateRepoEntries: noPrivate },
  verdictHint: unauthRejected && readable && noPrivate ? "PASS" : "FAIL or inconclusive (read details)",
});
