import AxeBuilder from "@axe-core/playwright";
import type { Page, Request, Route } from "@playwright/test";
import {
  BB_LOGIN,
  BB_PROVIDER,
  BB_PROVIDER_NAME,
  BB_YEAR,
  bitbucketReport,
  injectBitbucketSignInMarker,
  LOOKUP_LANES_WITH_BB_ON,
} from "./fixtures/bitbucket-lookup";
import { injectLanesMarker } from "./fixtures/gitlab-lookup";
import { expect, test } from "./mock-api";

// The Bitbucket own-token lane (P4, ODW_BITBUCKET_LOOKUP) as a browser sees it. The e2e server runs with it off, so each
// test adds the markers the server would add and answers /api itself: nothing reaches a provider. Bitbucket has no
// lookup by username: the signed-in user generates their own report on /me, in the background (POST answers 202 and a
// job id, the page polls the job), and every figure of it carries the "partial: N/M repos" coverage badge.

test.use({ storageState: { cookies: [], origins: [] } });

type Json = { status?: number; body: unknown };
/** Like the server, a 429 carries its wait in `Retry-After` as well as in the body. */
const retryAfter = (body: unknown): Record<string, string> => {
  const s = (body as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
  return typeof s === "number" ? { "retry-after": String(s) } : {};
};
const json = (route: Route, a: Json) =>
  route.fulfill({ status: a.status ?? 200, contentType: "application/json", headers: { "cache-control": "no-store", ...retryAfter(a.body) }, body: JSON.stringify(a.body) });

/** Answers one API path (exact) with `answers` in order (the last one repeats) and records each request. */
async function routeApi(page: Page, method: string, path: string, ...answers: Json[]): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(
    (url) => url.pathname === path,
    (route) => {
      if (route.request().method() !== method) return route.fallback();
      seen.push(route.request());
      return json(route, answers[Math.min(seen.length - 1, answers.length - 1)] as Json);
    },
  );
  return seen;
}

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

/** The one reading whose label is exactly `label`. */
const reading = (page: Page, label: string) => page.locator(".reading").filter({ has: page.locator(".reading-label").getByText(label, { exact: true }) });

const NO_RANK = /percentile|ranked #?\d|top \d+ ?%|better than \d/i;
const YEARS = { min: 2008, max: BB_YEAR };
// A Bitbucket-only account: no sign-in account of a lookup provider (`linked: false`), an own-token lane to generate.
const OWN_UNCLAIMED = { linked: false, claim: null, reports: [], lookupBlock: null, years: YEARS, ownLane: { generate: true } };
const ownCopy = { year: BB_YEAR, source: "own_token", fetchedAt: "2026-06-01T10:00:00.000Z", publication: null };
const OWN_CLAIMED = { ...OWN_UNCLAIMED, claim: { login: BB_LOGIN, createdAt: "2026-06-01T10:00:00.000Z" }, reports: [{ ...ownCopy, generate: true }] };
const JOB = "AbCdEfGhIjKlMnOpQrStUv";

test("sign-in: the Bitbucket button comes from the server marker and starts the mocked OAuth round trip", async ({ page }) => {
  await injectBitbucketSignInMarker(page);
  const social = await routeApi(page, "POST", "/api/auth/sign-in/social", { body: { url: "/login?signed=1", redirect: true } });
  await page.goto("/login");
  const button = page.getByRole("button", { name: `Sign in with ${BB_PROVIDER_NAME}` });
  await expect(button).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
  await audit(page);
  await button.click();
  await expect(page).toHaveURL(/signed=1/);
  expect(social).toHaveLength(1);
  expect(JSON.parse(social[0]?.postData() ?? "{}")).toEqual({ provider: BB_PROVIDER, callbackURL: "/me", errorCallbackURL: "/login" });
});

