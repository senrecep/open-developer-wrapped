import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, readFixture, stamp, test, type MockApi } from "./mock-api";

// P8 dashboard additions: the co-authored commits tile beside the eight KPIs (never one of them), the filtered-mode
// coverage caveat, and the cost-cap stop as a coverage reason. Synthetic data only.

interface MixedFixture {
  kpis: unknown[];
  coverage: { ratio: number | null; blocking: boolean; failingRepos: Array<{ fullName: string; reason: string }>; caveatRepos?: unknown[] };
  coAuthored?: unknown;
}

function p8Dashboard(coAuthoredState: Record<string, unknown> = { kind: "value", value: 7, display: "7" }): MixedFixture {
  const d = stamp(readFixture<MixedFixture>("dashboard-mixed"));
  d.coverage.failingRepos = [...d.coverage.failingRepos, { fullName: "octo-org/big-history", reason: "heuristic_stop" }];
  d.coverage.caveatRepos = [{ fullName: "octo-org/monorepo", caveat: "filtered_mode" }];
  d.coAuthored = {
    id: "co_authored",
    label: "Co-authored commits",
    note: "not included in totals",
    state: coAuthoredState,
    detail: "trailers read in 3 of 4 repositories",
    aboutHref: "/about-data#co-authored",
  };
  return d;
}

async function openDashboard(page: Page, mock: MockApi, model: unknown) {
  mock.dashboard = model;
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Open Developer Wrapped", level: 1 })).toBeVisible();
  await expect(page.locator(".tiles > .tile")).toHaveCount(8);
}

test("the co-authored tile sits beside the eight KPIs with its note and trailer coverage", async ({ page, mock }) => {
  await openDashboard(page, mock, p8Dashboard());
  const aside = page.locator('[data-aside="co_authored"] .tile');
  await expect(aside).toHaveCount(1);
  await expect(aside).toHaveAttribute("data-kpi", "co_authored");
  await expect(aside.locator(".tile-label")).toHaveText("Co-authored commits");
  await expect(aside.locator(".tile-value")).toHaveText("7");
  await expect(aside).toContainText("not included in totals");
  await expect(aside).toContainText("trailers read in 3 of 4 repositories");
  await expect(aside.getByRole("link", { name: "How Co-authored commits is counted" })).toHaveAttribute("href", "/about-data#co-authored");
  // It is not one of the KPI tiles.
  await expect(page.locator('.tiles > .tile[data-kpi="co_authored"]')).toHaveCount(0);
});

test("the co-authored tile says not collected when no trailer was read", async ({ page, mock }) => {
  await openDashboard(
    page,
    mock,
    p8Dashboard({ kind: "not_collected", reason: "not_synced_yet", cta: { label: "Run a sync", href: "/connections" } }),
  );
  const aside = page.locator('[data-aside="co_authored"] .tile');
  await expect(aside).toHaveAttribute("data-state", "not_collected");
  await expect(aside).toContainText("Not collected");
  await expect(aside.locator(".tile-value")).toHaveCount(0);
});

test("an older server without the P8 fields shows no co-authored tile and no caveat list", async ({ page, mock }) => {
  await openDashboard(page, mock, stamp(readFixture("dashboard-mixed")));
  await expect(page.locator('[data-aside="co_authored"]')).toHaveCount(0);
  await expect(page.locator("[data-coverage-caveats]")).toHaveCount(0);
});

test("filtered repositories and cost-cap stops are named in the coverage notices", async ({ page, mock }) => {
  await openDashboard(page, mock, p8Dashboard());
  const caveats = page.locator("[data-coverage-caveats]");
  await expect(caveats).toContainText("1 repository is read with a caveat.");
  await expect(caveats.getByText("octo-org/monorepo")).toBeVisible();
  await expect(caveats).toContainText("only your own commits are listed");
  await expect(caveats.getByRole("link", { name: "How coverage is measured" })).toHaveAttribute("href", "/about-data#coverage");
  const banner = page.locator(".banner.warning");
  await expect(banner).toContainText("octo-org/big-history");
  await expect(banner).toContainText("the commit walk stopped at its page cap and continues on the next sync");
});

test("a dashboard with only filtered repositories still shows the caveat", async ({ page, mock }) => {
  const d = p8Dashboard();
  d.coverage.failingRepos = [];
  await openDashboard(page, mock, d);
  await expect(page.locator(".banner.warning")).toHaveCount(0);
  await expect(page.locator("[data-coverage-caveats]")).toContainText("octo-org/monorepo");
});

test("the about-data link of the co-authored tile lands on the commits section", async ({ page, mock }) => {
  await openDashboard(page, mock, p8Dashboard());
  await page.locator('[data-aside="co_authored"]').getByRole("link", { name: "How Co-authored commits is counted" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "About the data" })).toBeVisible();
  await expect(page.locator("#commits-title")).toBeInViewport();
});

for (const scheme of ["light", "dark"] as const) {
  test(`the P8 dashboard has no WCAG 2.1 AA violations in ${scheme} mode`, async ({ page, mock }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await openDashboard(page, mock, p8Dashboard());
    const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
  });
}
