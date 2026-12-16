import { describe, expect, it } from "vitest";
import { SAMPLE_DAYS, SAMPLE_WEEKS, sampleYear } from "./sample";

describe("sampleYear", () => {
  it("is a full 53 x 7 grid of levels 0..4, the same on every call", () => {
    const a = sampleYear();
    expect(a.levels).toHaveLength(SAMPLE_WEEKS);
    for (const week of a.levels) {
      expect(week).toHaveLength(SAMPLE_DAYS);
      for (const l of week) expect([0, 1, 2, 3, 4]).toContain(l);
    }
    expect(sampleYear()).toEqual(a);
  });

  it("has a record on a top-level day and uses every level", () => {
    const { levels, record } = sampleYear();
    expect(levels[record.week]?.[record.day]).toBe(4);
    expect(new Set(levels.flat())).toEqual(new Set([0, 1, 2, 3, 4]));
  });
});
