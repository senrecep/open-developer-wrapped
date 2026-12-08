import type { WrappedFigure, WrappedScreen, WrappedScreenSlot, WrappedViewModel } from "@odw/reports";
import { describe, expect, it } from "vitest";
import {
  announcement,
  deleteWrappedNotice,
  applyAction,
  clampIndex,
  compareYearMonth,
  createWrappedRequest,
  busiestDayStampText,
  busiestMonthStampText,
  countUpTarget,
  currentYearMonth,
  figureSentence,
  figureText,
  formatYearMonth,
  heatmapCells,
  insightDisplay,
  keyAction,
  languagePercentText,
  languageNotes,
  languageSegments,
  UNKNOWN_LANGUAGE_NOTE,
  longestStreakStampText,
  nextIndex,
  numberTarget,
  parseYearMonth,
  prevIndex,
  shareText,
  shiftMonth,
  shownScreens,
  verticalBars,
  yearMonthLabel,
  type KeyInput,
} from "./model";

const about = { label: "About this number", href: "/about-data#commits" };

function welcome(index: number): WrappedScreen {
  return { id: "welcome", index, title: `Screen ${index}`, ariaSummary: "", about, notes: [], heading: "Your year", initials: "OC", scopeLabel: "All branches", providerIds: [], coverageNote: null };
}

function slots(states: ("shown" | "skipped")[]): WrappedScreenSlot[] {
  return states.map((state, index) =>
    state === "shown"
      ? { id: "welcome", index, state, screen: welcome(index) }
      : { id: "busiest_month", index, state, skipReason: "below_threshold", detail: "Not enough activity" },
  );
}

const view = (screens: WrappedScreenSlot[], status: WrappedViewModel["status"] = "ready") => ({ status, screens });

describe("shown screens and navigation", () => {
  it("keeps only shown slots, in slot order", () => {
    const list = slots(["shown", "skipped", "shown", "skipped", "shown"]);
    const shuffled = [list[4], list[0], list[3], list[2], list[1]] as WrappedScreenSlot[];
    expect(shownScreens(view(shuffled)).map((s) => s.index)).toEqual([0, 2, 4]);
  });

  it("has no screens when there is no data", () => {
    expect(shownScreens(view(slots(["shown"]), "no_data"))).toEqual([]);
  });

  it("moves forward and back without wrapping and clamps bad positions", () => {
    expect(nextIndex(0, 3)).toBe(1);
    expect(nextIndex(2, 3)).toBe(2);
    expect(prevIndex(0, 3)).toBe(0);
    expect(prevIndex(2, 3)).toBe(1);
    expect(clampIndex(9, 3)).toBe(2);
    expect(clampIndex(-4, 3)).toBe(0);
    expect(clampIndex(1.7, 3)).toBe(1);
    expect(clampIndex(5, 0)).toBe(0);
    expect(nextIndex(0, 1)).toBe(0);
  });

  it("never lands on a skipped slot: positions index the shown list only", () => {
    const shown = shownScreens(view(slots(["shown", "skipped", "skipped", "shown", "skipped", "shown"])));
    const visited: number[] = [];
    let pos = 0;
    for (let i = 0; i < 6; i++) {
      visited.push(shown[pos]?.index ?? -1);
      pos = nextIndex(pos, shown.length);
    }
    expect(new Set(visited)).toEqual(new Set([0, 3, 5]));
    expect(shown[applyAction("last", 0, shown.length)]?.index).toBe(5);
    expect(shown[applyAction("first", 2, shown.length)]?.index).toBe(0);
    expect(shown[applyAction("prev", 2, shown.length)]?.index).toBe(3);
  });

  it("announces the position and title", () => {
    expect(announcement(0, 7, "Welcome")).toBe("Screen 1 of 7: Welcome");
  });
});

