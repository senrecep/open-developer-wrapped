import { describe, expect, it } from "vitest";
import {
  bandWidths,
  heatmapPitch,
  labelRows,
  normalLineY,
  recordIndex,
  streakBracket,
  barLayout,
  dayOf,
  funnelWidths,
  heatmapLayout,
  monthByDay,
  monthOf,
  niceMax,
  niceTickCount,
  punchRadius,
  ratioFraction,
  rowWeekdays,
  shareFractions,
  ticks,
  type HeatmapDay,
} from "./layout";

describe("niceMax", () => {
  it("rounds up to 1, 2, 2.5 or 5 times a power of ten (2.5 from 25 up)", () => {
    expect(niceMax(201)).toBe(250);
    expect(niceMax(250)).toBe(250);
    expect(niceMax(251)).toBe(500);
    expect(niceMax(21)).toBe(25);
    expect(niceMax(2.1)).toBe(5);
    expect(niceMax(1)).toBe(1);
    expect(niceMax(3)).toBe(5);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(12)).toBe(20);
    expect(niceMax(20)).toBe(20);
    expect(niceMax(51)).toBe(100);
    expect(niceMax(1234)).toBe(2000);
    expect(niceMax(0.3)).toBe(0.5);
  });
  it("never returns 0 so scales cannot divide by zero", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(-5)).toBe(1);
    expect(niceMax(Number.NaN)).toBe(1);
    expect(niceMax(Number.POSITIVE_INFINITY)).toBe(1);
  });
});

describe("niceTickCount", () => {
  it("uses five whole steps for a 2.5 ceiling and four otherwise", () => {
    expect(niceTickCount(250)).toBe(5);
    expect(ticks(250, niceTickCount(250))).toEqual([0, 50, 100, 150, 200, 250]);
    expect(niceTickCount(25)).toBe(5);
    expect(niceTickCount(200)).toBe(4);
    expect(niceTickCount(1)).toBe(4);
    expect(niceTickCount(0)).toBe(4);
  });
});

describe("ticks", () => {
  it("spaces ticks evenly from 0 to max", () => {
    expect(ticks(20, 4)).toEqual([0, 5, 10, 15, 20]);
    expect(ticks(1, 2)).toEqual([0, 0.5, 1]);
    expect(ticks(10, 0)).toEqual([0, 10]);
  });
});

describe("barLayout", () => {
  it("places bars bottom-aligned in equal slots", () => {
    const bars = barLayout([10, 0, 5], 300, 100, 10, 0.5);
    expect(bars).toHaveLength(3);
    expect(bars[0]).toEqual({ x: 25, y: 0, width: 50, height: 100 });
    expect(bars[1]).toEqual({ x: 125, y: 100, width: 50, height: 0 });
    expect(bars[2]).toEqual({ x: 225, y: 50, width: 50, height: 50 });
  });
  it("gives a tiny non-zero value a visible height and clamps negatives and overflow", () => {
    const [tiny, negative, over] = barLayout([0.001, -3, 50], 30, 100, 10);
    expect(tiny?.height).toBe(1);
    expect(negative?.height).toBe(0);
    expect(over?.height).toBe(100);
  });
  it("handles an empty series and a zero max", () => {
    expect(barLayout([], 100, 100, 10)).toEqual([]);
    expect(barLayout([0, 0], 100, 100, 0).every((b) => b.height === 0)).toBe(true);
  });
});

describe("calendar helpers", () => {
  it("reads month and day of civil dates", () => {
    expect(monthOf("2026-01-15")).toBe(0);
    expect(monthOf("2026-12-31")).toBe(11);
    expect(monthOf("2026-13-01")).toBe(-1);
    expect(monthOf("not a date")).toBe(-1);
    expect(dayOf("2026-02-09")).toBe(9);
    expect(dayOf("bad")).toBe(-1);
  });
});

function day(date: string, count: number, level: HeatmapDay["level"] = 1): HeatmapDay {
  return { date, count, level };
}

describe("heatmapLayout", () => {
  const weeks: Array<Array<HeatmapDay | null>> = [
    [null, null, null, null, day("2026-01-01", 1), day("2026-01-02", 0, 0), day("2026-01-03", 2)],
    [day("2026-01-04", 3), null, null, null, null, null, null],
    [null, null, null, null, null, null, null],
    [null, null, null, null, null, null, null],
    [day("2026-02-01", 4, 4), null, null, null, null, null, null],
    [day("2026-02-08", 1), null, null, null, null, null, null],
    [day("2026-03-01", 1), null, null, null, null, null, null],
  ];
  it("puts each day at week x weekday on the cell pitch and skips empty slots", () => {
    const { cells, width, height } = heatmapLayout(weeks, 10, 2);
    expect(cells).toHaveLength(7);
    expect(cells[0]).toMatchObject({ date: "2026-01-01", x: 0, y: 48, week: 0, weekday: 4 });
    expect(cells[3]).toMatchObject({ date: "2026-01-04", x: 12, y: 0 });
    expect(width).toBe(7 * 12 - 2);
    expect(height).toBe(7 * 12 - 2);
  });
  it("labels the first week of each month and drops labels that would collide", () => {
    const { months } = heatmapLayout(weeks, 10, 2);
    // January at week 0, February at week 4; March at week 6 is too close to February and is dropped.
    expect(months).toEqual([{ month: 0, x: 0 }, { month: 1, x: 48 }]);
  });
  it("lays out an empty calendar as nothing", () => {
    expect(heatmapLayout([], 10, 2)).toEqual({ cells: [], months: [], width: 0, height: 0 });
  });
  it("builds the month x day table fallback", () => {
    const grid = monthByDay(weeks);
    expect(grid).toHaveLength(12);
    expect(grid[0]?.slice(0, 5)).toEqual([1, 0, 2, 3, null]);
    expect(grid[1]?.[0]).toBe(4);
    expect(grid[11]?.[30]).toBeNull();
  });
});

