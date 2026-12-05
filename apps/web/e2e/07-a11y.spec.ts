import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { ABOUT_ANCHORS } from "../src/about/anchors";
import { expect, readFixture, stamp, test } from "./mock-api";

// WCAG 2.1 AA (report §13.6) on every P3 screen, in both colour schemes. The dashboard uses the fixture that holds
// every tile state, so the hatched, dashed and partial variants are all checked for contrast.

const ROUTES = [
  { path: "/", heading: "Open Developer Wrapped" },
  { path: "/repos", heading: "Repositories" },
  { path: "/identity", heading: "Identity" },
  { path: "/about-data", heading: "About the data" },
] as const;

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
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  const summary = result.violations.map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.join(" ")) }));
  expect(summary).toEqual([]);
}

for (const scheme of ["light", "dark"] as const) {
  for (const route of ROUTES) {
    test(`${route.path} has no WCAG 2.1 AA violations in ${scheme} mode`, async ({ page, mock }) => {
      mock.dashboard = stamp(readFixture("dashboard-mixed"));
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await page.goto(route.path);
      await expect(page.getByRole("heading", { level: 1, name: route.heading })).toBeVisible();
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      if (route.path === "/") await expect(page.locator(".tile")).toHaveCount(8);
      if (route.path === "/repos") await expect(page.getByRole("table", { name: "Repositories" })).toBeVisible();
      if (route.path === "/identity") await expect(page.getByRole("table", { name: "Suggested aliases" })).toBeVisible();
      await audit(page);
    });
  }
}

test("the dashboard with an open sync-issue list and partial details stays accessible", async ({ page, mock }) => {
  mock.dashboard = stamp(readFixture("dashboard-mixed"));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page.locator(".tile")).toHaveCount(8);
  for (const summary of await page.locator("details > summary").all()) await summary.click();
  await audit(page);
});

test("keyboard focus is visible on the dashboard controls", async ({ page, mock }) => {
  mock.dashboard = stamp(readFixture("dashboard-mixed"));
  await page.goto("/");
  await expect(page.locator(".tile")).toHaveCount(8);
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
