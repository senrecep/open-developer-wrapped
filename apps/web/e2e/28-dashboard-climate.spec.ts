import type { Page } from "@playwright/test";
import { CLIMATE_COMMITS, climate } from "./fixtures/climate";
import { expect, test, type MockApi } from "./mock-api";

// The Overview as a climate record: every total on the page adds up to the reading it explains, records are marked
// in the record colour and nothing else is, and the motion stops under reduced motion. Synthetic data only; the
// provider ids come from the providers fixture, never from literals.

const COMMITS = CLIMATE_COMMITS;

async function openOverview(page: Page, mock: MockApi, model: unknown = climate()) {
  mock.dashboard = model;
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: /^Overview 2026/ })).toBeVisible();
  await expect(page.locator(".tiles > .tile")).toHaveCount(9);
}

const reading = (page: Page, id: string) => page.locator(`.tiles > .tile[data-kpi="${id}"] .tile-value .num`);
const toNumber = (s: string) => Number(s.replace(/[^\d.]/g, ""));

for (const width of [1440, 1024, 768, 390, 320]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("all twelve months fit, December included, without sideways scrolling", async ({ page, mock }) => {
      await openOverview(page, mock);
      const monthly = page.getByRole("region", { name: "Monthly commits vs. normal" });
      const labels = monthly.locator("svg.monthly-chart text.month-label");
      await expect(labels).toHaveCount(12);
      await expect(labels.last()).toHaveText("Dec");
      await expect(monthly.locator(".chart-scroll")).toHaveCount(0);
      const fit = await monthly.locator(".monthly-container").evaluate((box) => {
        const svg = box.querySelector("svg")!.getBoundingClientRect();
        const outer = box.getBoundingClientRect();
        const texts = [...box.querySelectorAll("text.month-label")].map((t) => t.getBoundingClientRect());
        return {
          svgFits: svg.width <= outer.width + 0.5,
          labelsInside: texts.every((r) => r.left >= svg.left - 0.5 && r.right <= svg.right + 0.5),
        };
      });
      expect(fit).toEqual({ svgFits: true, labelsInside: true });
      // The month to come is drawn hatched and said in words.
      await expect(monthly.locator('[data-month="2026-12"]')).toHaveAttribute("data-elapsed", "false");
      await expect(monthly.getByRole("table")).toContainText("Month not yet elapsed");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    });
  });
}

test("the monthly sum line equals the commits reading", async ({ page, mock }) => {
  await openOverview(page, mock);
  const commits = await reading(page, "commits").innerText();
  expect(toNumber(commits)).toBe(COMMITS);
  const sum = page.locator('[data-sum-line="monthly"]');
  await expect(sum).toHaveText(`Jan–Dec sum = ${commits} commits`);
  await expect(page.getByRole("region", { name: "Monthly commits vs. normal" }).locator(".normal-label")).toHaveText(`normal = ${Math.round(COMMITS / 11)}/mo`);
});

test("review submissions are a band whose sum line reconciles with the reviews reading", async ({ page, mock }) => {
  await openOverview(page, mock);
  await expect(reading(page, "reviews_given")).toHaveText("50");
  const panel = page.getByRole("region", { name: "Review submissions by outcome" });
  await expect(panel.locator(".band-legend li")).toHaveCount(3);
  await expect(panel.locator(".band-sum")).toHaveText("30 + 8 + 12 = 50");
  await expect(panel.locator("[data-review-reconciliation]")).toHaveText("50 reviews on 37 pull requests");
});

test("the busiest month in the records is the month stamped on the chart", async ({ page, mock }) => {
  const model = climate();
  const busiest = model.records.data.busiestMonth!;
  await openOverview(page, mock, model);
  const monthly = page.getByRole("region", { name: "Monthly commits vs. normal" });
  await expect(monthly.locator(".monthly-chart .bar-record[data-record]")).toHaveCount(1);
  await expect(monthly.locator(`[data-month="${busiest.month}"] .bar-record`)).toHaveCount(1);
  const count = `${busiest.count.toLocaleString("en-US")} commits`;
  await expect(monthly.locator(".record-stamp")).toHaveText(new RegExp(`^RECORD · November 2026 · ${count}$`));
  await expect(page.locator('[data-record-row="busiest-month"] dd')).toContainText(count);
  // A 201-commit peak gets a 250 ceiling in five whole steps, not 500.
  await expect(monthly.locator("text.axis-text")).toHaveText(["0", "50", "100", "150", "200", "250"]);
});

