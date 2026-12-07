import type { Page } from "@playwright/test";
import { PUBLIC_NAME, PUBLIC_PAGE, PUBLIC_SLUG, routeEmbeds } from "./fixtures/public-page";
import { expect, test } from "./mock-api";

// Route-level code splitting: the sign-in sheet and the public page must not fetch the dashboard, Wrapped or
// share-composer chunks (the large ones; the small shared share-card module is allowed), while the app routes still load theirs on demand.

const HEAVY = /\/assets\/(DashboardScreen|WrappedRoutes|ShareScreen|card-fonts)-[^/]+\.js$/;

function scripts(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (req) => {
    const { pathname } = new URL(req.url());
    if (pathname.endsWith(".js")) seen.push(pathname);
  });
  return seen;
}

test.describe("logged out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("/login does not fetch the dashboard, Wrapped or share chunks", async ({ page }) => {
    const seen = scripts(page);
    await page.goto("/login");
    await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(seen.filter((p) => HEAVY.test(p) || /\/assets\/PublicPage-/.test(p))).toEqual([]);
  });

  test("/p/:slug loads the public page chunk but not the dashboard, Wrapped or share chunks", async ({ page, mock }) => {
    mock.on("GET", `/api/public/${PUBLIC_SLUG}`, () => ({ json: PUBLIC_PAGE }));
    await routeEmbeds(page);
    const seen = scripts(page);
    await page.goto(`/p/${PUBLIC_SLUG}`);
    await expect(page.getByRole("heading", { level: 1, name: PUBLIC_NAME })).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(seen.some((p) => /\/assets\/PublicPage-/.test(p))).toBe(true);
    expect(seen.filter((p) => HEAVY.test(p))).toEqual([]);
  });
});

test("the dashboard chunk loads on demand for the app route", async ({ page }) => {
  const seen = scripts(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  expect(seen.some((p) => /\/assets\/DashboardScreen-/.test(p))).toBe(true);
});
