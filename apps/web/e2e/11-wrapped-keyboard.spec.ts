import { expect, test } from "./mock-api";
import { openPersona, screenHeading, shownTitles, skippedIds } from "./wrapped-helpers";

// The story player (§13.3) is fully usable from the keyboard: ArrowRight/Space forward, ArrowLeft back, Home/End,
// Escape back to /wrapped. Each change moves focus to the screen's h1 and is announced in a polite live region.

const live = "[data-wrapped] [aria-live=polite]";

test("arrows, Space, Home and End move between screens, focus the h1 and announce the change", async ({ page, mock }) => {
  const view = await openPersona(page, mock, "full");
  const titles = shownTitles(view);
  expect(titles).toHaveLength(11);

  await page.keyboard.press("ArrowRight");
  await expect(screenHeading(page)).toHaveText(titles[1] ?? "");
  await expect(screenHeading(page)).toBeFocused();
  await expect(page.locator(live)).toHaveText(`Screen 2 of 11: ${titles[1]}`);

  await page.keyboard.press(" ");
  await expect(screenHeading(page)).toHaveText(titles[2] ?? "");
  await expect(screenHeading(page)).toBeFocused();
  await expect(page.locator(live)).toHaveText(`Screen 3 of 11: ${titles[2]}`);

  await page.keyboard.press("ArrowLeft");
  await expect(screenHeading(page)).toHaveText(titles[1] ?? "");
  await expect(screenHeading(page)).toBeFocused();

  await page.keyboard.press("End");
  await expect(screenHeading(page)).toHaveText(titles[10] ?? "");
  await expect(screenHeading(page)).toBeFocused();
  await expect(page.locator(live)).toHaveText(`Screen 11 of 11: ${titles[10]}`);
  // The last screen is the end: no wrap-around, no autoplay.
  await page.keyboard.press("ArrowRight");
  await expect(screenHeading(page)).toHaveText(titles[10] ?? "");

  await page.keyboard.press("Home");
  await expect(screenHeading(page)).toHaveText(titles[0] ?? "");
  await expect(screenHeading(page)).toBeFocused();
  await expect(page.locator(live)).toHaveText(`Screen 1 of 11: ${titles[0]}`);
  await page.keyboard.press("ArrowLeft");
  await expect(screenHeading(page)).toHaveText(titles[0] ?? "");

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/wrapped$/);
  await expect(page.getByRole("heading", { level: 1, name: "Wrapped" })).toBeVisible();
});

test("the player does not advance on its own", async ({ page, mock }) => {
  const view = await openPersona(page, mock, "full");
  await page.waitForTimeout(1500);
  await expect(screenHeading(page)).toHaveText(shownTitles(view)[0] ?? "");
});