test("the records follow the readings: lower bounds while coverage has gaps, with a footnote", async ({ page, mock }) => {
  await openOverview(page, mock);
  for (const id of ["commits", "active_days", "active_repos", "longest_streak"]) {
    await expect(page.locator(`.tiles > .tile[data-kpi="${id}"] .partial-mark`), id).toHaveCount(1);
  }
  const rows = page.locator(".record-row");
  await expect(rows.first()).toBeVisible();
  const n = await rows.count();
  await expect(page.locator(".record-row[data-state=partial] .partial-mark")).toHaveCount(n);
  await expect(page.getByRole("region", { name: "Records" }).locator(".fn-list")).toContainText("A lower bound: some repositories were not fully read.");
  await expect(page.locator("#readings .fn-list")).toContainText("Longest streak: at least 9. The run touches days outside the collected data");
});

test("a coverage gap that does not touch the run leaves the longest streak exact, as Wrapped reads it", async ({ page, mock }) => {
  const model = climate();
  for (const k of model.kpis) if (k.id === "longest_streak") k.detail = "carried over from the previous period";
  await openOverview(page, mock, model);
  await expect(page.locator('.tiles > .tile[data-kpi="longest_streak"] .partial-mark')).toHaveCount(0);
  await expect(page.locator('[data-record-row="longest-streak"]')).toHaveAttribute("data-state", "value");
  await expect(page.locator('[data-record-row="busiest-day"]')).toHaveAttribute("data-state", "partial");
  await expect(page.locator("#fn-record-longest-streak")).not.toContainText("A lower bound");
});

test.describe("phone first screen", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the readings start inside the first screen; the controls and coverage details fold away", async ({ page, mock }) => {
    // The fixture is 2026 as the year in progress; without a fixed date the test breaks when the year turns.
    await page.clock.setFixedTime(new Date("2026-12-15T12:00:00Z"));
    await openOverview(page, mock);
    const top = await page.locator("#readings").evaluate((el) => el.getBoundingClientRect().top);
    expect(top).toBeLessThan(844);
    const toggle = page.getByRole("button", { name: /2026 · .* · 2 of 2 connections/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByLabel("Year")).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByLabel("Year")).toBeVisible();
    const banner = page.locator("[data-coverage-problems] .banner");
    await expect(banner.locator(".coverage-line")).toHaveText("Some repositories could not be read. 86% read; partial numbers are marked ≥. Stale: data may be out of date.");
    await expect(banner.getByRole("link", { name: "How coverage is measured" })).toBeHidden();
    await banner.getByText("Details", { exact: true }).click();
    await expect(banner.getByRole("link", { name: "How coverage is measured" })).toBeVisible();
  });
});

test("the language band shares all activity, unknown language included, adds up to 100% and names what was not detected", async ({ page, mock }) => {
  await openOverview(page, mock);
  const panel = page.getByRole("region", { name: "Languages · top 6 + other" });
  await expect(panel).toContainText("share of activity");
  const values = panel.locator(".band-legend li .band-legend-value");
  await expect(values).toHaveCount(8);
  const parts = (await values.allInnerTexts()).map(toNumber);
  expect(parts.reduce((s, v) => s + v, 0)).toBe(100);
  await expect(panel.locator(".band-legend li").last()).toContainText("Unknown language");
  await expect(panel.locator(".band-legend li").last()).toContainText("4%");
  await expect(panel.locator(".band-sum")).toHaveText(/= 100%$/);
  await expect(panel.locator("[data-not-detected]")).toContainText("Not detected: 4% of activity in 2 repositories without language data");
  await expect(panel.locator(".fn-list")).toContainText("its own part of the band");
  await expect(panel.locator(".fn-list")).not.toContainText("left out of the band");
});

