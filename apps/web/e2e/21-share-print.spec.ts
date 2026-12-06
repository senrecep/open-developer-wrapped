import type { Page } from "@playwright/test";
import { SHARE_REPORT_ID } from "./fixtures/share-wrapped";
import { expect, test } from "./mock-api";

// Print / Save as PDF (§11.5): the print stylesheet leaves only the card on the page. The app's navigation, the
// options, the export buttons and the checklist are hidden; the card stays visible at full width.

async function openComposer(page: Page): Promise<void> {
  await page.goto(`/wrapped/${SHARE_REPORT_ID}/share`);
  await expect(page.locator("[data-share-preview] svg[data-share-card]")).toBeVisible();
  await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
}

for (const size of [
  { radio: "Story 1080×1920", id: "story" },
  { radio: "Landscape 1200×630", id: "landscape" },
  { radio: "Square 1080×1080", id: "square" },
] as const) {
  test(`printing the ${size.id} card hides every control and keeps the card`, async ({ page }) => {
    await openComposer(page);
    await page.getByRole("radio", { name: size.radio }).check();
    const card = page.locator(`[data-share-preview] svg[data-share-card=${size.id}]`);
    await expect(card).toBeVisible();

    await page.emulateMedia({ media: "print" });
    await expect(card).toBeVisible();
    await expect(page.locator("header.topbar")).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "Share this Wrapped" })).toBeHidden();
    await expect(page.getByRole("form", { name: "Share options" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Download PNG" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Print / Save as PDF" })).toBeHidden();
    await expect(page.locator("[data-share-checklist]")).toBeHidden();
    // Only the card is visible inside the share root: no visible text outside the SVG.
    const visibleOutside = await page.evaluate(() => {
      const root = document.querySelector("[data-share-root]");
      if (!root) return ["no share root"];
      return [...root.querySelectorAll<HTMLElement>("*")]
        .filter((el) => !el.closest("svg") && el.childElementCount === 0 && (el.textContent ?? "").trim() !== "")
        .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden")
        .map((el) => (el.textContent ?? "").trim());
    });
    expect(visibleOutside).toEqual([]);
    const box = await card.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(200);
    expect(box?.height ?? 0).toBeGreaterThan(100);

    await page.emulateMedia({ media: "screen" });
    await expect(page.getByRole("button", { name: "Download PNG" })).toBeVisible();
  });
}

test("the Print button opens the browser's print dialog", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __printed: number }).__printed = 0;
    window.print = () => {
      (window as unknown as { __printed: number }).__printed += 1;
    };
  });
  await openComposer(page);
  await page.getByRole("button", { name: "Print / Save as PDF" }).click();
  expect(await page.evaluate(() => (window as unknown as { __printed: number }).__printed)).toBe(1);
});

test("printing while the card is being rebuilt never prints the stale card (WP-1)", async ({ page }) => {
  await openComposer(page);
  // Hold the next share request so the preview stays busy with the previous card.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/share/**", async (route) => {
    await held;
    await route.fallback();
  });
  await page.getByRole("radio", { name: "Square 1080×1080" }).check();
  const options = page.getByRole("form", { name: "Share options" });
  await options.getByRole("checkbox").first().click();
  const preview = page.locator("[data-share-preview]");
  await expect(preview).toHaveAttribute("aria-busy", "true");
  const staleCard = preview.locator("svg[data-share-card]");
  await expect(staleCard).toBeVisible();

  await page.emulateMedia({ media: "print" });
  await expect(staleCard).toBeHidden();
  await page.emulateMedia({ media: "screen" });
  release();
  await expect(preview).toHaveAttribute("aria-busy", "false");
  await page.emulateMedia({ media: "print" });
  await expect(preview.locator("svg[data-share-card]")).toBeVisible();
});
