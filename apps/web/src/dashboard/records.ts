import type { DashboardViewModel, MonthlyModel, RecordsModel } from "@odw/reports";
import { ratioFraction } from "./layout";

/**
 * The monthly series with its record month taken from the Records panel, so the chart's stamp and the "Busiest month"
 * row always name the same month and count. Only when there are no records (an older server) does the chart fall back
 * to the series' own maximum.
 */
export function withRecordMonth(monthly: MonthlyModel, records: RecordsModel | null): MonthlyModel {
  if (!records) return monthly;
  const month = records.busiestMonth?.month ?? null;
  return { ...monthly, points: monthly.points.map((p) => ({ ...p, record: month !== null && p.month === month })) };
}

/**
 * True when some known repositories were not fully read, so commit-derived counts are lower bounds. The same rule the
 * server uses to mark a KPI partial: blocking coverage, or a ratio below one.
 */
export function hasCoverageGap(coverage: DashboardViewModel["coverage"] | undefined): boolean {
  if (!coverage) return false;
  if (coverage.blocking) return true;
  const ratio = ratioFraction(coverage.ratio);
  return ratio !== null && ratio < 1;
}
