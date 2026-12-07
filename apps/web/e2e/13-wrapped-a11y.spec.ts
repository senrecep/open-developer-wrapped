import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "./mock-api";
import { forEachScreen, openPersona, storeReport, PERSONAS } from "./wrapped-helpers";

// WCAG 2.2 AA (§13.6) on every screen of the full, quiet and partial personas in light and dark, plus the empty state
// and the list.

async function audit(page: Page, where: string) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const summary = result.violations.map((v) => ({ where, id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.join(" ")) }));
  expect(summary).toEqual([]);
}

const RUNS = (["full", "quiet", "partial"] as const).flatMap((persona) => (["light", "dark"] as const).map((scheme) => ({ persona, scheme })));

for (const run of RUNS) {
  test(`${run.persona} (${run.scheme}): every screen has no WCAG 2.2 AA violations`, async ({ page, mock }) => {
    await page.emulateMedia({ colorScheme: run.scheme, reducedMotion: "reduce" });
    const view = await openPersona(page, mock, run.persona);
    await forEachScreen(page, view, async (title) => audit(page, title));
  });
}

test("the player's controls carry their accessible names", async ({ page, mock }) => {
  await openPersona(page, mock, "partial");
  await expect(page.getByRole("navigation", { name: "Story progress" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeVisible();
  await expect(page.locator("[data-wrapped] [aria-live=polite]")).toHaveCount(1);
  await expect(page.getByRole("link", { name: /^About this number/ })).toHaveAttribute("href", /^\/about-data#/);
  // The welcome sheet names its code hosts in words: no avatar, no badge, no image.
  await expect(page.locator("[data-wrapped] [data-screen] svg[role=img]")).toHaveCount(0);
  await expect(page.locator("[data-wrapped] img")).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  // An unavailable figure is a named group that says "Not available", never 0.
  const na = page.locator("[data-wrapped] [data-figure=unavailable]").first();
  await expect(na).toHaveAttribute("aria-label", /Not available/);
  await expect(na).toContainText("Not available");
  await expect(na).not.toContainText(/(^|\s)0(\s|$)/);
  await expect(na).toHaveClass(/wr-hatch/);
  // A lower bound shows "≥".
  await expect(page.locator("[data-wrapped] [data-figure=lower_bound]").first()).toContainText("≥ 640");
});

test("partial coverage: the overlap legend is scoped to the collected data, the full persona's is not", async ({ page, mock }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const name of ["partial", "full"] as const) {
    const view = PERSONAS[name];
    const providers = view.screens.find((s) => s.id === "providers");
    if (providers?.state !== "shown") throw new Error(`${name} has no providers screen`);
    let checked = false;
    await openPersona(page, mock, name);
    await forEachScreen(page, view, async (title) => {
      if (title !== providers.screen.title) return;
      checked = true;
      const note = page.locator("[data-wrapped] [data-venn-note]");
      if (name === "partial") {
        await expect(note).toBeVisible();
        await expect(note).toHaveText(/^In the data that could be collected/);
      } else {
        await expect(note).toHaveCount(0);
      }
    });
    expect(checked).toBe(true);
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`the empty state and the Wrapped list have no violations (${scheme})`, async ({ page, mock }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.goto(storeReport(mock, "none", PERSONAS.no_data));
    await expect(page.getByRole("link", { name: "Connect a provider" })).toHaveAttribute("href", "/connections");
    await audit(page, "no_data");
    mock.wrappedList = { ...mock.wrappedList, reports: [{ id: "wr-full", kind: "wrapped", periodLabel: "2025", periodStart: "2025-01-01", periodEnd: "2025-12-31", createdAt: "2026-01-02T10:00:00.000Z" }] };
    await page.goto("/wrapped");
    await expect(page.getByRole("heading", { level: 1, name: "Wrapped" })).toBeVisible();
    await expect(page.getByRole("link", { name: "2025", exact: true })).toBeVisible();
    await audit(page, "/wrapped");
  });
}
