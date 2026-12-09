import AxeBuilder from "@axe-core/playwright";
import type { Page, Request } from "@playwright/test";
import {
  DUMMY_TURNSTILE_TOKEN,
  fakeTurnstile,
  injectLookupMarker,
  LOOKUP_LOGIN,
  LOOKUP_PROVIDER,
  LOOKUP_REPORT,
  LOOKUP_SITE_KEY,
  LOOKUP_YEAR,
} from "./fixtures/lookup";
import { expect, test } from "./mock-api";

// The public lookup (ODW_PUBLIC_LOOKUP) as a visitor sees it. The e2e server runs with the flag off, so each test adds
// the marker the server would add and answers /api/lookup itself: no request reaches a provider or Cloudflare.
// Without the marker (the self-host default) the /lookup pages do not exist.

test.use({ storageState: { cookies: [], origins: [] } });

const REPORT_PATH = `/lookup/${LOOKUP_PROVIDER}/${LOOKUP_LOGIN}?year=${LOOKUP_YEAR}`;
const API = `/api/lookup/${LOOKUP_PROVIDER}/${LOOKUP_LOGIN}`;
type Answer = { status: number; body: unknown; headers?: Record<string, string> };

/** Answers /api/lookup/** from `answers` in order (the last one repeats) and records each request. */
async function routeLookup(page: Page, ...answers: Answer[]): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(
    (url) => url.pathname.startsWith("/api/lookup/"),
    (route) => {
      seen.push(route.request());
      const a = answers[Math.min(seen.length - 1, answers.length - 1)] as Answer;
      return route.fulfill({ status: a.status, contentType: "application/json", headers: { "cache-control": "no-store", ...a.headers }, body: JSON.stringify(a.body) });
    },
  );
  return seen;
}

/** Captures beacons to /_e (the e2e server has no sink). */
async function routeBeacons(page: Page): Promise<string[]> {
  const events: string[] = [];
  await page.route("**/_e", (route) => {
    events.push(route.request().postData() ?? "");
    return route.fulfill({ status: 204 });
  });
  return events;
}

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

const OK: Answer = { status: 200, body: { stale: false, report: LOOKUP_REPORT } };

test("without the marker there is no lookup page and no lookup request", async ({ page }) => {
  const seen = await routeLookup(page, OK);
  await page.goto("/lookup");
  await expect(page).not.toHaveURL(/\/lookup/);
  await page.goto(REPORT_PATH);
  await expect(page).not.toHaveURL(/\/lookup/);
  expect(seen).toHaveLength(0);
  await expect(page.locator('meta[name="odw-lookup"]')).toHaveCount(0);
});

