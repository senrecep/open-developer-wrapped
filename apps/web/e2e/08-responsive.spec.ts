import type { Page } from "@playwright/test";
import { expect, readFixture, stamp, test } from "./mock-api";

// Responsive layout (report §13.7): one column with a 2×4 tile grid below 640px, two columns up to 1024px, no
// sideways page scroll (charts scroll inside their own region instead), and touch targets of at least 44×44.

const tracks = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length);
const columnCount = (page: Page) => tracks(page, ".tiles");

async function openDashboard(page: Page) {
  await page.goto("/");
  await expect(page.locator(".tile")).toHaveCount(8);
}

test.describe("phone width", () => {
  test.use({ viewport: { width: 375, height: 800 } });

  test("tiles form a 2×4 grid and the page never scrolls sideways", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    expect(await columnCount(page)).toBe(2);
    // Below 640px the chart panels stack in one column.
    expect(await tracks(page, ".panels")).toBe(1);
    const tops = await page.locator(".tile").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    expect(new Set(tops).size).toBe(4);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("the heatmap scrolls inside its own region", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    const region = page.locator(".heatmap-container .chart-scroll");
    await expect(region).toHaveCount(1);
    const dims = await region.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, overflowX: getComputedStyle(el).overflowX }));
    expect(dims.scroll).toBeGreaterThan(dims.client);
    expect(dims.overflowX).toBe("auto");
    await region.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    expect(await region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  });

  for (const path of ["/", "/repos", "/identity", "/about-data"]) {
    test(`touch targets on ${path} are at least 44×44`, async ({ page, mock }) => {
      mock.dashboard = stamp(readFixture("dashboard-mixed"));
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      if (path === "/") await expect(page.locator(".tile")).toHaveCount(8);
      if (path === "/repos") await expect(page.getByRole("table", { name: "Repositories" })).toBeVisible();
      if (path === "/identity") await expect(page.getByRole("table", { name: "Suggested aliases" })).toBeVisible();
      const small = await page
        .locator("button, a[href], select, input:not([type=hidden]), summary, [role=button]")
        .evaluateAll((els) =>
          els
            .filter((el) => {
              const s = getComputedStyle(el);
              return s.display !== "none" && s.visibility !== "hidden" && !el.closest(".sr-only");
            })
            .map((el) => {
              // A checkbox or radio counts through the label that wraps it, which is what a finger hits.
              const target = (el as HTMLInputElement).type === "checkbox" || (el as HTMLInputElement).type === "radio" ? (el.closest("label") ?? el) : el;
              const r = target.getBoundingClientRect();
              return { what: `${el.tagName.toLowerCase()} ${(el.textContent ?? "").trim().slice(0, 40) || el.getAttribute("aria-label") || ""}`, w: Math.round(r.width), h: Math.round(r.height) };
            })
            .filter((t) => t.w > 0 && t.h > 0 && (t.w < 44 || t.h < 44)),
        );
      expect(small).toEqual([]);
    });
  }
});

test.describe("tablet width", () => {
  test.use({ viewport: { width: 800, height: 1000 } });

  test("tiles and chart panels use two columns and the page fits", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    expect(await columnCount(page)).toBe(2);
    expect(await tracks(page, ".panels")).toBe(2);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test.describe("desktop width", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("tiles use four columns", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    expect(await columnCount(page)).toBe(4);
  });
});
