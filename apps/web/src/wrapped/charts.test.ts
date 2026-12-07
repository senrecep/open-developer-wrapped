import { describe, expect, it } from "vitest";
import { monthTicks } from "./charts";
import { heatmapCells } from "./model";

function days(from: string, count: number): { date: string; level: 0 }[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => ({ date: new Date(start + i * 86_400_000).toISOString().slice(0, 10), level: 0 as const }));
}

function ticksFor(from: string, count: number) {
  const layout = heatmapCells(days(from, count), 9, 2);
  const columns = Math.round((layout.width + 2) / 11);
  return { columns, ticks: monthTicks(layout.cells, 11, columns) };
}

describe("monthTicks", () => {
  it("puts one tick per month on the column holding its first day, January first", () => {
    const { columns, ticks } = ticksFor("2025-01-01", 365);
    expect(ticks.map((t) => t.month)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(ticks[0]?.col).toBe(0);
    // 2025-03-01 is a Saturday in the ninth week column (weeks start on Sunday; 2025-01-01 is a Wednesday).
    expect(ticks.find((t) => t.month === 2)?.col).toBe(8);
    for (const t of ticks) expect(t.col).toBeLessThan(columns);
  });

  it("labels a tick only when there is room before the next tick or the edge", () => {
    const { columns, ticks } = ticksFor("2025-01-01", 365);
    for (const [i, t] of ticks.entries()) {
      const next = ticks[i + 1]?.col ?? columns;
      expect(t.label !== null).toBe(next - t.col >= 4);
    }
    expect(ticks.filter((t) => t.label !== null).length).toBeGreaterThanOrEqual(11);
  });

  it("drops a mid-month start that sits right before the next month", () => {
    const { ticks } = ticksFor("2025-03-28", 30);
    expect(ticks.map((t) => t.month)).toEqual([3]);
  });

  it("keeps a mid-month start that has room, labelled with its month", () => {
    const { ticks } = ticksFor("2025-03-05", 60);
    expect(ticks[0]).toMatchObject({ col: 0, month: 2, label: "Mar" });
    expect(ticks.map((t) => t.month)).toEqual([2, 3, 4]);
  });

  it("returns nothing for no days", () => {
    expect(monthTicks([], 11, 0)).toEqual([]);
  });
});
