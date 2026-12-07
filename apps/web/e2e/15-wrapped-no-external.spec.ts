import { documentFontFamilies, expect, SELF_HOSTED_FONT_FAMILIES, test } from "./mock-api";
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
      // No inline style attribute in the app's own markup. (Playwright locators pierce shadow roots, so this uses
      // querySelectorAll: NumberFlow sets custom properties on its shadow nodes through the CSSOM, which the CSP
      // allows; a blocked style would show up in mock.consoleProblems below.)
      expect(await page.evaluate(() => document.querySelectorAll("[data-wrapped] [style]").length)).toBe(0);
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
  // Only the self-hosted families (same-origin files); no third-party web font.
  expect(await documentFontFamilies(page)).toEqual([...SELF_HOSTED_FONT_FAMILIES]);
});