test("form to report: the bot check token travels in a header only, the report names its sources honestly", async ({ page }) => {
  await injectLookupMarker(page, { siteKey: LOOKUP_SITE_KEY });
  const turnstile = await fakeTurnstile(page);
  const seen = await routeLookup(page, OK);
  await page.goto("/lookup");
  await expect(page.getByRole("heading", { level: 1, name: "Look up a developer's year" })).toBeVisible();
  await expect(page.getByText("Bot check passed.")).toBeVisible();
  expect(turnstile.renders()).toBe(1);
  await audit(page);

  // A malformed name never leaves the page.
  await page.getByLabel("GitHub username").fill("-bad-");
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.getByRole("alert")).toContainText("Enter a username");
  expect(seen).toHaveLength(0);

  await page.getByLabel("GitHub username").fill("@OctoCat");
  await page.getByLabel("Year").selectOption(String(LOOKUP_YEAR));
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page).toHaveURL(REPORT_PATH);
  await expect(page.getByRole("heading", { level: 1, name: LOOKUP_LOGIN })).toBeVisible();
  expect(seen).toHaveLength(1);
  const req = seen[0] as Request;
  expect(new URL(req.url()).pathname + new URL(req.url()).search).toBe(`${API}?year=${LOOKUP_YEAR}`);
  expect(req.url()).not.toContain(DUMMY_TURNSTILE_TOKEN);
  expect(await req.headerValue("x-turnstile-token")).toBe(DUMMY_TURNSTILE_TOKEN);
  expect(await req.headerValue("cookie")).toBeNull();

  await expect(page.locator(".public-lede")).toHaveText(`${LOOKUP_REPORT.contributions.total} contributions in ${LOOKUP_YEAR}`);
  await expect(page.getByRole("heading", { name: "GitHub's own counts" })).toBeVisible();
  const readings = page.locator(".reading");
  await expect(readings.filter({ hasText: "Reviews" })).toHaveAttribute("data-state", "zero");
  await expect(readings.filter({ hasText: "Private contributions" })).toContainText("count only");
  await expect(page.locator("[data-lookup-partial]")).toHaveText("GitHub listed 2 of 7 repositories with commits; the others are not shown.");
  await expect(page.getByRole("table", { name: "Contributions by month" }).locator("tbody tr")).toHaveCount(12);
  for (const label of ["Commit streaks", "Lines added and removed", "Pull request lifetimes"]) await expect(page.getByRole("listitem").filter({ hasText: label })).toBeVisible();
  await expect(page.getByText("Fast report", { exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/percentile|ranked #?\d|top \d+ ?%|better than \d/i);
  await expect(page.locator("[data-lookup-stale]")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Profile on GitHub" })).toHaveAttribute("rel", "noopener noreferrer nofollow");
  await audit(page);
});

test("a saved copy says so; a reload asks again without a token and gets the cached report", async ({ page }) => {
  await injectLookupMarker(page, { siteKey: LOOKUP_SITE_KEY });
  await fakeTurnstile(page);
  const seen = await routeLookup(page, { status: 200, body: { stale: true, report: LOOKUP_REPORT } });
  await page.goto(REPORT_PATH);
  await expect(page.locator("[data-lookup-stale]")).toContainText("These numbers were read on June 1, 2026");
  expect(await seen[0]?.headerValue("x-turnstile-token")).toBeNull();
});

test("a lookup that needs the bot check shows it, then asks again with the token", async ({ page }) => {
  await injectLookupMarker(page, { siteKey: LOOKUP_SITE_KEY });
  await fakeTurnstile(page);
  const seen = await routeLookup(page, { status: 403, body: { error: "challenge_required" } }, OK);
  await page.goto(REPORT_PATH);
  await expect(page.getByRole("heading", { level: 1, name: LOOKUP_LOGIN })).toBeVisible();
  await expect(page.locator('[data-lookup-state="ok"]')).toBeVisible();
  expect(seen).toHaveLength(2);
  expect(await seen[0]?.headerValue("x-turnstile-token")).toBeNull();
  expect(await seen[1]?.headerValue("x-turnstile-token")).toBe(DUMMY_TURNSTILE_TOKEN);
});

test("a refused bot check is not resubmitted on its own: the visitor clicks to try again", async ({ page }) => {
  await injectLookupMarker(page, { siteKey: LOOKUP_SITE_KEY });
  await fakeTurnstile(page);
  const seen = await routeLookup(page, { status: 403, body: { error: "challenge_required" } }, { status: 403, body: { error: "challenge_failed" } });
  await page.goto(REPORT_PATH);
  await expect(page.locator('[data-lookup-state="challenge_failed"]')).toBeVisible();
  await expect(page.getByRole("heading", { name: "The bot check did not pass" })).toBeVisible();
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeEnabled();
  await page.waitForTimeout(500);
  expect(seen).toHaveLength(2);
  await audit(page);
  await retry.click();
  await expect(page.locator('[data-lookup-state="challenge_failed"]')).toBeVisible();
  await expect(retry).toBeEnabled();
  await page.waitForTimeout(500);
  expect(seen).toHaveLength(3);
  expect(await seen[2]?.headerValue("x-turnstile-token")).toBe(DUMMY_TURNSTILE_TOKEN);
});

test("a network failure offers a retry that loads the report", async ({ page }) => {
  await injectLookupMarker(page);
  let calls = 0;
  await page.route(
    (url) => url.pathname.startsWith("/api/lookup/"),
    (route) => {
      calls += 1;
      if (calls === 1) return route.abort("failed");
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(OK.body) });
    },
  );
  await page.goto(REPORT_PATH);
  await expect(page.locator('[data-lookup-state="network"]')).toBeVisible();
  await audit(page);
  await page.getByRole("button", { name: /try again|retry/i }).click();
  await expect(page.locator('[data-lookup-state="ok"]')).toBeVisible();
  expect(calls).toBe(2);
});

