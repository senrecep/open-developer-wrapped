import { formatYearMonth, currentYearMonth, shiftMonth } from "../src/wrapped/model";
import { expect, test } from "./mock-api";
import { PERSONAS, screenHeading, shownTitles } from "./wrapped-helpers";

// The live monthly report (/reports/monthly/:yyyy-mm) uses the same player with kind 'monthly', plus links to the
// previous and next month. Future months are refused by the server; a malformed month never reaches it.

test("a month renders in the player with previous and next month links", async ({ page, mock }) => {
  mock.monthly["2026-03"] = PERSONAS.monthly;
  await page.goto("/reports/monthly/2026-03");
  const titles = shownTitles(PERSONAS.monthly);
  await expect(screenHeading(page)).toHaveText(titles[0] ?? "");
  await expect(page.locator("[data-wrapped]")).toHaveAttribute("data-kind", "monthly");
  expect(mock.callsTo("GET", "/api/reports/monthly/2026-03")).toHaveLength(1);

  const months = page.getByRole("navigation", { name: "Months" });
  await expect(months.getByRole("link", { name: "Previous: February 2026" })).toHaveAttribute("href", "/reports/monthly/2026-02");
  await expect(months.getByRole("link", { name: "Next: April 2026" })).toHaveAttribute("href", "/reports/monthly/2026-04");

  // Skipped slots of the month are not reachable either.
  await page.keyboard.press("End");
  await expect(screenHeading(page)).toHaveText(titles[titles.length - 1] ?? "");
  await expect(page.getByRole("navigation", { name: "Story progress" }).getByRole("button")).toHaveCount(titles.length);

  // Another month starts from a clean player (screen 1), never a frame of the previous month's numbers.
  await months.getByRole("link", { name: "Previous: February 2026" }).click();
  await expect(page).toHaveURL(/\/reports\/monthly\/2026-02$/);
  await expect.poll(() => mock.callsTo("GET", "/api/reports/monthly/2026-02").length).toBe(1);
  await expect(screenHeading(page)).toHaveText(titles[0] ?? "");
  await expect(page.getByRole("navigation", { name: "Months" }).getByRole("link", { name: "Next: March 2026" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/wrapped$/);
});

test("the current month has no link to the next one", async ({ page }) => {
  const now = currentYearMonth();
  await page.goto(`/reports/monthly/${formatYearMonth(now)}`);
  const months = page.getByRole("navigation", { name: "Months" });
  await expect(months.getByRole("link", { name: /^Previous:/ })).toHaveAttribute("href", `/reports/monthly/${formatYearMonth(shiftMonth(now, -1))}`);
  await expect(screenHeading(page)).toBeVisible();
  await expect(months.getByRole("link", { name: /^Next:/ })).toHaveCount(0);
});

test("a future month shows the server's refusal", async ({ page, mock }) => {
  const future = formatYearMonth(shiftMonth(currentYearMonth(), 3));
  await page.goto(`/reports/monthly/${future}`);
  await expect(page.getByRole("heading", { level: 1, name: "That month has not happened yet" })).toBeVisible();
  expect(mock.callsTo("GET", `/api/reports/monthly/${future}`)).toHaveLength(1);
});

test("a malformed month is explained without asking the server", async ({ page, mock }) => {
  await page.goto("/reports/monthly/2026-13");
  await expect(page.getByRole("heading", { level: 1, name: "Month not understood" })).toBeVisible();
  expect(mock.callsTo("GET", /^\/api\/reports\/monthly\//)).toHaveLength(0);
});

test("the server's 400 for a month it rejects is shown as an error", async ({ page, mock }) => {
  mock.on("GET", "/api/reports/monthly/2026-01", () => ({ status: 400, json: { error: "invalid_period" } }));
  await page.goto("/reports/monthly/2026-01");
  await expect(page.getByRole("heading", { level: 1, name: "Could not load this month" })).toBeVisible();
  await expect(page.getByText("That period was not understood.")).toBeVisible();
});

test("a month without activity shows the Connect a provider call to action", async ({ page, mock }) => {
  mock.monthly["2026-02"] = { ...PERSONAS.no_data, kind: "monthly", period: { start: "2026-02-01", end: "2026-02-28", label: "February 2026", kind: "month" } };
  await page.goto("/reports/monthly/2026-02");
  await expect(page.getByRole("link", { name: "Connect a provider" })).toHaveAttribute("href", "/connections");
});