test("no Bitbucket username option: the lookup offers only the lanes on its marker, and a Bitbucket path is not a page", async ({ page }) => {
  await injectLanesMarker(page, LOOKUP_LANES_WITH_BB_ON);
  const seen: Request[] = [];
  await page.route(
    (url) => url.pathname.startsWith("/api/lookup/"),
    (route) => {
      seen.push(route.request());
      return json(route, { status: 404, body: { error: "not_found" } });
    },
  );
  await page.goto("/lookup");
  const host = page.getByLabel("Code host");
  await expect(host).toBeVisible();
  await expect(host.locator("option")).toHaveText(["GitHub", "GitLab"]);
  await expect(page.getByLabel(`${BB_PROVIDER_NAME} username`)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(BB_PROVIDER_NAME);
  await page.goto(`/lookup/${BB_PROVIDER}/${BB_LOGIN}`);
  await expect(page.locator('[data-lookup-state="not_found"]')).toBeVisible();
  expect(seen).toHaveLength(0);
});

test("/me: generate runs in the background (202, then polling) and the private report carries partial badges", async ({ page }) => {
  await injectBitbucketSignInMarker(page);
  const state = await routeApi(page, "GET", "/api/me/claim", { body: OWN_UNCLAIMED }, { body: OWN_CLAIMED });
  const generate = await routeApi(page, "POST", `/api/me/report/${BB_YEAR}/generate`, { status: 202, body: { jobId: JOB } });
  const report = bitbucketReport({ partial: true });
  const polls = await routeApi(
    page,
    "GET",
    `/api/me/report-jobs/${JOB}`,
    { body: { status: "running", year: BB_YEAR } },
    { body: { status: "running", year: BB_YEAR } },
    { body: { status: "done", ...ownCopy, report } },
  );
  const claim = await routeApi(page, "POST", "/api/me/claim", { body: { claimed: true, copied: 0 } });
  const refresh = await routeApi(page, "POST", `/api/me/report/${BB_YEAR}/refresh`, { body: {} });
  await routeApi(page, "GET", `/api/me/report/${BB_YEAR}`, { body: { ...ownCopy, report } });

  await page.goto("/me");
  const section = page.locator("[data-me-generate]");
  await expect(section).toBeVisible();
  await expect(section).toContainText("there is no lookup by username");
  // No claim from the public lookup and no lookup opt-out: Bitbucket has no public lookup.
  await expect(page.getByRole("button", { name: "Claim my report" })).toHaveCount(0);
  await expect(page.getByText(/no sign-in account of the lookup provider/)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Public lookup of your account" })).toHaveCount(0);
  await expect(section.getByLabel("Year")).toHaveValue(String(BB_YEAR));
  await audit(page);

  await section.getByRole("button", { name: "Generate report" }).click();
  await expect(page.getByRole("status").filter({ hasText: `Your ${BB_YEAR} report is ready` })).toBeVisible({ timeout: 15_000 });
  expect(generate).toHaveLength(1);
  expect(JSON.parse(generate[0]?.postData() ?? "null")).toEqual({});
  expect(polls.length).toBeGreaterThanOrEqual(3);
  for (const p of polls) expect(p.method()).toBe("GET");
  expect(state.length).toBeGreaterThanOrEqual(2);
  expect(claim).toHaveLength(0);

  const item = page.locator(`[data-year="${BB_YEAR}"]`);
  await expect(item).toContainText("Refreshed with your own sign-in");
  await expect(item).toContainText("cannot be published");
  // An own-token copy is never published, and its lane is generated again, never refreshed from the public lookup.
  await expect(item.getByRole("button", { name: "Publish" })).toHaveCount(0);
  await expect(item.getByRole("button", { name: "Refresh" })).toHaveCount(0);
  await expect(item.getByRole("button", { name: "Generate again" })).toBeVisible();
  expect(refresh).toHaveLength(0);

  await item.getByRole("link", { name: "View" }).click();
  await expect(page).toHaveURL(`/me/report/${BB_YEAR}`);
  const article = page.locator('[data-lookup-basis="repos"][data-lookup-state="ok"]');
  await expect(article).toBeVisible();
  await expect(article).toHaveAttribute("data-lookup-partial-repos", "true");
  await expect(page.locator(".public-lede")).toHaveText(`At least ${report.providerCounts.commits.value} commits in ${BB_YEAR}`);
  await expect(page.locator("[data-lookup-partial]")).toContainText("Read 20 of 25 repositories");
  const readings = page.locator(".reading");
  await expect(readings).toHaveCount(4);
  for (const label of ["Commits", "Pull requests opened", "Active days", "Longest run of active days"]) {
    await expect(reading(page, label).locator("[data-lookup-coverage-badge]")).toHaveText("partial: 20/25 repos");
    await expect(reading(page, label)).toHaveAttribute("data-state", "partial");
  }
  await expect(reading(page, "Commits")).toContainText("at least");
  await expect(page.getByRole("table", { name: "Commits by month (partial: 20/25 repos)" }).locator("tbody tr")).toHaveCount(12);
  await expect(page.getByRole("table", { name: "Repositories read (partial: 20/25 repos)" }).locator("tbody tr")).toHaveCount(20);
  // Active days and the longest run come from the counted commits: never 0 beside a non-zero commit count.
  expect(report.contributions.activeDays).toBeGreaterThan(0);
  await expect(reading(page, "Active days")).toContainText(String(report.contributions.activeDays));
  await expect(reading(page, "Longest run of active days")).toContainText(String(report.contributions.longestStreak));
  // No contribution calendar, no reviews or issues (listed as not counted, never 0), no private count, no rank.
  await expect(page.getByRole("heading", { name: "Contribution calendar" })).toHaveCount(0);
  for (const label of ["Contribution calendar", "Reviews", "Issues"]) {
    await expect(page.locator(".lookup-unavailable li").filter({ hasText: label })).toBeVisible();
  }
  await expect(readings.filter({ hasText: "Reviews" })).toHaveCount(0);
  await expect(readings.filter({ hasText: "Private contributions" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(NO_RANK);
  await expect(page.getByText(/cannot be published/)).toBeVisible();
  await audit(page);
});

test("/me: a Bitbucket-only claim (server says not linked) offers no lookup opt-out", async ({ page }) => {
  await injectBitbucketSignInMarker(page);
  await routeApi(page, "GET", "/api/me/claim", { body: { ...OWN_CLAIMED, linked: false } });
  await page.goto("/me");
  await expect(page.locator(`[data-year="${BB_YEAR}"]`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Public lookup of your account" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove me from the public lookup" })).toHaveCount(0);
});

test("/me: a user with GitHub and Bitbucket keeps the lookup opt-out even when every row is a Bitbucket copy", async ({ page }) => {
  await injectBitbucketSignInMarker(page);
  await routeApi(page, "GET", "/api/me/claim", { body: { ...OWN_CLAIMED, linked: true } });
  await page.goto("/me");
  await expect(page.locator(`[data-year="${BB_YEAR}"]`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Public lookup of your account" })).toBeVisible();
});

test("/me: a complete read shows N/N repos; a failed job says what to do and nothing is stored", async ({ page }) => {
  await injectBitbucketSignInMarker(page);
  await routeApi(page, "GET", "/api/me/claim", { body: OWN_UNCLAIMED });
  // The second start is refused: another year of the same account is being generated (one at a time per account).
  const generate = await routeApi(
    page,
    "POST",
    `/api/me/report/${BB_YEAR}/generate`,
    { status: 202, body: { jobId: JOB } },
    { status: 429, body: { error: "rate_limited", retryAfterSeconds: 5 } },
  );
  const polls = await routeApi(page, "GET", `/api/me/report-jobs/${JOB}`, { body: { status: "failed", year: BB_YEAR, error: "sign_in_again" } });
  await page.goto("/me");
  await page.getByRole("button", { name: "Generate report" }).click();
  await expect(page.getByRole("alert")).toContainText("Sign out and sign in again");
  expect(polls).toHaveLength(1);
  await expect(page.locator(`[data-year="${BB_YEAR}"]`)).toHaveCount(0);

  await page.getByRole("button", { name: "Generate report" }).click();
  await expect(page.getByRole("alert")).toContainText("Wait 5 seconds");
  expect(generate).toHaveLength(2);
  expect(polls).toHaveLength(1);

  const report = bitbucketReport();
  await routeApi(page, "GET", `/api/me/report/${BB_YEAR}`, { body: { ...ownCopy, report } });
  await page.goto(`/me/report/${BB_YEAR}`);
  await expect(page.locator('article[data-lookup-basis="repos"]')).toHaveAttribute("data-lookup-partial-repos", "false");
  await expect(page.locator("[data-lookup-partial]")).toHaveCount(0);
  await expect(page.locator("[data-lookup-coverage]")).toContainText(`Read all 2 repositories with activity in ${BB_YEAR}.`);
  const readings = page.locator(".reading");
  await expect(readings.locator("[data-lookup-coverage-badge]")).toHaveText(["2/2 repos", "2/2 repos", "2/2 repos", "2/2 repos"]);
  await expect(reading(page, "Pull requests opened")).toHaveAttribute("data-state", "value");
  // Commits stay a lower bound even when every repository was read.
  await expect(reading(page, "Commits")).toHaveAttribute("data-state", "partial");
  await audit(page);
});

test("/me: a job the page started that the server no longer knows (404) stops polling and says to start again", async ({ page }) => {
  await injectBitbucketSignInMarker(page);
  await routeApi(page, "GET", "/api/me/claim", { body: OWN_UNCLAIMED });
  await routeApi(page, "POST", `/api/me/report/${BB_YEAR}/generate`, { status: 202, body: { jobId: JOB } });
  const polls = await routeApi(page, "GET", `/api/me/report-jobs/${JOB}`, { status: 404, body: { error: "not_found" } });
  await page.goto("/me");
  await page.getByRole("button", { name: "Generate report" }).click();
  await expect(page.getByRole("alert")).toContainText("Start it again", { timeout: 15_000 });
  expect(polls).toHaveLength(1);
});
