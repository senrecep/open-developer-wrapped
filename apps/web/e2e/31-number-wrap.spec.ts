import type { Page } from "@playwright/test";
import type { ShareFigure } from "@odw/reports/share";
import type { WrappedViewModel } from "../src/api-client";
import { PUBLIC_NAME, PUBLIC_PAGE, PUBLIC_SHARE, PUBLIC_SLUG, routeEmbeds } from "./fixtures/public-page";
import { wrappedPartial } from "./fixtures/wrapped-partial";
import { expect, type MockApi, test } from "./mock-api";
import { screenHeading, shownTitles, storeReport } from "./wrapped-helpers";

// Figures never break inside a number or a word: the public readings ("≥ 9,330¹") and the giant Wrapped streak
// ("≥ 142 days") keep each number and unit on one line at every width, and nothing scrolls sideways.

/** How many lines the element's text occupies (distinct line tops of its text boxes; a flex item reports one rect). */
const lineCount = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = new Set([...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).map((r) => Math.round(r.top)));
      return { text: (el.textContent ?? "").trim(), lines: tops.size, rects: el.getClientRects().length, width: Math.round(el.getBoundingClientRect().width) };
    }),
  );

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const lowerBound = (value: number): ShareFigure => ({ kind: "exact", value, lowerBound: true });

test.describe("public readings, logged out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const commits of [9330, 12345]) {
    for (const width of [320, 390, 768, 1024, 1280, 1440]) {
      test(`public readings: a lower-bound ${commits} stays on one line at ${width}px`, async ({ page, mock }) => {
        await page.setViewportSize({ width, height: 900 });
        const kpis = PUBLIC_SHARE.kpis.map((k) => (k.id === "commits" ? { ...k, figure: lowerBound(commits) } : k));
        mock.on("GET", `/api/public/${PUBLIC_SLUG}`, () => ({ json: { ...PUBLIC_PAGE, share: { ...PUBLIC_SHARE, kpis } } }));
        await routeEmbeds(page);
        await page.goto(`/p/${PUBLIC_SLUG}`);
        await expect(page.getByRole("heading", { level: 1, name: PUBLIC_NAME })).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const first = page.locator(".reading-row .reading").first();
        await expect(first).toContainText(commits.toLocaleString("en-US"));
        await expect(first.locator(".fn-ref")).toHaveCount(1);

        const nums = await lineCount(page, ".reading-value .num");
        expect(nums.filter((n) => n.lines !== 1 || n.rects !== 1), JSON.stringify(nums)).toEqual([]);
        const clipped = await page.locator(".reading").evaluateAll((els) =>
          els
            .map((el) => ({ text: (el.textContent ?? "").trim(), value: el.querySelector(".reading-value")?.scrollWidth ?? 0, cell: el.clientWidth }))
            .filter((r) => r.value > r.cell),
        );
        expect(clipped).toEqual([]);
        expect(await overflow(page)).toBeLessThanOrEqual(0);
      });
    }
  }
});

function streakView(days: number): WrappedViewModel {
  const screens = wrappedPartial.screens.map((slot) =>
    slot.state === "shown" && slot.screen.id === "longest_streak" ? { ...slot, screen: { ...slot.screen, days, mayBeLonger: true } } : slot,
  );
  return { ...wrappedPartial, screens };
}

async function openStreak(page: Page, mock: MockApi, days: number) {
  const view = streakView(days);
  const titles = shownTitles(view);
  await page.goto(storeReport(mock, `streak-${days}`, view));
  await expect(screenHeading(page)).toHaveText(titles[0] ?? "");
  for (let i = 0; i < titles.indexOf("Longest streak"); i += 1) await page.keyboard.press("ArrowRight");
  await expect(screenHeading(page)).toHaveText("Longest streak");
}

for (const days of [9, 142]) {
  for (const width of [320, 390, 830]) {
    test(`wrapped: a lower-bound ${days}-day streak keeps "days" whole at ${width}px`, async ({ page, mock }) => {
      await page.setViewportSize({ width, height: 900 });
      await openStreak(page, mock, days);
      await page.evaluate(() => document.fonts.ready);
      const count = page.locator("[data-wrapped] .wr-fig-lg .wr-count");
      await expect(count).toHaveAttribute("data-final", new RegExp(`${days}$`));
      // NumberFlow renders its digits in a shadow root; let the count-up settle before measuring.
      await page.waitForTimeout(1500);

      const units = await lineCount(page, "[data-wrapped] .wr-fig-lg .wr-unit");
      expect(units.map((u) => u.text)).toEqual(["days"]);
      expect(units.filter((u) => u.lines !== 1 || u.rects !== 1), JSON.stringify(units)).toEqual([]);
      // The "≥" stays on the line of its number.
      const sameLine = await count.evaluate((el) => {
        const prefix = el.querySelector(".wr-count-prefix")?.getBoundingClientRect();
        const digits = el.querySelector("number-flow-react")?.getBoundingClientRect();
        return prefix && digits ? Math.abs(prefix.bottom - digits.bottom) < digits.height / 2 : false;
      });
      expect(sameLine).toBe(true);
      const box = await count.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: Math.floor(r.left), right: Math.ceil(r.right), viewport: document.documentElement.clientWidth };
      });
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(box.viewport);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
  }
}

// The mechanism, independent of font metrics: when the row is narrower than the figure (Chromium never squeezes it at
// the widths above with these fonts, but other engines and font fallbacks can), the unit must not break inside "days".
test("wrapped: a figure squeezed narrower than its content keeps the unit whole", async ({ page, mock }) => {
  await page.setViewportSize({ width: 830, height: 900 });
  await openStreak(page, mock, 142);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);
  const count = page.locator("[data-wrapped] .wr-fig-lg .wr-count");
  // CSSOM (not an inline style attribute): narrow the figure's line to 30px less than the figure needs.
  await count.evaluate((el) => {
    const host = el.parentElement as HTMLElement;
    host.style.width = `${Math.floor(el.getBoundingClientRect().width) - 30}px`;
  });
  const units = await lineCount(page, "[data-wrapped] .wr-fig-lg .wr-unit");
  expect(units.filter((u) => u.lines !== 1), JSON.stringify(units)).toEqual([]);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});
