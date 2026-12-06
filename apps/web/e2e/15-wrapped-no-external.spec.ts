import { expect, test } from "./mock-api";
import { forEachScreen, openPersona, PERSONAS, storeReport } from "./wrapped-helpers";

// Privacy (§13.8): Wrapped loads nothing from another origin (no fonts, avatars, logos or analytics) and breaks no
// CSP rule (no inline styles). The mock fixture also fails the test on any foreign request or CSP console message.

test("every Wrapped request goes to the app's own origin and nothing violates the CSP", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  const origin = new URL(baseURL).origin;
  await page.goto("/wrapped");
  await page.getByRole("button", { name: "Create Wrapped" }).click();
  await expect(page).toHaveURL(/\/wrapped\/wr-new-1$/);
  for (const persona of ["full", "partial", "quiet"] as const) {
    const view = await openPersona(page, mock, persona);
    await forEachScreen(page, view, async () => {
      expect(await page.locator("[data-wrapped] [style]").count()).toBe(0);
    });
  }
  await page.goto(storeReport(mock, "none", PERSONAS.no_data));
  await expect(page.getByRole("link", { name: "Connect a provider" })).toBeVisible();
  await page.goto("/reports/monthly/2026-03");
  await expect(page.getByRole("heading", { level: 1, name: "Your March 2026" })).toBeVisible();

  expect(mock.seen.length).toBeGreaterThan(0);
  expect([...new Set(mock.seen.map((r) => new URL(r.url).origin))]).toEqual([origin]);
  expect(mock.foreign).toEqual([]);
  expect(mock.consoleProblems).toEqual([]);
  // No web font is loaded: the system font stack only.
  expect(await page.evaluate(() => [...document.fonts].length)).toBe(0);
});