describe("punchRadius", () => {
  it("scales area with the value and keeps small values visible", () => {
    expect(punchRadius(0, 10, 8)).toBe(0);
    expect(punchRadius(10, 10, 8)).toBe(8);
    expect(punchRadius(2.5, 10, 8)).toBe(4);
    expect(punchRadius(0.0001, 10, 8)).toBe(1.5);
    expect(punchRadius(20, 10, 8)).toBe(8);
    expect(punchRadius(3, 0, 8)).toBe(0);
  });
});

describe("shares and ratios", () => {
  it("accepts fractions as they are", () => {
    expect(shareFractions([0.5, 0.25, 0.25])).toEqual([0.5, 0.25, 0.25]);
  });
  it("converts percentages when any share exceeds 1", () => {
    expect(shareFractions([60, 30, 10])).toEqual([0.6, 0.3, 0.1]);
  });
  it("clamps bad shares to 0", () => {
    expect(shareFractions([-1, Number.NaN, 0.2])).toEqual([0, 0, 0.2]);
  });
  it("reads a coverage ratio as a fraction either way", () => {
    expect(ratioFraction(null)).toBeNull();
    expect(ratioFraction(0.9)).toBe(0.9);
    expect(ratioFraction(1)).toBe(1);
    expect(ratioFraction(87.5)).toBe(0.875);
    expect(ratioFraction(250)).toBe(1);
    expect(ratioFraction(-0.2)).toBe(0);
  });
  it("sizes funnel rows against the widest", () => {
    expect(funnelWidths([10, 5, 0])).toEqual([1, 0.5, 0]);
    expect(funnelWidths([0, 0])).toEqual([0, 0]);
  });
});

describe("rowWeekdays", () => {
  it("derives each row's weekday from its dates", () => {
    const weeks = [
      [null, null, null, null, day("2026-01-01", 1), day("2026-01-02", 1), day("2026-01-03", 1)],
      [day("2026-01-04", 1), day("2026-01-05", 1), day("2026-01-06", 1), day("2026-01-07", 1), null, null, null],
    ];
    // 2026-01-04 is a Sunday.
    expect(rowWeekdays(weeks)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
  it("marks rows without any date", () => {
    expect(rowWeekdays([[null, day("bad", 1)]])).toEqual([-1, -1]);
    expect(rowWeekdays([])).toEqual([]);
  });
});

describe('climate record geometry', () => {
  it('fits 12 bars inside any width', () => {
    for (const width of [180, 240, 320, 600, 1200]) {
      const bars = barLayout(Array.from({ length: 12 }, (_, i) => i + 1), width, 100, 12);
      expect(bars).toHaveLength(12);
      const last = bars[11]!;
      expect(last.x + last.width).toBeLessThanOrEqual(width + 1e-9);
      expect(bars[0]!.x).toBeGreaterThanOrEqual(0);
    }
  });
  it('places the normal line at the scaled height', () => {
    expect(normalLineY(50, 200, 100)).toBe(100);
    expect(normalLineY(0, 200, 100)).toBe(200);
    expect(normalLineY(150, 200, 100)).toBe(0);
    expect(normalLineY(10, 200, 0)).toBe(200);
  });
  it('detects the record, earliest on ties, only among eligible values', () => {
    expect(recordIndex([3, 9, 9, 1])).toBe(1);
    expect(recordIndex([0, 0])).toBe(-1);
    expect(recordIndex([3, 9, 12], [true, true, false])).toBe(1);
    expect(recordIndex([])).toBe(-1);
  });
  it('band widths sum exactly to the width', () => {
    for (const [values, width] of [[[1, 1, 1], 100], [[33, 33, 34], 317], [[5, 0, 2, 9, 1, 1, 1], 641], [[1], 50]] as const) {
      const w = bandWidths(values, width);
      expect(w.reduce((a, b) => a + b, 0)).toBe(width);
      w.forEach((x) => expect(Number.isInteger(x)).toBe(true));
    }
    expect(bandWidths([0, 0], 100)).toEqual([0, 0]);
  });
  it('heatmap pitch fills the width and clamps', () => {
    expect(heatmapPitch(53, 53 * 15 + 30, 30)).toBe(15);
    expect(heatmapPitch(53, 300, 30)).toBe(12);
    expect(heatmapPitch(53, 5000, 30)).toBe(22);
  });
  it('brackets the weeks of a streak', () => {
    const day = (date: string) => ({ date, count: 1, level: 1 as const });
    const weeks = [[day('2026-01-01'), day('2026-01-02')], [day('2026-01-08'), day('2026-01-09')], [day('2026-01-15')]];
    expect(streakBracket(weeks, '2026-01-02', '2026-01-08', 10, 2)).toEqual({ x1: 0, x2: 18, weekStart: 0, weekEnd: 1 });
    expect(streakBracket(weeks, '2027-01-01', '2027-01-02', 10, 2)).toBeNull();
  });
  it('staggers month labels only on narrow slots', () => {
    expect(labelRows(4, 40)).toEqual([0, 0, 0, 0]);
    expect(labelRows(4, 20)).toEqual([0, 1, 0, 1]);
  });
});