test("skipped screens are never reachable by keys, buttons or the progress list", async ({ page, mock }) => {
  const view = await openPersona(page, mock, "quiet");
  const titles = shownTitles(view);
  expect(skippedIds(view).length).toBeGreaterThan(0);
  const progress = page.getByRole("navigation", { name: "Story progress" }).getByRole("button");
  await expect(progress).toHaveCount(titles.length);

  const visited: string[] = [];
  const seenIds: string[] = [];
  for (let i = 0; i < titles.length + 2; i += 1) {
    visited.push((await screenHeading(page).textContent()) ?? "");
    seenIds.push((await page.locator("[data-wrapped] [data-screen]").getAttribute("data-screen")) ?? "");
    await page.keyboard.press("ArrowRight");
  }
  expect([...new Set(visited)]).toEqual(titles);
  for (const id of skippedIds(view)) expect(seenIds).not.toContain(id);

  // Buttons: Previous walks back over shown screens only.
  const back: string[] = [];
  for (let i = 0; i < titles.length; i += 1) {
    back.push((await screenHeading(page).textContent()) ?? "");
    if (i < titles.length - 1) await page.getByRole("button", { name: "Previous", exact: true }).click();
  }
  expect(back).toEqual([...titles].reverse());
  await expect(page.getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
});

test("visible buttons and the progress list move too; aria-current marks the screen", async ({ page, mock }) => {
  const view = await openPersona(page, mock, "full");
  const titles = shownTitles(view);
  const progress = page.getByRole("navigation", { name: "Story progress" });
  await expect(progress.locator("[aria-current=step]")).toHaveAccessibleName(`Screen 1 of 11: ${titles[0]}`);

  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(screenHeading(page)).toHaveText(titles[1] ?? "");
  await expect(screenHeading(page)).toBeFocused();
  await expect(progress.locator("[aria-current=step]")).toHaveAccessibleName(`Screen 2 of 11: ${titles[1]}`);

  await progress.getByRole("button", { name: `Screen 6 of 11: ${titles[5]}` }).click();
  await expect(screenHeading(page)).toHaveText(titles[5] ?? "");
  await expect(screenHeading(page)).toBeFocused();
  await expect(progress.locator("[aria-current=step]")).toHaveCount(1);

  // Space on a focused button activates that button once (native behaviour); the player does not add a second step.
  await page.getByRole("button", { name: "Next", exact: true }).focus();
  await page.keyboard.press(" ");
  await expect(screenHeading(page)).toHaveText(titles[6] ?? "");
  await expect(screenHeading(page)).toBeFocused();
});

test("key presses with a modifier are left to the browser", async ({ page, mock }) => {
  const view = await openPersona(page, mock, "full");
  await page.keyboard.press("Control+ArrowRight");
  await page.keyboard.press("Alt+End");
  await expect(screenHeading(page)).toHaveText(shownTitles(view)[0] ?? "");
  await expect(page.locator(live)).toHaveText("");
});

test("the summary screen offers Replay, Print and a Share link to the composer, and no image download of its own", async ({ page, mock }) => {
  await page.addInitScript(() => {
    (window as unknown as { __printed: number }).__printed = 0;
    window.print = () => {
      (window as unknown as { __printed: number }).__printed += 1;
    };
  });
  const view = await openPersona(page, mock, "full");
  const titles = shownTitles(view);
  await page.keyboard.press("End");
  await expect(screenHeading(page)).toHaveText(titles[10] ?? "");
  // Sharing happens in the composer (P6), never straight from the player: Share is a link to it, not an action here.
  await expect(page.getByRole("button", { name: /share/i })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Share", exact: true })).toHaveAttribute("href", "/wrapped/wr-full/share");
  await expect(page.getByRole("button", { name: /download|png/i })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /download|png/i })).toHaveCount(0);

  await page.getByRole("button", { name: "Print" }).click();
  expect(await page.evaluate(() => (window as unknown as { __printed: number }).__printed)).toBe(1);

  await page.getByRole("button", { name: "Replay" }).click();
  await expect(screenHeading(page)).toHaveText(titles[0] ?? "");
  await expect(screenHeading(page)).toBeFocused();
});

// Record stamps mark personal records only, on exactly three screens; the other eight carry none.
const STAMPED = ["busiest_day", "longest_streak", "busiest_month"];

for (const persona of ["full", "partial"] as const) {
  test(`${persona}: a record stamp appears only on the busiest day, longest streak and busiest month`, async ({ page, mock }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const view = await openPersona(page, mock, persona);
    const stamped: string[] = [];
    let screens = 0;
    for (let i = 0; i < shownTitles(view).length; i += 1) {
      if (i > 0) await page.keyboard.press("ArrowRight");
      await expect(screenHeading(page)).toHaveText(shownTitles(view)[i] ?? "");
      screens += 1;
      const id = (await page.locator("[data-wrapped] [data-screen]").getAttribute("data-screen")) ?? "";
      const stamp = page.locator("[data-wrapped] [data-record-stamp]");
      if ((await stamp.count()) > 0) {
        stamped.push(id);
        await expect(stamp).toHaveCount(1);
        await expect(stamp).toHaveText(/^RECORD · /);
        // Personal records only: no ranking against other people, no percentiles.
        await expect(stamp).not.toHaveText(/top|rank|%|percentile/i);
      }
    }
    expect(screens).toBe(persona === "full" ? 11 : shownTitles(view).length);
    expect([...stamped].sort()).toEqual([...STAMPED].sort());
  });
}
