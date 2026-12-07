import type { Page } from "@playwright/test";
import { expect, test } from "./mock-api";
import { forEachScreen, openPersona, type PersonaName } from "./wrapped-helpers";

// Reduced motion (§13.6): with prefers-reduced-motion: reduce nothing under [data-wrapped] moves. No element has a
// transform (the static record stamp's tilt aside), no animation runs, and counted numbers show their final value
// from the first paint. Without the preference the sheet enters once and NumberFlow animates the digits.

/** Elements whose static transform is part of the design and never animated. */
const STATIC_TRANSFORMS = [".record-stamp"];

/**
 * Records, every frame from the first paint on, each count-up whose NumberFlow value differs from its final text.
 * NumberFlow draws into a shadow root, so the shown value is read from the host element's data (number-flow 0.6).
 */
async function watchCountUps(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __countUpMismatches: string[] }).__countUpMismatches = seen;
    const tick = () => {
      for (const el of document.querySelectorAll("[data-countup]")) {
        const host = el.querySelector("number-flow-react") as (Element & { _data?: { valueAsString?: string } }) | null;
        const shown = host?._data?.valueAsString;
        const final = el.getAttribute("data-final");
        if (shown !== undefined && shown !== final) seen.push(`${shown} != ${final}`);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** The value each count-up shows now, next to its final text. */
const countUps = (page: Page) =>
  page.locator("[data-wrapped] [data-countup]").evaluateAll((els) =>
    els.map((e) => {
      const host = e.querySelector("number-flow-react") as (Element & { _data?: { valueAsString?: string } }) | null;
      return [host?._data?.valueAsString ?? null, e.getAttribute("data-final")];
    }),
  );

async function motionProblems(page: Page): Promise<string[]> {
  return page.evaluate((staticTransforms) => {
    const root = document.querySelector("[data-wrapped]");
    if (!root) return ["no [data-wrapped] root"];
    const problems: string[] = [];
    for (const el of [root, ...root.querySelectorAll("*")]) {
      const s = getComputedStyle(el);
      const what = `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`;
      if (s.transform !== "none" && !staticTransforms.some((sel) => el.matches(sel))) problems.push(`${what} transform ${s.transform}`);
      for (const name of s.animationName.split(",").map((n) => n.trim())) {
        if (name !== "none") problems.push(`${what} animation ${name}`);
      }
      if (s.transitionDuration.split(",").some((d) => parseFloat(d) > 0)) problems.push(`${what} transition ${s.transitionProperty}`);
    }
    return problems;
  }, STATIC_TRANSFORMS);
}

/** Every running animation, the ones inside NumberFlow's shadow roots included. */
const runningAnimations = (page: Page) =>
  page.evaluate(() => {
    let n = document.getAnimations().length;
    for (const host of document.querySelectorAll("number-flow-react")) n += host.shadowRoot?.getAnimations().length ?? 0;
    return n;
  });

for (const persona of ["full", "partial"] as const satisfies readonly PersonaName[]) {
  test(`${persona}: nothing moves and every number is final at first paint under reduced motion`, async ({ page, mock }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await watchCountUps(page);
    const view = await openPersona(page, mock, persona);
    let counted = 0;
    await forEachScreen(page, view, async (_title, i) => {
      if (i > 0) expect(await runningAnimations(page)).toBe(0);
      expect(await motionProblems(page)).toEqual([]);
      const values = await countUps(page);
      for (const [shown, final] of values) expect(shown).toBe(final);
      counted += values.length;
    });
    expect(counted).toBeGreaterThan(0);
    expect(await page.evaluate(() => (window as unknown as { __countUpMismatches: string[] }).__countUpMismatches)).toEqual([]);
  });
}

test("without a reduced-motion preference the sheet enters and numbers count up to the server's display string", async ({ page, mock }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openPersona(page, mock, "full");
  await page.keyboard.press("ArrowRight");
  const lead = page.locator("[data-wrapped] [data-figure=value] [data-countup]").first();
  const final = await lead.getAttribute("data-final");
  expect(final).toBe("1,284");
  // Right after the change the digits themselves are rolling (not only the sheet's entrance).
  // The target is set on the next frame, so wait (briefly) for the roll to start.
  const digits = () => lead.evaluate((el) => el.querySelector("number-flow-react")?.shadowRoot?.getAnimations().length ?? 0);
  await expect.poll(digits, { timeout: 1000, intervals: [16, 16, 32, 50, 100] }).toBeGreaterThan(0);
  await expect.poll(async () => (await countUps(page))[0]?.[0]).toBe(final);
  // The value assistive technology reads is the final one, never an intermediate frame.
  await expect(lead.locator("xpath=following-sibling::*[1]")).toHaveText(final ?? "");
});
