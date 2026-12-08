#!/usr/bin/env node
// S6: cold GitHub report timing and rateLimit cost for N accounts: one big query vs split queries, maxRepositories:100.
// Read-only GraphQL. Needs ODW_SPIKE_GITHUB_PUBLIC_TOKEN (or ODW_SPIKE_GITHUB_TOKEN). Use >= 10 accounts of varying activity.
// Usage: node scripts/spikes/s6-github-cold-report/run.mjs octocat a b c ...
import { emit, github, lastYear, parseArgs, readTargets, requireEnv, tokenKind } from "../lib/common.mjs";

const args = parseArgs();
const targets = readTargets(import.meta.url, args);
const { value: token } = requireEnv("ODW_SPIKE_GITHUB_PUBLIC_TOKEN", "ODW_SPIKE_GITHUB_TOKEN");
const { from, to } = lastYear();
const REPOS = "repository { nameWithOwner isPrivate } contributions { totalCount }";
const COST = "rateLimit { cost remaining }";

const PROFILE = "login createdAt followers { totalCount } repositories(first: 100, ownerAffiliations: OWNER, orderBy: {field: PUSHED_AT, direction: DESC}) { totalCount nodes { nameWithOwner isPrivate stargazerCount primaryLanguage { name } } }";
const CAL = "contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } } restrictedContributionsCount";
const COMMITS = `totalCommitContributions commitContributionsByRepository(maxRepositories: 100) { ${REPOS} }`;
const PRS = `totalPullRequestContributions pullRequestContributionsByRepository(maxRepositories: 100) { ${REPOS} }`;
const ISSUES = `totalIssueContributions issueContributionsByRepository(maxRepositories: 100) { ${REPOS} }`;
const REVIEWS = `totalPullRequestReviewContributions pullRequestReviewContributionsByRepository(maxRepositories: 100) { ${REPOS} }`;

const wrap = (body, cc) => `query($login: String!, $from: DateTime!, $to: DateTime!) { user(login: $login) { ${body} ${cc ? `contributionsCollection(from: $from, to: $to) { ${cc} }` : ""} } ${COST} }`;
const BIG = wrap(PROFILE, `${CAL} ${COMMITS} ${PRS} ${ISSUES} ${REVIEWS}`);
const SPLIT = [
  ["profile", wrap(PROFILE, "")],
  ["calendar+commits", wrap("login", `${CAL} ${COMMITS}`)],
  ["prs+issues+reviews", wrap("login", `${PRS} ${ISSUES} ${REVIEWS}`)],
];

async function run(login, label, query) {
  const r = await github(query, { login, from, to }, token);
  const cc = r.json?.data?.user?.contributionsCollection;
  const maxLen = cc ? Math.max(...["commit", "pullRequest", "issue", "pullRequestReview"].map((k) => cc[`${k}ContributionsByRepository`]?.length ?? 0)) : 0;
  return { label, status: r.status, ms: r.ms, cost: r.json?.data?.rateLimit?.cost ?? null, errors: r.json?.errors?.map((e) => e.message) ?? null, maxRepoEntries: maxLen };
}

const rows = [];
for (const login of targets) {
  const big = await run(login, "big", BIG);
  const parts = [];
  for (const [label, q] of SPLIT) parts.push(await run(login, label, q));
  const splitMs = parts.reduce((a, p) => a + p.ms, 0);
  const splitCost = parts.every((p) => p.cost !== null) ? parts.reduce((a, p) => a + p.cost, 0) : null;
  rows.push({
    account: login,
    big,
    split: { parts, totalMsSequential: splitMs, totalCost: splitCost },
    hitMaxRepositories100: Math.max(big.maxRepoEntries, ...parts.map((p) => p.maxRepoEntries)) >= 100,
  });
}

// Per-account table: account index (not login) to keep the shareable table neutral.
const lines = ["| # | big ms | big cost | split ms (seq) | split cost | repo cap 100 hit |", "|---|---|---|---|---|---|"];
rows.forEach((r, i) => lines.push(`| ${i + 1} | ${r.big.ms} | ${r.big.cost ?? "n/a"} | ${r.split.totalMsSequential} | ${r.split.totalCost ?? "n/a"} | ${r.hitMaxRepositories100} |`));
const table = lines.join("\n");
console.error(table);

const maxMs = Math.max(...rows.flatMap((r) => [r.big.ms, r.split.totalMsSequential]));
const bestCosts = rows.map((r) => Math.min(r.big.cost ?? Infinity, r.split.totalCost ?? Infinity));
emit(import.meta.url, "S6", {
  token: { kind: tokenKind(token) },
  accounts: rows.length,
  note: rows.length < 10 ? "Plan requires >= 10 real accounts; this run is below that and cannot pass S6." : undefined,
  rows,
  table,
  // Plan go criteria: no measurement over 10 s, cost per report <= 20 points. Cold = first query, no ETag/cache; GitHub-side caching may still apply.
  checks: { maxDurationMs: maxMs, under10s: maxMs <= 10_000, worstBestCost: Math.max(...bestCosts), costAtMost20: Math.max(...bestCosts) <= 20 },
});
