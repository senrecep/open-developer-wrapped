import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, initialConnections, readFixture, stamp, test, type MockApi } from "./mock-api";

// P8 dashboard additions: the co-authored commits tile beside the nine readings (never one of them), the filtered-mode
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
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
}

test("the co-authored tile sits beside the nine readings with its note and trailer coverage", async ({ page, mock }) => {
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
  // No coverage problem line (a stale sync may still show its own status line).
  await expect(page.locator("[data-coverage-problems]")).toHaveCount(0);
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

// First sync: no data yet (lastSyncAt null) and every selected, never-synced connection has a run in progress.
const NOT_SYNCED = { kind: "not_collected", reason: "not_synced_yet", cta: { label: "Run a sync", href: "/sync" } };
const FIRST_SYNC_TEXT = "First sync in progress. Numbers appear when it finishes.";

function unsyncedDashboard(selected: Record<string, boolean> = {}) {
  const d = p8Dashboard(NOT_SYNCED) as unknown as {
    header: { lastSyncAt: string | null; stale: boolean; providers: Array<{ connectionId: string; selected: boolean }> };
    monthly: unknown;
  };
  d.header.lastSyncAt = null;
  d.header.providers = d.header.providers.map((p) => ({ ...p, selected: selected[p.connectionId] ?? p.selected }));
  d.monthly = { state: "not_collected", reason: "not_synced_yet", cta: { label: "Run a sync", href: "/sync" } };
  return d;
}

/** The two fixture connections, never synced; `running` lists the ones with an active run. */
function neverSynced(mock: MockApi, running: string[]) {
  const [a, b] = initialConnections();
  const run = a?.activeRun;
  if (!a || !b || !run) throw new Error("connections fixture needs an active run");
  mock.connections = [a, b].map((c) => ({ ...c, lastRun: null, activeRun: running.includes(c.id) ? { ...run, runId: `run-${c.id}` } : null }));
}

async function expectOldBehavior(page: Page) {
  await expect(page.getByText("Not synced yet", { exact: true })).toBeVisible();
  await expect(page.getByText(FIRST_SYNC_TEXT)).toHaveCount(0);
  const aside = page.locator('[data-aside="co_authored"] .tile');
  await expect(aside).toContainText("Not synced yet.");
  await expect(aside.getByRole("link", { name: "Run a sync" })).toBeVisible();
}

test("first sync in progress replaces the not-synced-yet text, the stale badge and the run buttons", async ({ page, mock }) => {
  neverSynced(mock, ["conn-active", "conn-idle"]);
  const d = unsyncedDashboard();
  d.header.stale = true;
  await openDashboard(page, mock, d);
  await expect(page.getByText(FIRST_SYNC_TEXT)).toBeVisible();
  await expect(page.getByText("Stale: data may be out of date")).toHaveCount(0);
  const aside = page.locator('[data-aside="co_authored"] .tile');
  await expect(aside).toContainText("Sync in progress.");
  await expect(aside).not.toContainText("Not synced yet.");
  await expect(aside.getByRole("link", { name: "Run a sync" })).toHaveCount(0);
  const monthly = page.getByRole("region", { name: "Monthly commits vs. normal" });
  await expect(monthly).toContainText("Sync in progress.");
  await expect(monthly.getByRole("link", { name: "Run a sync" })).toHaveCount(0);
});

test("no active run keeps the not-synced-yet text and the run button", async ({ page, mock }) => {
  neverSynced(mock, []);
  await openDashboard(page, mock, unsyncedDashboard());
  await expectOldBehavior(page);
});

test("an idle never-synced selected connection keeps the old behavior", async ({ page, mock }) => {
  neverSynced(mock, ["conn-active"]);
  await openDashboard(page, mock, unsyncedDashboard());
  await expectOldBehavior(page);
});

test("a run on an unselected connection keeps the old behavior", async ({ page, mock }) => {
  neverSynced(mock, ["conn-idle"]);
  await openDashboard(page, mock, unsyncedDashboard({ "conn-idle": false, "conn-active": true }));
  await expectOldBehavior(page);
});

test("the dashboard leaves first-sync and loads the numbers when the run ends", async ({ page, mock }) => {
  neverSynced(mock, ["conn-active", "conn-idle"]);
  await openDashboard(page, mock, unsyncedDashboard());
  await expect(page.getByText(FIRST_SYNC_TEXT)).toBeVisible();
  // The run ends: the next connections poll has no active run and the dashboard now has data.
  mock.connections = mock.connections.map((c) => ({ ...c, activeRun: null, lastRun: { ...(c.activeRun ?? initialConnections()[0]!.lastRun!), finishedAt: new Date().toISOString(), outcome: "ok" } }));
  mock.dashboard = stamp(readFixture("dashboard-mixed"));
  await expect(page.getByText(FIRST_SYNC_TEXT)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText(/Last synced/)).toBeVisible();
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
});
