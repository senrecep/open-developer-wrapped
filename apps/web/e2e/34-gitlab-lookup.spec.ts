import AxeBuilder from "@axe-core/playwright";
import type { Page, Request, Route } from "@playwright/test";
import {
  GL_LANES,
  GL_LOGIN,
  GL_PROVIDER,
  GL_PROVIDER_NAME,
  GL_RETENTION,
  GL_YEAR,
  gitlabReport,
  injectGitlabSignInMarker,
  injectLanesMarker,
} from "./fixtures/gitlab-lookup";
import { expect, test } from "./mock-api";

// The GitLab lane of the public lookup (P3, ODW_GITLAB_LOOKUP) and GitLab sign-in as a browser sees them. The e2e server
// runs with both off, so each test adds the markers the server would add and answers /api itself: nothing reaches a
// provider. The report is counted from public events: every figure is labelled approximate, a cut-short feed reads
// "at least", a year past the event retention says "No data", never 0, and nothing is ranked.

test.use({ storageState: { cookies: [], origins: [] } });

type Answer = { status: number; body: unknown };

async function routeLookup(page: Page, ...answers: Answer[]): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(
    (url) => url.pathname.startsWith("/api/lookup/"),
    (route: Route) => {
      seen.push(route.request());
      const a = answers[Math.min(seen.length - 1, answers.length - 1)] as Answer;
      return route.fulfill({ status: a.status, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(a.body) });
    },
  );
  return seen;
}

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

const NO_RANK = /percentile|ranked #?\d|top \d+ ?%|better than \d/i;

test("with one lane on the marker there is no provider choice and no GitLab page", async ({ page }) => {
  await injectLanesMarker(page);
  const seen = await routeLookup(page, { status: 200, body: { stale: false, report: gitlabReport() } });
  await page.goto("/lookup");
  await expect(page.getByLabel("Code host")).toHaveCount(0);
  await expect(page.getByLabel(`${GL_PROVIDER_NAME} username`)).toHaveCount(0);
  await page.goto(`/lookup/${GL_PROVIDER}/${GL_LOGIN}`);
  await expect(page.locator('[data-lookup-state="not_found"]')).toBeVisible();
  expect(seen).toHaveLength(0);
});

test("form to report: the provider comes from the marker, the username follows GitLab's rules, every figure is approximate", async ({ page }) => {
  await injectLanesMarker(page, GL_LANES);
  const seen = await routeLookup(page, { status: 200, body: { stale: false, report: gitlabReport() } });
  await page.goto("/lookup");
  const host = page.getByLabel("Code host");
  await expect(host).toBeVisible();
  await expect(host.locator("option")).toHaveText(["GitHub", GL_PROVIDER_NAME]);
  await host.selectOption(GL_PROVIDER);
  const username = page.getByLabel(`${GL_PROVIDER_NAME} username`);
  await expect(username).toBeVisible();
  // GitLab offers no year before 2012.
  await expect(page.getByLabel("Year").locator("option").last()).toHaveText("2012");
  await audit(page);

  // A malformed name never leaves the page; the message names GitLab's rule.
  await username.fill("example..user");
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.getByRole("alert")).toContainText("underscores, dots and hyphens");
  expect(seen).toHaveLength(0);

  await username.fill("@Example.User");
  await page.getByLabel("Year").selectOption(String(GL_YEAR));
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page).toHaveURL(`/lookup/${GL_PROVIDER}/${GL_LOGIN}?year=${GL_YEAR}`);
  await expect(page.locator('[data-lookup-state="ok"]')).toBeVisible();
  expect(seen).toHaveLength(1);
  const url = new URL((seen[0] as Request).url());
  expect(url.pathname + url.search).toBe(`/api/lookup/${GL_PROVIDER}/${GL_LOGIN}?year=${GL_YEAR}`);
  expect(await (seen[0] as Request).headerValue("cookie")).toBeNull();

  const report = gitlabReport();
  await expect(page.locator('[data-lookup-basis="events"][data-lookup-state="ok"]')).toBeVisible();
  await expect(page.locator(".public-lede")).toHaveText(`About ${report.contributions.total} public events in ${GL_YEAR} (approximate)`);
  await expect(page.getByText("Fast report · public events", { exact: true })).toBeVisible();
  await expect(page.getByText(/Every figure is approximate/)).toBeVisible();
  const readings = page.locator(".reading");
  for (const label of ["Pushed commits", "Merge requests opened", "Approvals", "Issues opened"]) {
    await expect(readings.filter({ hasText: label })).toContainText("approximate");
  }
  await expect(readings.filter({ hasText: "Approvals" })).toHaveAttribute("data-state", "zero");
  await expect(readings.filter({ hasText: "Pushed commits" })).toHaveAttribute("data-state", "value");
  // No private count and no repository list: the feed has neither, so neither is drawn (never as 0).
  await expect(readings.filter({ hasText: "Private contributions" })).toHaveCount(0);
  await expect(page.getByRole("table", { name: /repositories/i })).toHaveCount(0);
  await expect(page.getByRole("table", { name: "Public events by month" }).locator("tbody tr")).toHaveCount(12);
  for (const label of ["Private contributions", "Repositories with the most commits", "Commit streaks"]) {
    await expect(page.locator(".lookup-unavailable li").filter({ hasText: label })).toBeVisible();
  }
  await expect(page.locator("[data-lookup-partial]")).toHaveCount(0);
  await expect(page.locator("[data-lookup-coverage]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(NO_RANK);
  await expect(page.getByRole("link", { name: `Profile on ${GL_PROVIDER_NAME}` })).toHaveAttribute("rel", "noopener noreferrer nofollow");
  await audit(page);
});

