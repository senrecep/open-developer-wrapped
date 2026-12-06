import type { Page } from "@playwright/test";
import type { WrappedViewModel } from "../src/api-client";
import { shownScreens } from "../src/wrapped/model";
import { wrappedFull } from "./fixtures/wrapped-full";
import { wrappedMonthly } from "./fixtures/wrapped-monthly";
import { wrappedNoData } from "./fixtures/wrapped-no-data";
import { wrappedPartial } from "./fixtures/wrapped-partial";
import { wrappedQuiet } from "./fixtures/wrapped-quiet";
import { expect, type MockApi } from "./mock-api";

export const PERSONAS = { full: wrappedFull, quiet: wrappedQuiet, partial: wrappedPartial, no_data: wrappedNoData, monthly: wrappedMonthly } satisfies Record<string, WrappedViewModel>;
export type PersonaName = keyof typeof PERSONAS;

/** The titles of the screens the player can reach, in order (slots with state 'shown'). */
export const shownTitles = (view: WrappedViewModel): string[] => shownScreens(view).map((s) => s.title);

/** The titles of skipped slots' screens never exist in the view; their ids are what must stay unreachable. */
export const skippedIds = (view: WrappedViewModel): string[] => view.screens.filter((s) => s.state === "skipped").map((s) => s.id);

/** Stores `view` as snapshot `wr-<name>` in the mock and returns its path. */
export function storeReport(mock: MockApi, name: string, view: WrappedViewModel, stale: { stale: boolean; reason: "data_changed" | "schema_changed" | null } = { stale: false, reason: null }): string {
  const id = `wr-${name}`;
  mock.wrappedReports[id] = { meta: { id, kind: view.kind, createdAt: "2026-01-02T10:00:00.000Z", config: { year: 2025 } }, view, stale };
  return `/wrapped/${id}`;
}

/** Opens persona `name` in the player and waits for its first screen. */
export async function openPersona(page: Page, mock: MockApi, name: PersonaName): Promise<WrappedViewModel> {
  const view = PERSONAS[name];
  await page.goto(storeReport(mock, name, view));
  const [first] = shownTitles(view);
  if (first) await expect(page.getByRole("heading", { level: 1, name: first })).toBeVisible();
  return view;
}

/** The h1 of the current screen. */
export const screenHeading = (page: Page) => page.locator("[data-wrapped] [data-screen] h1");

/** Visits every shown screen in order (ArrowRight between them) and calls `each` on each one. */
export async function forEachScreen(page: Page, view: WrappedViewModel, each: (title: string, index: number) => Promise<void>): Promise<void> {
  const titles = shownTitles(view);
  for (const [i, title] of titles.entries()) {
    if (i > 0) await page.keyboard.press("ArrowRight");
    await expect(screenHeading(page)).toHaveText(title);
    await each(title, i);
  }
}
