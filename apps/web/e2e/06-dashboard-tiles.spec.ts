import type { Locator, Page } from "@playwright/test";
import { expect, providerFixture, readFixture, stamp, test, type MockApi } from "./mock-api";

// Dashboard tile states (report §13.5): every state must be told apart by text and shape, never by colour alone.

const { provider } = providerFixture();

interface MixedFixture {
  kpis: Array<{ id: string; label: string; state: { kind: string } & Record<string, unknown> }>;
  heatmap: { activity: unknown; contributions: unknown };
}

const mixed = () => stamp(readFixture<MixedFixture>("dashboard-mixed"));
const STATES = ["value", "zero", "partial", "unavailable", "not_collected", "identity_unresolved"] as const;

/** The first tile of a state (the fixture has at least one of each). */
const tileOf = (page: Page, kind: string): Locator => page.locator(`.tile[data-state="${kind}"]`).first();

async function openDashboard(page: Page, mock: MockApi, model: unknown = mixed()) {
  mock.dashboard = model;
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
}

test("fixture has one tile of every state", () => {
  const kinds = new Set(mixed().kpis.map((k) => k.state.kind));
  for (const s of STATES) expect(kinds.has(s), `dashboard-mixed has a ${s} tile`).toBe(true);
  expect(mixed().heatmap.contributions).toBeNull();
});

test("each tile state says what it is in words", async ({ page, mock }) => {
  await openDashboard(page, mock);

  await expect(tileOf(page, "value")).toContainText("1,234");

  const zero = tileOf(page, "zero");
  await expect(zero.locator(".tile-value")).toHaveText("0");
  await expect(zero).toContainText("None in this period");

  const partial = tileOf(page, "partial");
  // A lower bound: the ochre mark, "≥" and the number; screen readers hear "at least 12".
  await expect(partial.locator(".tile-value .num")).toHaveText("12");
  await expect(partial.locator(".tile-value")).toContainText("≥");
  await expect(partial.locator(".tile-value .sr-only")).toHaveText("at least ");
  await expect(partial.locator(".partial-mark")).toHaveCount(1);
  await expect(partial.getByText("octo-org/legacy-tools")).toBeHidden();
  await partial.getByText("2 repositories missing").click();
  await expect(partial.getByText("octo-org/legacy-tools")).toBeVisible();

  const unavailable = tileOf(page, "unavailable");
  await expect(unavailable).toContainText(`Not available on ${provider.displayName}`);
  await expect(unavailable).toContainText("The connection lacks the permission needed to read this data.");
  await expect(unavailable).toContainText("Reviews need read access to pull requests.");
  await expect(unavailable).toHaveAttribute("aria-label", new RegExp(`^Reviews given: Not available on ${provider.displayName}\\.`));
  await expect(unavailable.getByRole("link", { name: "Why Reviews given is not available" })).toHaveAttribute("href", "/about-data#reviews");

  const notCollected = tileOf(page, "not_collected");
  await expect(notCollected).toContainText("Not collected");
  await expect(notCollected).toContainText("Needs an opt-in because collecting it takes many requests.");
  const cta = notCollected.getByRole("link", { name: "Turn on line counts" });
  await cta.focus();
  await expect(cta).toBeFocused();

  const identity = tileOf(page, "identity_unresolved");
  await identity.getByRole("link", { name: "Confirm your emails" }).click();
  await expect(page).toHaveURL(/\/identity$/);
  await expect(page.getByRole("heading", { name: "Identity", level: 1 })).toBeVisible();
});