test("a cut-short feed reads as a lower bound and says where retention starts", async ({ page }) => {
  await injectLanesMarker(page, GL_LANES);
  const report = gitlabReport({ basis: { partial: true, coverageStart: "2025-03-02" } });
  await routeLookup(page, { status: 200, body: { stale: false, report } });
  await page.goto(`/lookup/${GL_PROVIDER}/${GL_LOGIN}?year=${GL_YEAR}`);
  await expect(page.locator(".public-lede")).toHaveText(`At least ${report.contributions.total} public events in ${GL_YEAR} (approximate)`);
  await expect(page.locator("[data-lookup-partial]")).toContainText("every figure is a lower bound");
  await expect(page.locator("[data-lookup-coverage]")).toHaveText(`Events before March 2, 2025 are not kept any more (${GL_RETENTION}); the report starts there.`);
  await expect(page.locator(".reading").filter({ hasText: "Pushed commits" })).toHaveAttribute("data-state", "partial");
  await audit(page);
});

test("a year past GitLab's event retention says No data, never zero", async ({ page }) => {
  await injectLanesMarker(page, GL_LANES);
  await routeLookup(page, { status: 200, body: { stale: false, report: gitlabReport({ year: 2022, basis: { noData: true } }) } });
  await page.goto(`/lookup/${GL_PROVIDER}/${GL_LOGIN}?year=2022`);
  await expect(page.locator('[data-lookup-nodata="true"]')).toBeVisible();
  await expect(page.locator(".public-lede")).toHaveText(`No data (${GL_RETENTION}) for 2022`);
  await expect(page.locator(".empty-title")).toHaveText(`No data (${GL_RETENTION})`);
  await expect(page.locator(".reading")).toHaveCount(0);
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect(page.locator(".public-lede")).not.toContainText(/(^|\s)0(\s|$)/);
  await expect(page.locator("main, article").first()).not.toContainText(/\b0 (public )?events\b/);
  await audit(page);
});

test("a GitLab username GitHub would refuse is valid on the GitLab lane only", async ({ page }) => {
  await injectLanesMarker(page, GL_LANES);
  const seen = await routeLookup(page, { status: 200, body: { stale: false, report: gitlabReport() } });
  await page.goto(`/lookup/${GL_LANES[0]}/${GL_LOGIN}`);
  await expect(page.locator('[data-lookup-state="invalid"]')).toBeVisible();
  expect(seen).toHaveLength(0);
  await page.goto(`/lookup/${GL_PROVIDER}/${GL_LOGIN}?year=2011`);
  await expect(page.locator('[data-lookup-state="invalid"]')).toBeVisible();
  expect(seen).toHaveLength(0);
});

test("GitLab sign-in: the button comes from the server marker and starts the mocked OAuth round trip", async ({ page }) => {
  await injectGitlabSignInMarker(page);
  const social: Request[] = [];
  await page.route("**/api/auth/sign-in/social", (route) => {
    social.push(route.request());
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ url: "/login?signed=1", redirect: true }) });
  });
  await page.goto("/login");
  const button = page.getByRole("button", { name: `Sign in with ${GL_PROVIDER_NAME}` });
  await expect(button).toBeVisible();
  await audit(page);
  await button.click();
  await expect(page).toHaveURL(/signed=1/);
  expect(social).toHaveLength(1);
  expect(JSON.parse(social[0]?.postData() ?? "{}")).toEqual({ provider: GL_PROVIDER, callbackURL: "/me", errorCallbackURL: "/login" });
});
