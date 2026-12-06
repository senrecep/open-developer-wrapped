import type { Page } from "@playwright/test";
import { expect, initialConnections, providerFixture, test } from "./mock-api";

const { provider } = providerFixture();
const [activeConn, idleConn] = initialConnections();
if (!activeConn?.activeRun || !idleConn) throw new Error("connections fixture needs one active and one idle connection");
const activeRunId = activeConn.activeRun.runId;

const runRow = (page: Page, runId: string) => page.getByRole("table", { name: "Sync runs" }).locator(`tr[data-run-id="${runId}"]`);

async function openSync(page: Page, query = "") {
  await page.goto(`/sync${query}`);
  await expect(page.getByRole("heading", { name: "Sync", level: 1 })).toBeVisible();
  await expect(page.getByRole("table", { name: "Sync runs" })).toBeVisible();
}

test("runs table shows the waiting run with its rate-limit ETA", async ({ page }) => {
  await openSync(page);
  const rows = page.getByRole("table", { name: "Sync runs" }).locator("tbody tr");
  await expect(rows).toHaveCount(3);
  // Newest first.
  await expect(rows.first()).toHaveAttribute("data-run-id", activeRunId);
  const active = runRow(page, activeRunId);
  await expect(active).toContainText(`${provider.displayName} · ${activeConn.login}`);
  await expect(active).toContainText("Manual");
  await expect(active).toContainText(/Paused until .+ \(in 10 minutes\)/);
  await expect(active).toContainText("7/10");
  await expect(active.getByRole("button", { name: "Cancel" })).toBeVisible();

  const finished = runRow(page, activeConn.lastRun!.runId);
  await expect(finished).toContainText("Scheduled");
  await expect(finished).not.toContainText("Paused until");
  await expect(finished.getByRole("button", { name: "Cancel" })).toHaveCount(0);
});

test("jobs of the selected run, with human labels", async ({ page }) => {
  await openSync(page);
  const jobs = page.getByRole("table", { name: "Jobs" });
  // The newest run is selected by default.
  await expect(runRow(page, activeRunId)).toHaveAttribute("aria-selected", "true");
  await expect(jobs.locator("tbody tr")).toHaveCount(3);
  const waiting = jobs.locator("tbody tr", { hasText: "example-org/service" }).filter({ hasText: "Commits" });
  await expect(waiting).toContainText("Waiting (rate limit)");
  await expect(waiting).toContainText("in 10 minutes");
  await expect(waiting).toContainText("Paused by the code host's rate limit");
  await expect(jobs).toContainText("Discover repositories");

  await runRow(page, activeConn.lastRun!.runId).getByRole("button", { name: "Show jobs" }).click();
  await expect(runRow(page, activeConn.lastRun!.runId)).toHaveAttribute("aria-selected", "true");
  await expect(jobs.locator("tbody tr")).toHaveCount(2);
  await expect(jobs).toContainText("octocat/hello-world");
  await expect(jobs).toContainText("Commit walk stopped at the cost cap");
  await expect(jobs).toContainText("Languages");
});

test("issues are labelled for people, unknown codes included", async ({ page }) => {
  await openSync(page);
  const issues = page.getByRole("table", { name: "Sync issues" });
  await expect(issues.locator("tbody tr")).toHaveCount(2);
  await expect(issues).toContainText("Token awaits organization approval; only public repositories are visible");
  await expect(issues).toContainText("Never seen issue code");
  await expect(issues).toContainText("synthetic detail text");
  await expect(issues).toContainText("1 hour ago");
  await expect(issues).not.toContainText("pat_pending_approval");
});

test("rate limits show remaining calls and the reset as relative time", async ({ page }) => {
  await openSync(page);
  const limits = page.getByRole("table", { name: "Rate limits" });
  const core = limits.locator("tbody tr", { hasText: "REST API" });
  await expect(core).toContainText(/\(in 10 minutes\)/);
  const graphql = limits.locator("tbody tr", { hasText: "GraphQL API" });
  await expect(graphql).toContainText("4,210");
  await expect(graphql).toContainText(/\(in 40 minutes\)/);
});

test("a job stopped by a server restart is labelled as such, and a stale rate limit reads as reset", async ({ page, mock }) => {
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  mock.sync = {
    ...mock.sync,
    jobs: mock.sync.jobs.map((j) => (j.state === "waiting" ? { ...j, lastErrorCode: "stopped", runAfter: iso(-1000) } : j)),
    rateLimits: mock.sync.rateLimits.map((l) => ({ ...l, resetAt: iso(-20 * 60_000) })),
  };
  await openSync(page);
  const jobs = page.getByRole("table", { name: "Jobs" });
  await expect(jobs).toContainText("Waiting (server restarted)");
  await expect(jobs).not.toContainText("Waiting (rate limit)");
  const limits = page.getByRole("table", { name: "Rate limits" });
  const graphql = limits.locator("tbody tr", { hasText: "GraphQL API" });
  await expect(graphql).toContainText("Reset; refreshes on next request.");
  await expect(graphql).toContainText("Full after reset");
  await expect(graphql).not.toContainText("4,210");
  await expect(graphql).not.toContainText("ago");
});

test("filtering by connection, Sync now and Cancel send the right requests", async ({ page, mock }) => {
  await openSync(page, `?connectionId=${encodeURIComponent(idleConn.id)}`);
  await expect(page.getByLabel("Connection")).toHaveValue(idleConn.id);
  expect(mock.callsTo("GET", "/api/sync").some((c) => c.search.get("connectionId") === idleConn.id)).toBe(true);
  const rows = page.getByRole("table", { name: "Sync runs" }).locator("tbody tr");
  await expect(rows).toHaveCount(1);
  await expect(page.getByText("No open issues.")).toBeVisible();

  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.locator(".notices")).toContainText("Sync started.");
  expect(mock.callsTo("POST", `/api/connections/${idleConn.id}/sync`)).toHaveLength(1);
  await expect(rows).toHaveCount(2);
  const newRun = mock.connections.find((c) => c.id === idleConn.id)?.activeRun;
  expect(newRun).toBeTruthy();
  await expect(runRow(page, newRun!.runId)).toHaveAttribute("aria-selected", "true");

  await runRow(page, newRun!.runId).getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator(".notices")).toContainText("Sync cancelled.");
  expect(mock.callsTo("POST", `/api/sync/runs/${newRun!.runId}/cancel`)).toHaveLength(1);
  await expect(runRow(page, newRun!.runId)).toContainText("Cancelled");

  await page.getByLabel("Connection").selectOption("");
  await expect(page).toHaveURL(/\/sync$/);
  await expect(rows).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Sync now" })).toHaveCount(0);
});

test("polls every 2 s while a run is active and stops on leaving", async ({ page, mock }) => {
  test.setTimeout(60_000);
  await openSync(page);
  const gets = () => mock.callsTo("GET", "/api/sync");
  await expect.poll(() => gets().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  const times = gets().map((c) => c.at);
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1_500);
  expect(times[2]! - times[1]!).toBeLessThan(4_000);

  await runRow(page, activeRunId).getByRole("button", { name: "Cancel" }).click();
  await expect(runRow(page, activeRunId).getByRole("button", { name: "Cancel" })).toHaveCount(0);
  const idle = gets().length;
  await page.waitForTimeout(4_500);
  expect(gets()).toHaveLength(idle);

  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Open Developer Wrapped", level: 1 })).toBeVisible();
  const left = gets().length;
  await page.waitForTimeout(2_500);
  expect(gets()).toHaveLength(left);
});