describe("keyboard mapping", () => {
  const press = (key: string, extra: Partial<KeyInput> = {}): KeyInput => ({ key, altKey: false, ctrlKey: false, metaKey: false, targetTag: "body", targetEditable: false, ...extra });

  it("maps arrows, Space, Home, End and Escape", () => {
    expect(keyAction(press("ArrowRight"))).toBe("next");
    expect(keyAction(press("ArrowLeft"))).toBe("prev");
    expect(keyAction(press(" "))).toBe("next");
    expect(keyAction(press("Home"))).toBe("first");
    expect(keyAction(press("End"))).toBe("last");
    expect(keyAction(press("Escape"))).toBe("exit");
    expect(keyAction(press("Enter"))).toBeNull();
    expect(keyAction(press("ArrowUp"))).toBeNull();
  });

  it("leaves Space to buttons and links, and ignores modified presses", () => {
    expect(keyAction(press(" ", { targetTag: "button" }))).toBeNull();
    expect(keyAction(press(" ", { targetTag: "a" }))).toBeNull();
    expect(keyAction(press(" ", { targetTag: "h1" }))).toBe("next");
    expect(keyAction(press("ArrowRight", { targetTag: "button" }))).toBe("next");
    expect(keyAction(press("ArrowRight", { altKey: true }))).toBeNull();
    expect(keyAction(press("ArrowLeft", { metaKey: true }))).toBeNull();
    expect(keyAction(press("Home", { ctrlKey: true }))).toBeNull();
  });

  it("does not steal keys from text entry, except Escape", () => {
    expect(keyAction(press("ArrowRight", { targetTag: "input" }))).toBeNull();
    expect(keyAction(press(" ", { targetTag: "div", targetEditable: true }))).toBeNull();
    expect(keyAction(press("Escape", { targetTag: "select" }))).toBe("exit");
  });
});

describe("record stamps", () => {
  const v = (n: number, display = n.toLocaleString("en-US")): WrappedFigure => ({ kind: "value", value: n, display });
  const lb: WrappedFigure = { kind: "lower_bound", value: 31, display: "31", note: "" };
  const na: WrappedFigure = { kind: "unavailable", display: "Not available", caveat: "", providerIds: [] };
  const nc: WrappedFigure = { kind: "not_collected", display: "Not collected", reason: "out_of_scope", cta: { label: "", href: "" } };

  it("stamps the busiest day in commits, with singular and lower-bound wording", () => {
    expect(busiestDayStampText("Tuesday, 14 October", v(31))).toBe("Tuesday, 14 October · 31 commits in one day");
    expect(busiestDayStampText("Monday, 1 June", v(1))).toBe("Monday, 1 June · 1 commit in one day");
    expect(busiestDayStampText("Tuesday, 14 October", lb)).toBe("Tuesday, 14 October · ≥ 31 commits in one day");
    expect(busiestDayStampText("Tuesday, 14 October", v(1204))).toBe("Tuesday, 14 October · 1,204 commits in one day");
  });

  it("stamps nothing without a real number or a date", () => {
    expect(busiestDayStampText("Tuesday, 14 October", na)).toBeNull();
    expect(busiestDayStampText("Tuesday, 14 October", nc)).toBeNull();
    expect(busiestDayStampText("Tuesday, 14 October", v(0))).toBeNull();
    expect(busiestDayStampText("  ", v(31))).toBeNull();
  });

  it("stamps the longest streak with its range, and ≥ when it may be longer", () => {
    expect(longestStreakStampText(23, "2 March", "24 March", false)).toBe("23-day streak, 2 March – 24 March");
    expect(longestStreakStampText(23, "2 March", "24 March", true)).toBe("≥ 23-day streak, 2 March – 24 March");
    expect(longestStreakStampText(1, "2 March", "2 March", false)).toBe("1-day streak, 2 March – 2 March");
    expect(longestStreakStampText(400, "", "", false)).toBe("400-day streak");
    expect(longestStreakStampText(0, "2 March", "2 March", false)).toBeNull();
    expect(longestStreakStampText(Number.NaN, "a", "b", false)).toBeNull();
  });

  it("stamps the peak bar of the busiest month, ties included", () => {
    const bars = [{ label: "Sep", value: 120, peak: false }, { label: "Oct", value: 187, peak: true }];
    expect(busiestMonthStampText(bars, v(187))).toBe("Oct · 187 commits in one month");
    expect(busiestMonthStampText([...bars, { label: "Nov", value: 187, peak: true }], v(187))).toBe("Oct, Nov · 187 commits in one month");
    expect(busiestMonthStampText(bars, { kind: "lower_bound", value: 187, display: "187", note: "" })).toBe("Oct · ≥ 187 commits in one month");
    expect(busiestMonthStampText(bars.map((b) => ({ ...b, peak: false })), v(187))).toBeNull();
    expect(busiestMonthStampText(bars, na)).toBeNull();
    expect(busiestMonthStampText([], v(187))).toBeNull();
  });

  it("never ranks against other people", () => {
    const texts = [busiestDayStampText("Tuesday, 14 October", v(31)), longestStreakStampText(23, "2 March", "24 March", true), busiestMonthStampText([{ label: "Oct", value: 187, peak: true }], v(187))];
    for (const t of texts) expect(t).not.toMatch(/top|%|percentile|rank|than others/i);
  });
});

