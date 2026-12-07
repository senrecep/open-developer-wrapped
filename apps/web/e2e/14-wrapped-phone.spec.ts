import type { Page } from "@playwright/test";
import { expect, test } from "./mock-api";
import { forEachScreen, openPersona } from "./wrapped-helpers";

// Phone layout (§13.6): at 390×844 no screen scrolls sideways, the giant reading fits inside the viewport, and every
// control under [data-wrapped] is a touch target of at least 44×44.

test.use({ viewport: { width: 390, height: 844 } });

async function smallTargets(page: Page, scope: string) {
  return page.locator(`${scope} :is(button, a[href], select, input:not([type=hidden]), summary, [role=button])`).evaluateAll((els) =>
    els
      .filter((el) => {
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && !el.closest(".sr-only");
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { what: `${el.tagName.toLowerCase()} ${(el.textContent ?? "").trim().slice(0, 40) || el.getAttribute("aria-label") || ""}`, w: Math.round(r.width), h: Math.round(r.height) };
      })
      .filter((t) => t.w > 0 && t.h > 0 && (t.w < 44 || t.h < 44)),
  );
}

/** Readings (the inline number itself, not its block), titles and stamps whose box pokes out of the viewport sideways. */
const outside = (page: Page) =>
  page.locator("[data-wrapped] :is(.wr-count, number-flow-react, .wr-title, .record-stamp, .wr-band, .wr-chart)").evaluateAll((els) =>
    els
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { what: `${el.className} ${(el.textContent ?? "").trim().slice(0, 30)}`, left: Math.floor(r.left), right: Math.ceil(r.right) };
      })
      .filter((b) => b.left < 0 || b.right > document.documentElement.clientWidth),
  );

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const persona of ["full", "partial", "quiet"] as const) {
  test(`${persona}: no horizontal scroll and 44px targets on every screen at 390×844`, async ({ page, mock }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const view = await openPersona(page, mock, persona);
    let screens = 0;
    await forEachScreen(page, view, async (title) => {
      screens += 1;
      expect(await overflow(page), `overflow on ${title}`).toBeLessThanOrEqual(0);
      expect(await outside(page), `outside the viewport on ${title}`).toEqual([]);
      expect(await smallTargets(page, "[data-wrapped]"), `small targets on ${title}`).toEqual([]);
    });
    if (persona === "full") expect(screens).toBe(11);
    await expectOneRowProgress(page, view);
  });
}

/** On a phone the progress is one row of segments (one per screen) inside its own box, with "n / m" beside it. */
async function expectOneRowProgress(page: Page, view: { screens: readonly { state: string }[] }) {
  const meter = await page.locator("[data-wrapped] .wr-progress .wr-meter").evaluate((el) => {
    const segs = [...el.querySelectorAll(".wr-seg")].map((s) => s.getBoundingClientRect());
    const box = el.getBoundingClientRect();
    return {
      count: segs.length,
      rows: new Set(segs.map((r) => Math.round(r.top + r.height / 2))).size,
      inside: segs.every((r) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      scroll: el.scrollWidth,
      client: el.clientWidth,
      dotsShown: getComputedStyle(el.parentElement?.querySelector(".wr-dots") ?? el).display !== "none",
    };
  });
  expect(meter.count).toBe(view.screens.filter((s) => s.state === "shown").length);
  expect(meter.rows, "progress segments on one row").toBe(1);
  expect(meter.inside).toBe(true);
  expect(meter.scroll).toBeLessThanOrEqual(meter.client);
  expect(meter.dotsShown, "the 44px jump list is hidden on a phone").toBe(false);
  await expect(page.locator("[data-wrapped] .wr-meter-text")).toHaveText(/^\d+ \/ \d+$/);
}

test("the progress is one row at 320×640", async ({ page, mock }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const view = await openPersona(page, mock, "full");
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  await expectOneRowProgress(page, view);
});

test("the Wrapped list fits a phone and its controls are 44px", async ({ page, mock }) => {
  mock.wrappedList = { ...mock.wrappedList, reports: [{ id: "wr-a", kind: "wrapped", periodLabel: "2025", periodStart: "2025-01-01", periodEnd: "2025-12-31", createdAt: "2026-01-02T10:00:00.000Z" }] };
  await page.goto("/wrapped");
  await expect(page.getByRole("button", { name: "Create Wrapped" })).toBeVisible();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
  expect(await smallTargets(page, "[data-wrapped-list]")).toEqual([]);
});
