import { expect, test } from "./mock-api";
import { PERSONAS, screenHeading, shownTitles, storeReport } from "./wrapped-helpers";

// /wrapped: the stored snapshots, the year picker from availableYears, Create (POST then open), Delete, the stale
// banner on a snapshot and the 404 for an unknown one.

test("Create Wrapped posts the chosen year and opens the new snapshot", async ({ page, mock }) => {
  await page.goto("/wrapped");
  await expect(page.getByRole("link", { name: "Wrapped", exact: true })).toHaveAttribute("aria-current", "page");
  const year = page.getByLabel("Year");
  await expect(year).toHaveValue("2025");
  await expect(year.locator("option")).toHaveText(["2025", "2024"]);
  await year.selectOption("2024");
  await page.getByRole("button", { name: "Create Wrapped" }).click();
  await expect(page).toHaveURL(/\/wrapped\/wr-new-1$/);
  expect(mock.callsTo("POST", "/api/wrapped").map((c) => c.body)).toEqual([{ year: 2024 }]);
  await expect(screenHeading(page)).toHaveText(shownTitles(PERSONAS.full)[0] ?? "");

  await page.goto("/wrapped");
  await expect(page.locator("[data-report-id=wr-new-1]")).toBeVisible();
});

test("Delete removes a snapshot from the list", async ({ page, mock }) => {
  storeReport(mock, "old", PERSONAS.full);
  mock.wrappedList = { ...mock.wrappedList, reports: [{ id: "wr-old", kind: "wrapped", periodLabel: "2024", periodStart: "2024-01-01", periodEnd: "2024-12-31", createdAt: "2025-01-05T09:00:00.000Z" }] };
  await page.goto("/wrapped");
  await page.getByRole("button", { name: "Delete Wrapped 2024" }).click();
  await expect(page.getByText("No Wrapped saved yet.")).toBeVisible();
  expect(mock.callsTo("DELETE", "/api/wrapped/wr-old")).toHaveLength(1);
});

test("a stale snapshot shows a banner that creates a fresh one with the same settings", async ({ page, mock }) => {
  await page.goto(storeReport(mock, "stale", PERSONAS.full, { stale: true, reason: "data_changed" }));
  const banner = page.locator("[data-stale-banner]");
  await expect(banner).toContainText("Your data has changed since this Wrapped was made.");
  await banner.getByRole("button", { name: "Create a fresh one" }).click();
  await expect(page).toHaveURL(/\/wrapped\/wr-new-1$/);
  expect(mock.callsTo("POST", "/api/wrapped").map((c) => c.body)).toEqual([{ year: 2025 }]);
  await expect(page.locator("[data-stale-banner]")).toHaveCount(0);
});

test("an unknown snapshot id shows not found", async ({ page }) => {
  await page.goto("/wrapped/wr-missing");
  await expect(page.getByRole("heading", { level: 1, name: "Wrapped not found" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to Wrapped" })).toHaveAttribute("href", "/wrapped");
});

test("the {provider} token is resolved through capability-presentation", async ({ page, mock }) => {
  await page.goto(storeReport(mock, "full", PERSONAS.full));
  await page.getByRole("navigation", { name: "Story progress" }).getByRole("button", { name: /^Screen 9 of 11/ }).click();
  const insight = page.locator("[data-insight=top_provider]");
  await expect(insight).not.toContainText("{provider}");
  await expect(insight).toContainText(/Most of your commits \(70%\) were on \S+/);
});

test("the list is a ruled table with Play, Share and Delete per snapshot, and a chosen scope is sent", async ({ page, mock }) => {
  mock.wrappedList = { ...mock.wrappedList, reports: [{ id: "wr-old", kind: "wrapped", periodLabel: "2024", periodStart: "2024-01-01", periodEnd: "2024-12-31", createdAt: "2025-01-05T09:00:00.000Z" }] };
  await page.goto("/wrapped");
  const table = page.getByRole("table", { name: "Saved Wrapped snapshots" });
  await expect(table.getByRole("columnheader")).toHaveCount(4);
  await expect(table.getByRole("link", { name: "2024", exact: true })).toHaveAttribute("href", "/wrapped/wr-old");
  await expect(table.getByRole("link", { name: "Play Wrapped 2024" })).toHaveAttribute("href", "/wrapped/wr-old");
  await expect(table.getByRole("link", { name: "Share Wrapped 2024" })).toHaveAttribute("href", "/wrapped/wr-old/share");
  await expect(table.getByRole("button", { name: "Delete Wrapped 2024" })).toBeVisible();

  await page.getByLabel("Scope").selectOption("default_branch");
  await page.getByRole("button", { name: "Create Wrapped" }).click();
  await expect(page).toHaveURL(/\/wrapped\/wr-new-1$/);
  expect(mock.callsTo("POST", "/api/wrapped").map((c) => c.body)).toEqual([{ year: 2025, scope: "default_branch" }]);
});