describe("figure formatting", () => {
  const value: WrappedFigure = { kind: "value", value: 1204, display: "1,204" };
  const lower: WrappedFigure = { kind: "lower_bound", value: 980, display: "980", note: "3 repositories could not be read" };
  const lowerPrefixed: WrappedFigure = { kind: "lower_bound", value: 980, display: "≥ 980", note: "" };
  const unavailable: WrappedFigure = { kind: "unavailable", display: "Not available", caveat: "The code host does not report reviews.", providerIds: ["prov-alpha"] };
  const notCollected: WrappedFigure = { kind: "not_collected", display: "Not collected", reason: "out_of_scope", cta: { label: "Learn more", href: "/about-data#reviews" } };

  it("shows the display, adds ≥ to lower bounds once, and never shows 0 for unavailable", () => {
    expect(figureText(value)).toBe("1,204");
    expect(figureText(lower)).toBe("≥ 980");
    expect(figureText(lowerPrefixed)).toBe("≥ 980");
    expect(figureText(unavailable)).toBe("Not available");
    expect(figureText(unavailable)).not.toContain("0");
    expect(figureText(notCollected)).toBe("Not collected");
    expect(figureText({ ...notCollected, display: " " })).toBe("Not collected");
  });

  it("states each figure as a sentence", () => {
    expect(figureSentence("Commits", value)).toBe("Commits: 1,204");
    expect(figureSentence("Commits", lower)).toBe("Commits: at least 980. 3 repositories could not be read");
    expect(figureSentence("Commits", lowerPrefixed)).toBe("Commits: at least 980.");
    expect(figureSentence("Reviews", unavailable)).toBe("Reviews: Not available. The code host does not report reviews.");
    expect(figureSentence("Reviews", notCollected)).toBe("Reviews: Not collected");
  });

  it("counts up only whole numbers whose grouped form is the display, and never unavailable figures", () => {
    expect(countUpTarget(value)).toEqual({ value: 1204, prefix: "", final: "1,204" });
    expect(countUpTarget(lower)).toEqual({ value: 980, prefix: "≥ ", final: "980" });
    expect(countUpTarget(lowerPrefixed)).toEqual({ value: 980, prefix: "≥ ", final: "980" });
    expect(countUpTarget(unavailable)).toBeNull();
    expect(countUpTarget(notCollected)).toBeNull();
    // The display is the server's text: when the grouped number would differ, the text stays static.
    expect(countUpTarget({ kind: "value", value: 1204, display: "1.204" })).toBeNull();
    expect(countUpTarget({ kind: "value", value: 6.5, display: "6.5" })).toBeNull();
    expect(countUpTarget({ kind: "value", value: Number.NaN, display: "?" })).toBeNull();
    expect(countUpTarget({ kind: "value", value: -3, display: "-3" })).toBeNull();
    expect(countUpTarget({ kind: "value", value: 0, display: "0" })).toEqual({ value: 0, prefix: "", final: "0" });
    expect(numberTarget(23, false)).toEqual({ value: 23, prefix: "", final: "23" });
    expect(numberTarget(1500, true)).toEqual({ value: 1500, prefix: "≥ ", final: "1,500" });
    expect(numberTarget(Number.POSITIVE_INFINITY, false)).toBeNull();
    expect(numberTarget(2.5, false)).toBeNull();
  });

  it("formats shares without rounding small ones to 0%", () => {
    expect(shareText(0.257)).toBe("26%");
    expect(shareText(0.004)).toBe("0.4%");
    expect(shareText(0)).toBe("0%");
    expect(shareText(1.4)).toBe("100%");
    expect(shareText(Number.NaN)).toBe("0%");
  });
});

describe("{provider} token replacement", () => {
  it("resolves the token through capability-presentation and falls back without a provider", () => {
    expect(insightDisplay({ id: "top_provider", text: "Most commits landed on {provider}.", providerId: "prov-alpha", volumeCaption: false })).toBe(
      "Most commits landed on Prov alpha.",
    );
    expect(insightDisplay({ id: "top_provider", text: "{provider} led, {provider} again.", providerId: "zeta", volumeCaption: false })).toBe("Zeta led, Zeta again.");
    expect(insightDisplay({ id: "top_provider", text: "Most commits landed on {provider}.", volumeCaption: false })).toBe("Most commits landed on one code host.");
    expect(insightDisplay({ id: "streak", text: "A 12-day streak.", volumeCaption: true })).toBe("A 12-day streak.");
  });
});