test("tile states differ in shape: dashed outline, hatching, glyph, no number", async ({ page, mock }) => {
  await openDashboard(page, mock);

  const notCollected = tileOf(page, "not_collected");
  expect(await notCollected.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe("dashed");

  const unavailable = tileOf(page, "unavailable");
  expect(await unavailable.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain("repeating-linear-gradient");
  await expect(unavailable.locator("svg.tile-glyph")).toHaveCount(1);
  expect(await unavailable.innerText()).not.toMatch(/\d/);
  await expect(unavailable.locator(".tile-value")).toHaveCount(0);

  // The other states draw no hatching and no dashed border.
  for (const kind of ["value", "zero", "partial", "identity_unresolved"]) {
    const t = tileOf(page, kind);
    expect(await t.evaluate((el) => getComputedStyle(el).backgroundImage), `${kind} background`).toBe("none");
    expect(await t.evaluate((el) => getComputedStyle(el).borderTopStyle), `${kind} border`).not.toBe("dashed");
  }
});

async function tileShots(page: Page): Promise<Buffer[]> {
  const shots: Buffer[] = [];
  for (const kind of STATES) shots.push(await tileOf(page, kind).screenshot({ animations: "disabled" }));
  return shots;
}

function expectPairwiseDistinct(shots: Buffer[], when: string) {
  for (let i = 0; i < shots.length; i++) {
    for (let j = i + 1; j < shots.length; j++) {
      expect(shots[i]!.equals(shots[j]!), `${STATES[i]} and ${STATES[j]} tiles look identical ${when}`).toBe(false);
    }
  }
}

test("the six tile states stay visually distinct without colour", async ({ page, mock }) => {
  await openDashboard(page, mock);
  expectPairwiseDistinct(await tileShots(page), "in colour");

  // Grayscale, forced colours off, and the labels hidden: what is left to tell the states apart is shape and text.
  await page.emulateMedia({ forcedColors: "none" });
  // A style attribute set from script goes through the CSSOM, which the style-src 'self' policy allows.
  await page.evaluate(() => {
    document.documentElement.style.filter = "grayscale(1)";
    for (const el of document.querySelectorAll<HTMLElement>(".tile-label")) el.style.visibility = "hidden";
  });
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).filter)).toBe("grayscale(1)");
  expectPairwiseDistinct(await tileShots(page), "in grayscale with labels hidden");
});

test("the calendar tabs are hidden without contributions and switch locally with them", async ({ page, mock }) => {
  await openDashboard(page, mock);
  await expect(page.getByRole("tablist", { name: "Calendar source" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: /^Daily observations/ })).toContainText("Activity calendar");

  const model = mixed();
  model.heatmap.contributions = readFixture("dashboard-contributions");
  await openDashboard(page, mock, model);
  const tabs = page.getByRole("tablist", { name: "Calendar source" });
  await expect(tabs).toBeVisible();
  const before = mock.callsTo("GET", "/api/dashboard").length;
  await tabs.getByRole("tab", { name: "Contribution calendar" }).click();
  await expect(tabs.getByRole("tab", { name: "Contribution calendar" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "Contribution calendar" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Why the two calendars differ" })).toHaveAttribute("href", "/about-data#contributions");
  // The calendar source is a client-side switch: no new dashboard request.
  expect(mock.callsTo("GET", "/api/dashboard")).toHaveLength(before);
});

test("changing the scope, year or connections asks the server again with those filters", async ({ page, mock }) => {
  await openDashboard(page, mock);
  const dashboardCalls = () => mock.callsTo("GET", "/api/dashboard");
  expect(dashboardCalls().at(-1)?.search.get("scope")).toBeNull();

  await page.getByLabel("Branches counted").selectOption("all_branches");
  await expect.poll(() => dashboardCalls().at(-1)?.search.get("scope")).toBe("all_branches");
  await expect(page).toHaveURL(/scope=all_branches/);

  await page.getByLabel("Year").selectOption("2025");
  await expect.poll(() => dashboardCalls().at(-1)?.search.get("year")).toBe("2025");
  expect(dashboardCalls().at(-1)?.search.get("scope")).toBe("all_branches");

  const chips = page.getByRole("group", { name: "Connections" }).getByRole("button");
  await expect(chips).toHaveCount(2);
  await chips.nth(1).click();
  await expect.poll(() => dashboardCalls().at(-1)?.search.get("connections")).toBe("conn-active");
});

test("empty dashboard points to connecting a code host", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No connections yet" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Connect a code host" })).toHaveAttribute("href", "/connections");
  await expect(page.locator(".tile")).toHaveCount(0);
});
