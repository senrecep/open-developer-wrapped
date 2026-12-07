import { describe, expect, it } from "vitest";
import { dateRange, longDate, monthAbbr, periodDays, shortDate } from "./dates";

describe("dates", () => {
  it("formats civil dates without shifting the day", () => {
    expect(shortDate("2026-04-09")).toBe("9 Apr");
    expect(longDate("2026-04-09")).toBe("9 Apr 2026");
    expect(monthAbbr("2026-06")).toBe("Jun");
    expect(dateRange("2026-04-09", "2026-04-17")).toBe("9 Apr – 17 Apr 2026");
  });
  it("counts the days of a period", () => {
    expect(periodDays("2026-01-01", "2027-01-01")).toBe(365);
    expect(periodDays("2026-01-01", "2025-01-01")).toBe(0);
  });
});
