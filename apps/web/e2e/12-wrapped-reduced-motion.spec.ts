import type { Page } from "@playwright/test";
import { expect, test } from "./mock-api";
import { forEachScreen, openPersona, type PersonaName } from "./wrapped-helpers";

// Reduced motion (§13.6): with prefers-reduced-motion: reduce nothing under [data-wrapped] moves. Every element has
// a computed transform of 'none' and no animation other than an opacity cross-fade, and counted numbers show their
// final value from the first paint.

/** Animations allowed under reduced motion: opacity-only cross-fades. */
const OPACITY_ONLY = new Set(["none", "wr-fade"]);

/** Records, from the first paint on, every count-up whose text ever differs from its final value. */
async function watchCountUps(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __countUpMismatches: string[] }).__countUpMismatches = seen;
    const check = (el: Element) => {
      const final = el.getAttribute("data-final");
      if (final !== null && el.textContent !== final) seen.push(`${el.textContent} != ${final}`);
    };
    const scan = (root: ParentNode) => root.querySelectorAll("[data-countup]").forEach(check);
    new MutationObserver((records) => {
      for (const r of records) {
        const target = r.target instanceof Element ? r.target : r.target.parentElement;
        const host = target?.closest("[data-countup]");
        if (host) check(host);
        r.addedNodes.forEach((n) => {
          if (n instanceof Element) {
            if (n.matches("[data-countup]")) check(n);
            scan(n);
          }
        });
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
}

async function motionProblems(page: Page): Promise<string[]> {
  return page.evaluate((allowed) => {
    const root = document.querySelector("[data-wrapped]");
    if (!root) return ["no [data-wrapped] root"];
    const problems: string[] = [];
    for (const el of [root, ...root.querySelectorAll("*")]) {
      const s = getComputedStyle(el);
      const what = `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`;
      if (s.transform !== "none") problems.push(`${what} transform ${s.transform}`);
      for (const name of s.animationName.split(",").map((n) => n.trim())) {
        if (!allowed.includes(name)) problems.push(`${what} animation ${name}`);
      }
      if (s.transitionDuration.split(",").some((d) => parseFloat(d) > 0)) problems.push(`${what} transition ${s.transitionProperty}`);
    }
    return problems;
  }, [...OPACITY_ONLY]);
}

for (const persona of ["full", "partial"] as const satisfies readonly PersonaName[]) {
  test(`${persona}: nothing moves and every number is final at first paint under reduced motion`, async ({ page, mock }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await watchCountUps(page);
    const view = await openPersona(page, mock, persona);
    let counted = 0;
    await forEachScreen(page, view, async () => {
      expect(await motionProblems(page)).toEqual([]);
      const values = await page.locator("[data-wrapped] [data-countup]").evaluateAll((els) => els.map((e) => [e.textContent, e.getAttribute("data-final")]));
      for (const [text, final] of values) expect(text).toBe(final);
      counted += values.length;
    });
    expect(counted).toBeGreaterThan(0);
    expect(await page.evaluate(() => (window as unknown as { __countUpMismatches: string[] }).__countUpMismatches)).toEqual([]);
  });
}

test("without a reduced-motion preference numbers count up and end on the server's display string", async ({ page, mock }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await watchCountUps(page);
  await openPersona(page, mock, "full");
  await page.keyboard.press("ArrowRight");
  const lead = page.locator("[data-wrapped] [data-figure=value] [data-countup]").first();
  const final = await lead.getAttribute("data-final");
  expect(final).toBe("1,284");
  await expect(lead).toHaveText(final ?? "");
  // The intermediate frames really were different from the final value (an animation happened).
  expect((await page.evaluate(() => (window as unknown as { __countUpMismatches: string[] }).__countUpMismatches)).length).toBeGreaterThan(0);
});