test("not found, organization, too many, paused: each state reads plainly and passes axe", async ({ page }) => {
  await injectLookupMarker(page);
  const cases: Array<{ answer: Answer; state: string; text: RegExp }> = [
    { answer: { status: 404, body: { error: "not_found" } }, state: "not_found", text: /No report for this name/ },
    { answer: { status: 422, body: { error: "organization" } }, state: "organization", text: /personal accounts only/ },
    { answer: { status: 429, body: { error: "too_many_requests" }, headers: { "retry-after": "42" } }, state: "rate_limited", text: /Wait 42 seconds/ },
    { answer: { status: 503, body: { error: "unavailable" }, headers: { "retry-after": "120" } }, state: "unavailable", text: /Try again in 2 minutes/ },
  ];
  for (const c of cases) {
    await page.unroute((url) => url.pathname.startsWith("/api/lookup/"));
    await routeLookup(page, c.answer);
    await page.goto(REPORT_PATH);
    await expect(page.locator(`[data-lookup-state="${c.state}"]`)).toBeVisible();
    await expect(page.locator(".public-page")).toContainText(c.text);
    await audit(page);
  }
});

test("an unknown provider or a malformed address never calls the API; an upper-case name moves to the canonical address", async ({ page }) => {
  await injectLookupMarker(page);
  const seen = await routeLookup(page, OK);
  await page.goto(`/lookup/other/${LOOKUP_LOGIN}`);
  await expect(page.locator('[data-lookup-state="not_found"]')).toBeVisible();
  await page.goto(`/lookup/${LOOKUP_PROVIDER}/${LOOKUP_LOGIN}?year=1999`);
  await expect(page.locator('[data-lookup-state="invalid"]')).toBeVisible();
  expect(seen).toHaveLength(0);
  await page.goto(`/lookup/${LOOKUP_PROVIDER}/OctoCat?year=${LOOKUP_YEAR}`);
  await expect(page).toHaveURL(REPORT_PATH);
  await expect(page.locator('[data-lookup-state="ok"]')).toBeVisible();
  expect(seen.map((r) => new URL(r.url()).pathname)).toEqual([API]);
});

test("analytics: landing, submit and the profile link are counted only with the analytics marker and without GPC", async ({ page }) => {
  await injectLookupMarker(page, { analytics: true });
  await routeLookup(page, OK);
  const events = await routeBeacons(page);
  await page.goto("/lookup");
  await page.getByLabel("GitHub username").fill(LOOKUP_LOGIN);
  await page.getByLabel("Year").selectOption(String(LOOKUP_YEAR));
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.locator('[data-lookup-state="ok"]')).toBeVisible();
  // The click is counted; the browser's own navigation to the profile is cancelled so nothing leaves the machine.
  await page.evaluate(() => window.addEventListener("click", (e) => e.preventDefault(), { capture: true }));
  await page.getByRole("link", { name: "Profile on GitHub" }).click();
  await expect.poll(() => events.map((e) => JSON.parse(e) as unknown)).toEqual([{ e: "landing_view" }, { e: "lookup_submit" }, { e: "outbound_click", t: "provider" }]);
  for (const e of events) expect(e).not.toContain(LOOKUP_LOGIN);
});

test("analytics: Global Privacy Control sends nothing", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true }));
  await injectLookupMarker(page, { analytics: true });
  await routeLookup(page, OK);
  const events = await routeBeacons(page);
  await page.goto("/lookup");
  await page.getByLabel("GitHub username").fill(LOOKUP_LOGIN);
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.locator('[data-lookup-state="ok"]')).toBeVisible();
  await page.waitForTimeout(300);
  expect(events).toEqual([]);
});
