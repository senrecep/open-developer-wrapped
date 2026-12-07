import type { MonthlyModel, RecordsModel } from "@odw/reports";
import { describe, expect, it } from "vitest";
import { hasCoverageGap, withRecordMonth } from "./records";

const point = (month: string, value: number, record = false) => ({ month, label: month.slice(5), value, elapsed: true, record });
const monthly = (points: MonthlyModel["points"]): MonthlyModel => ({ points, total: points.reduce((a, p) => a + p.value, 0), normal: 0, normalLabel: "mean of observed months", elapsedMonths: points.length });
const records = (busiestMonth: RecordsModel["busiestMonth"]): RecordsModel => ({ busiestDay: null, longestStreak: null, busiestMonth, busiestWeek: null, currentStreak: null });

describe("withRecordMonth", () => {
  it("stamps the month the records name, even when the series' maximum is elsewhere", () => {
    const m = monthly([point("2025-10", 120, true), point("2025-11", 118)]);
    const out = withRecordMonth(m, records({ month: "2025-11", count: 118 }));
    expect(out.points.filter((p) => p.record).map((p) => p.month)).toEqual(["2025-11"]);
    expect(m.points[0]!.record).toBe(true);
  });

  it("stamps nothing when the records have no busiest month", () => {
    const out = withRecordMonth(monthly([point("2025-10", 3, true)]), records(null));
    expect(out.points.some((p) => p.record)).toBe(false);
  });

  it("keeps the series' own record when there are no records", () => {
    const m = monthly([point("2025-10", 3, true)]);
    expect(withRecordMonth(m, null)).toBe(m);
  });
});

describe("hasCoverageGap", () => {
  it("is false for full or unknown coverage with nothing failing", () => {
    expect(hasCoverageGap(undefined)).toBe(false);
    expect(hasCoverageGap({ ratio: 1, blocking: false, failingRepos: [] })).toBe(false);
    expect(hasCoverageGap({ ratio: 100, blocking: false, failingRepos: [] })).toBe(false);
    expect(hasCoverageGap({ ratio: null, blocking: false, failingRepos: [] })).toBe(false);
  });

  it("is true when coverage is below one or blocking, as the server marks partial KPIs", () => {
    expect(hasCoverageGap({ ratio: 0.86, blocking: false, failingRepos: [] })).toBe(true);
    expect(hasCoverageGap({ ratio: 86, blocking: false, failingRepos: [] })).toBe(true);
    expect(hasCoverageGap({ ratio: null, blocking: true, failingRepos: [] })).toBe(true);
  });
});