describe("chart layout", () => {
  it("scales bars to the tallest and keeps small positives visible", () => {
    const bars = verticalBars([0, 1, 100], 100, 50, 5);
    expect(bars).toHaveLength(3);
    expect(bars[0]?.height).toBe(0);
    expect(bars[1]?.height).toBe(2);
    expect(bars[2]?.height).toBe(50);
    expect(bars[2]?.y).toBe(0);
    expect(bars[1]?.x).toBeCloseTo(35);
    expect(verticalBars([], 100, 50)).toEqual([]);
    expect(verticalBars([0, 0], 10, 10).every((b) => b.height === 0)).toBe(true);
  });

  it("places heatmap days by weekday and week, keeping gaps", () => {
    // 2026-03-01 is a Sunday.
    const { cells, width, height } = heatmapCells(
      [
        { date: "2026-03-01", level: 1 },
        { date: "2026-03-04", level: 2 },
        { date: "2026-03-09", level: 4 },
        { date: "bad", level: 3 },
      ],
      10,
      2,
    );
    expect(cells.map((c) => [c.date, c.x, c.y])).toEqual([
      ["2026-03-01", 0, 0],
      ["2026-03-04", 0, 36],
      ["2026-03-09", 12, 12],
    ]);
    expect(width).toBe(22);
    expect(height).toBe(82);
    expect(heatmapCells([], 10, 2)).toEqual({ cells: [], width: 0, height: 0 });
  });

  const legend = (segs: ReturnType<typeof languageSegments>) => segs.map((s) => [s.label, languagePercentText(s.value), s.tone]);

  it("uses the view model's rows, whole percents and kinds as they are", () => {
    const segs = languageSegments([
      { name: "TypeScript", share: 0.35, percent: 35, kind: "language" },
      { name: "Go", share: 0.12, percent: 12, kind: "language" },
      { name: "Other languages", share: 0.06, percent: 6, kind: "other" },
      { name: "Unknown language", share: 0.47, percent: 47, kind: "unknown" },
    ]);
    expect(legend(segs)).toEqual([
      ["TypeScript", "35%", "cat-1"],
      ["Go", "12%", "cat-2"],
      ["Other languages", "6%", "other"],
      ["Unknown language", "47%", "other"],
    ]);
    expect(segs.reduce((a, s) => a + s.value, 0)).toBeCloseTo(1);
  });

  it("keeps an unknown-language row under 1% listed as <1%", () => {
    const segs = languageSegments([
      { name: "Rust", share: 0.996, percent: 100, kind: "language" },
      { name: "Unknown language", share: 0.004, percent: 0, kind: "unknown" },
    ]);
    expect(legend(segs)).toEqual([
      ["Rust", "100%", "cat-1"],
      ["Unknown language", "<1%", "other"],
    ]);
  });

  it("reads an unknown row with a whole percent of 0 as <1% even when its raw share would round to 1%", () => {
    const segs = languageSegments([
      { name: "Rust", share: 0.993, percent: 100, kind: "language" },
      { name: "Unknown language", share: 0.007, percent: 0, kind: "unknown" },
    ]);
    expect(legend(segs)).toEqual([
      ["Rust", "100%", "cat-1"],
      ["Unknown language", "<1%", "other"],
    ]);
  });

  it("adds the unknown-language note to an older snapshot whose folded Unknown row has none", () => {
    const legacy = [{ name: "TypeScript", share: 0.7 }, { name: "Other/none", share: 0.3 }];
    expect(UNKNOWN_LANGUAGE_NOTE).toBe("Unknown language: activity in repositories with no language data (some providers only report a language the owner set, and none was set).");
    expect(languageNotes(legacy, [])).toEqual([UNKNOWN_LANGUAGE_NOTE]);
    // A current snapshot already carries the note: never twice.
    expect(languageNotes([{ name: "Unknown language", share: 0.3, percent: 30, kind: "unknown" }], [UNKNOWN_LANGUAGE_NOTE])).toEqual([UNKNOWN_LANGUAGE_NOTE]);
    // No unknown activity: no note.
    expect(languageNotes([{ name: "TypeScript", share: 1 }], ["Other note."])).toEqual(["Other note."]);
  });

  it("shapes an older snapshot: Other/none as Unknown language, the long tail folded, no 0.0% rows", () => {
    const tail = Array.from({ length: 30 }, (_, i) => ({ name: `Lang${String(i).padStart(2, "0")}`, share: 0.0004 }));
    const items = [
      { name: "Other/none", share: 0.47 },
      { name: "TypeScript", share: 0.2 },
      { name: "Go", share: 0.1 },
      { name: "Python", share: 0.08 },
      { name: "Shell", share: 0.05 },
      { name: "Kotlin", share: 0.04 },
      { name: "Java", share: 0.028 },
      { name: "Ruby", share: 0.02 },
      ...tail,
    ];
    const segs = languageSegments(items);
    expect(legend(segs)).toEqual([
      ["TypeScript", "20%", "cat-1"],
      ["Go", "10%", "cat-2"],
      ["Python", "8%", "cat-3"],
      ["Shell", "5%", "cat-4"],
      ["Kotlin", "4%", "cat-5"],
      ["Java", "3%", "cat-6"],
      ["Other languages", "3%", "other"],
      ["Unknown language", "47%", "other"],
    ]);
    expect(segs.reduce((a, s) => a + s.value, 0)).toBeCloseTo(1);
    expect(segs.some((s) => languagePercentText(s.value).includes("."))).toBe(false);
  });

  it("gives an older Other row the neutral tone and fills what an older list leaves unlisted", () => {
    const segs = languageSegments([{ name: "TypeScript", share: 0.48 }, { name: "Go", share: 0.27 }, { name: "Shell", share: 0.15 }, { name: "Other", share: 0.1 }]);
    expect(legend(segs)).toEqual([
      ["TypeScript", "48%", "cat-1"],
      ["Go", "27%", "cat-2"],
      ["Shell", "15%", "cat-3"],
      ["Other languages", "10%", "other"],
    ]);
    const partial = languageSegments([{ name: "Rust", share: 0.6 }, { name: "Zig", share: 0 }, { name: "C", share: Number.NaN }]);
    expect(legend(partial)).toEqual([
      ["Rust", "60%", "cat-1"],
      ["Not listed", "40%", "other"],
    ]);
    expect(partial.reduce((a, s) => a + s.value, 0)).toBeCloseTo(1);
    expect(languageSegments([])).toEqual([]);
  });

  it("prints language percents whole, never 0.0%", () => {
    expect(languagePercentText(0.35)).toBe("35%");
    expect(languagePercentText(0.0004)).toBe("<1%");
    expect(languagePercentText(0)).toBe("0%");
    expect(languagePercentText(Number.NaN)).toBe("0%");
  });
});

