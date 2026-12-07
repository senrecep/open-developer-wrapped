import type { Page } from "@playwright/test";
import { expect, readFixture, stamp, test } from "./mock-api";

// Responsive layout: the headline readings run 6 / 3 / 2 columns at >=1280 / 768-1279 / <768, the monthly and records
// panels stack below 1280, no sideways page scroll down to 320px (the heatmap scrolls inside its own labelled region
// below 600px), and touch targets of at least 44x44.

const tracks = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length);
const columnCount = (page: Page) => tracks(page, ".tiles-headline");
const pageOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function openDashboard(page: Page) {
  await page.goto("/");
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
}

for (const width of [320, 375]) {
  test.describe(`phone width ${width}`, () => {
    test.use({ viewport: { width, height: 800 } });

    test("readings use two columns and the page never scrolls sideways", async ({ page, mock }) => {
      mock.dashboard = stamp(readFixture("dashboard-mixed"));
      await openDashboard(page);
      expect(await columnCount(page)).toBe(2);
      expect(await tracks(page, ".tiles-secondary")).toBe(2);
      // The monthly chart and the records stack in one column.
      expect(await tracks(page, ".overview-split")).toBe(1);
      expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
    });
  });
}

test.describe("phone width", () => {
  test.use({ viewport: { width: 375, height: 800 } });

  test("the heatmap scrolls inside its own labelled region", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    const region = page.locator(".heatmap-container .chart-scroll");
    await expect(region).toHaveCount(1);
    await expect(region).toHaveAttribute("role", "region");
    await expect(region).toHaveAttribute("aria-label", /scrolls sideways/);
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
      if (path === "/") await expect(page.locator(".tiles > .tile")).toHaveCount(9);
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
  test.use({ viewport: { width: 1024, height: 1000 } });

  test("readings use three columns, the monthly row stacks and the page fits", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    expect(await columnCount(page)).toBe(3);
    expect(await tracks(page, ".overview-split")).toBe(1);
    // Wide enough for the whole calendar: no inner scroll region.
    await expect(page.locator(".heatmap-container .chart-scroll")).toHaveCount(0);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
  });
});

test.describe("desktop width", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("readings use six columns and the monthly chart sits beside the records", async ({ page, mock }) => {
    mock.dashboard = stamp(readFixture("dashboard-mixed"));
    await openDashboard(page);
    expect(await columnCount(page)).toBe(6);
    expect(await tracks(page, ".overview-split")).toBe(2);
    const tops = await page.locator(".tiles-headline > .tile").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    expect(new Set(tops).size).toBe(1);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
  });
});