test("an unknown-language part under half a percent reads <1%, never 0%", async ({ page, mock }) => {
  const model = climate();
  type Row = { share: number; percent: number };
  const langs = model.languages as { data: { shares: Row[]; notDetected: Row } };
  const rows = langs.data.shares;
  const unknown = rows[rows.length - 1]!;
  rows[0]!.percent += unknown.percent;
  rows[0]!.share += unknown.share - 0.003;
  Object.assign(unknown, { share: 0.003, percent: 0 });
  Object.assign(langs.data.notDetected, { share: 0.003, percent: 0 });
  await openOverview(page, mock, model);
  const panel = page.getByRole("region", { name: "Languages · top 6 + other" });
  await expect(panel.locator(".band-legend li").last()).toContainText("Unknown language");
  await expect(panel.locator(".band-legend li").last().locator(".band-legend-value")).toHaveText("<1%");
  await expect(panel.locator(".band-sum")).toHaveText(/\+ <1% = 100%$/);
  await expect(panel.locator("[data-not-detected]")).toContainText("Not detected: <1% of activity in 2 repositories");
});

test("the provider band adds up to the commits reading", async ({ page, mock }) => {
  await openOverview(page, mock);
  const commits = await reading(page, "commits").innerText();
  const panel = page.getByRole("region", { name: "By provider" });
  const sum = panel.locator(".band-sum");
  await expect(sum).toHaveText(new RegExp(`= ${commits}$`));
  const [lhs] = (await sum.innerText()).split("=");
  expect(lhs!.split("+").map(toNumber).reduce((s, v) => s + v, 0)).toBe(COMMITS);
  await expect(panel.locator(".band-legend li")).toHaveCount(3);
  await expect(panel.locator(".band-legend")).toContainText("in both");
  await panel.getByText("Per connection; a commit seen by two connections counts in both").click();
  await expect(panel.getByRole("table", { name: "Readings per connection" })).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) {
  test(`records are stamped, and only records use the record colours (${scheme})`, async ({ page, mock }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await openOverview(page, mock);
    const stamps = page.locator(".record-stamp");
    await expect(stamps.filter({ hasText: /^RECORD · \d{1,2} \w{3} · [\d,]+ commits in one day$/ })).toHaveCount(1);
    await expect(stamps.filter({ hasText: /^RECORD · \d+-day streak, / })).toHaveCount(1);
    await expect(page.locator(".heat-record[data-record]")).toHaveCount(1);
    await expect(page.locator(".streak-bracket[data-record]")).toHaveCount(1);
    await expect(page.locator(".monthly-chart .bar-record[data-record]")).toHaveCount(1);

    const strays = await page.evaluate(() => {
      const probe = document.createElement("span");
      document.body.append(probe);
      const resolve = (v: string) => {
        probe.style.color = `var(${v})`;
        return getComputedStyle(probe).color;
      };
      const record = new Set([resolve("--record"), resolve("--record-ink")]);
      probe.remove();
      const props = ["color", "fill", "stroke", "background-color", "border-top-color", "border-right-color", "border-bottom-color", "border-left-color", "outline-color"] as const;
      const out: string[] = [];
      for (const el of document.querySelectorAll("main *")) {
        const s = getComputedStyle(el);
        const hit = props.find((p) => {
          const v = s.getPropertyValue(p);
          if (!record.has(v)) return false;
          // A border or outline with no width draws nothing.
          if (p.startsWith("border-")) return parseFloat(s.getPropertyValue(p.replace("-color", "-width"))) > 0;
          if (p === "outline-color") return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
          return true;
        });
        if (hit && !el.closest("[data-record]")) out.push(`${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""} ${hit}`);
      }
      return out;
    });
    expect(strays).toEqual([]);
  });
}

test("the calendar tabs work from the keyboard", async ({ page, mock }) => {
  await openOverview(page, mock);
  const tabs = page.getByRole("tablist", { name: "Calendar source" });
  const activity = tabs.getByRole("tab", { name: "Activity calendar" });
  const contributions = tabs.getByRole("tab", { name: "Contribution calendar" });
  await expect(activity).toHaveAttribute("aria-selected", "true");
  await activity.focus();
  await page.keyboard.press("ArrowRight");
  await expect(contributions).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(contributions).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "Contribution calendar" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(activity).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(activity).toHaveAttribute("aria-selected", "true");
});

test("nothing animates under reduced motion", async ({ page, mock }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openOverview(page, mock);
  await expect(page.locator(".record-stamp").first()).toBeVisible();
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

test("the record stamp settles once when motion is allowed", async ({ page, mock }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openOverview(page, mock);
  const name = await page.locator(".stamp-settle").first().evaluate((el) => getComputedStyle(el).animationName);
  expect(name).toBe("stamp-settle");
  const count = await page.locator(".stamp-settle").first().evaluate((el) => getComputedStyle(el).animationIterationCount);
  expect(count).toBe("1");
});