describe("create request", () => {
  it("sends the scope only when one was chosen", () => {
    expect(createWrappedRequest(2024, "")).toEqual({ year: 2024 });
    expect(createWrappedRequest(2024, "default_branch")).toEqual({ year: 2024, scope: "default_branch" });
  });
});

describe("months", () => {
  it("parses only YYYY-MM with a real month", () => {
    expect(parseYearMonth("2026-03")).toEqual({ year: 2026, month: 3 });
    expect(parseYearMonth("2026-13")).toBeNull();
    expect(parseYearMonth("2026-3")).toBeNull();
    expect(parseYearMonth("1969-12")).toBeNull();
    expect(parseYearMonth(undefined)).toBeNull();
    expect(parseYearMonth("2026-03-01")).toBeNull();
  });

  it("shifts across year boundaries and compares", () => {
    expect(formatYearMonth(shiftMonth({ year: 2026, month: 1 }, -1))).toBe("2025-12");
    expect(formatYearMonth(shiftMonth({ year: 2025, month: 12 }, 1))).toBe("2026-01");
    expect(formatYearMonth(shiftMonth({ year: 2026, month: 5 }, -17))).toBe("2024-12");
    expect(compareYearMonth({ year: 2026, month: 2 }, { year: 2026, month: 1 })).toBeGreaterThan(0);
    expect(compareYearMonth({ year: 2025, month: 12 }, { year: 2026, month: 1 })).toBeLessThan(0);
    expect(currentYearMonth(new Date(2026, 11, 6))).toEqual({ year: 2026, month: 12 });
    expect(yearMonthLabel({ year: 2026, month: 3 })).toBe("March 2026");
  });
});

describe("deleteWrappedNotice", () => {
  it("is null for a finished delete and a short note when the server reports the WAL checkpoint pending", () => {
    expect(deleteWrappedNotice({})).toBeNull();
    expect(deleteWrappedNotice(undefined)).toBeNull();
    expect(deleteWrappedNotice({ walCheckpoint: "pending" })).toBe("Deleted; erasing it fully from disk finishes within a day.");
  });
});
