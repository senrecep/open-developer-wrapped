import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { ABOUT_ANCHORS } from "../src/about/anchors";
import { expect, readFixture, stamp, test } from "./mock-api";

// WCAG 2.2 AA on every Operate screen, in both colour schemes: once through prefers-color-scheme and once through the
// theme menu's html[data-theme] choice. The overview uses the fixture that holds every tile state, so the hatched,
// dashed and partial variants are all checked for contrast.

const ROUTES = [
  { path: "/", heading: "Overview" },
  { path: "/connections", heading: "Connections" },
  { path: "/sync", heading: "Sync" },
  { path: "/repos", heading: "Repositories" },
  { path: "/identity", heading: "Identity" },
  { path: "/about-data", heading: "About the data" },
  { path: "/settings/data", heading: "Data settings" },
  { path: "/settings/security", heading: "Security" },
  { path: "/wrapped", heading: /Wrapped/ },
] as const;

/** How the colour scheme is chosen: the OS preference, or the theme menu's stored choice on <html data-theme>. */
const THEME_SOURCES = ["media", "data-theme"] as const;

test("the dark colour scheme really changes the theme", async ({ page }) => {
  const background = async (scheme: "light" | "dark") => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/about-data");
    await expect(page.getByRole("heading", { level: 1, name: "About the data" })).toBeVisible();
    return page.evaluate(() => [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.body).color]);
  };
  const light = await background("light");
  const dark = await background("dark");
  expect(dark[0]).not.toBe(light[0]);
  expect(dark[1]).not.toBe(light[1]);
});

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  const summary = result.violations.map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.join(" ")) }));
  expect(summary).toEqual([]);
}

for (const source of THEME_SOURCES) {
  for (const scheme of ["light", "dark"] as const) {
    for (const route of ROUTES) {
      test(`${route.path} has no WCAG 2.2 AA violations in ${scheme} mode (${source})`, async ({ page, mock }) => {
        mock.dashboard = stamp(readFixture("dashboard-mixed"));
        // The security screen reads the account; one synthetic passkey so its list is audited too.
        mock.on("GET", "/api/account/security", () => ({ json: { passkeys: [{ id: "pk-1", name: "Synthetic key", createdAt: "2026-01-05T10:00:00.000Z" }], otherSessions: 1 } }));
        if (source === "media") {
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        } else {
          // The opposite OS preference, so only the stored theme choice can produce the scheme under test.
          await page.emulateMedia({ colorScheme: scheme === "dark" ? "light" : "dark", reducedMotion: "reduce" });
          await page.addInitScript((choice) => window.localStorage.setItem("odw-theme", choice), scheme);
        }
        await page.goto(route.path);
        await expect(page.getByRole("heading", { level: 1, name: route.heading })).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        if (source === "data-theme") await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
        if (route.path === "/") await expect(page.locator(".tiles > .tile")).toHaveCount(9);
        if (route.path === "/repos") await expect(page.getByRole("table", { name: "Repositories" })).toBeVisible();
        if (route.path === "/identity") await expect(page.getByRole("table", { name: "Suggested aliases" })).toBeVisible();
        await expect(page.getByRole("status").filter({ hasText: /^Loading/ })).toHaveCount(0);
        await audit(page);
      });
    }
  }
}

test("the dashboard with an open sync-issue list and partial details stays accessible", async ({ page, mock }) => {
  mock.dashboard = stamp(readFixture("dashboard-mixed"));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
  for (const summary of await page.locator("details > summary").all()) await summary.click();
  await audit(page);
});

test("keyboard focus is visible on the dashboard controls", async ({ page, mock }) => {
  mock.dashboard = stamp(readFixture("dashboard-mixed"));
  await page.goto("/");
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
  const year = page.getByLabel("Year");
  await year.focus();
  await page.keyboard.press("Tab");
  const focused = page.locator(":focus");
  await expect(focused).toHaveCount(1);
  const outline = await focused.evaluate((el) => {
    const s = getComputedStyle(el);
    return { style: s.outlineStyle, width: parseFloat(s.outlineWidth) };
  });
  expect(outline.style).not.toBe("none");
  expect(outline.width).toBeGreaterThanOrEqual(2);
});

test("every about-data anchor, and every older KPI anchor, focuses its section heading", async ({ page }) => {
  for (const anchor of ABOUT_ANCHORS) {
    for (const target of [anchor.id, ...anchor.aliases]) {
      await page.goto(`/about-data#${target}`);
      const heading = page.locator(`#${anchor.id}-title`);
      await expect(heading, `#${target}`).toBeFocused();
      await expect(heading).toBeInViewport();
    }
  }
  await page.goto("/about-data");
  await expect(page.getByRole("navigation", { name: "On this page" }).getByRole("link")).toHaveCount(ABOUT_ANCHORS.length);
});
