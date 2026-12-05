import type { HeatmapModel } from "@odw/reports";
import { formatCount } from "../../dashboard/format";
import { heatmapLayout, monthByDay, rowWeekdays } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const CELL = 11;
const GAP = 3;
const LEFT = 34;
const TOP = 18;

const monthName = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" });
const weekdayName = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const MONTHS = Array.from({ length: 12 }, (_, m) => monthName.format(Date.UTC(2001, m, 1)));
// 2001-01-07 was a Sunday, so day 0 + i is weekday i.
const WEEKDAYS = Array.from({ length: 7 }, (_, d) => weekdayName.format(Date.UTC(2001, 0, 7 + d)));

/** 53 x 7 calendar of daily counts. Levels are drawn with tokens --heat-0..4 (>= 3:1 against the empty cell). */
export function Heatmap({ model }: { model: HeatmapModel }) {
  const { cells, months, width: gridW, height: gridH } = heatmapLayout(model.weeks, CELL, GAP);
  const width = LEFT + gridW;
  const height = TOP + gridH;
  const weekdays = rowWeekdays(model.weeks);
  const total = cells.reduce((a, c) => a + Math.max(0, c.count), 0);
  const activeDays = cells.filter((c) => c.count > 0).length;
  const busiest = cells.reduce<(typeof cells)[number] | null>((best, c) => (c.count > 0 && (best === null || c.count > best.count) ? c : best), null);
  const summary =
    `${model.calendarLabel}: ${formatCount(total)} in total on ${formatCount(activeDays)} active days` +
    (busiest ? `, busiest day ${busiest.date} (${formatCount(busiest.count)})` : "") +
    ". The table that follows lists every day.";
  const grid = monthByDay(model.weeks);

  return (
    <ChartFrame
      label={model.calendarLabel}
      table={
        <table>
          <caption>{model.calendarLabel}, by month and day of month</caption>
          <thead>
            <tr><th scope="col">Month</th>{Array.from({ length: 31 }, (_, d) => <th key={d} scope="col">{d + 1}</th>)}</tr>
          </thead>
          <tbody>
            {grid.map((row, m) =>
              row.some((v) => v !== null) ? (
                <tr key={m}>
                  <th scope="row">{MONTHS[m]}</th>
                  {row.map((v, d) => <td key={d}>{v === null ? "" : formatCount(v)}</td>)}
                </tr>
              ) : null,
            )}
          </tbody>
        </table>
      }
    >
      <svg className="chart heatmap" role="img" aria-label={summary} width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        {months.map((m) => <text key={`${m.month}-${m.x}`} x={LEFT + m.x} y={11}>{MONTHS[m.month]}</text>)}
        {weekdays.map((wd, r) =>
          wd >= 0 && r % 2 === 1 ? <text key={r} x={0} y={TOP + r * (CELL + GAP) + CELL - 1}>{WEEKDAYS[wd]}</text> : null,
        )}
        {cells.map((c) => (
          <rect key={c.date} className={`heat-${c.level}`} x={LEFT + c.x} y={TOP + c.y} width={CELL} height={CELL} rx={2} />
        ))}
      </svg>
    </ChartFrame>
  );
}

/** Less-to-more key for the heatmap levels, with words at both ends. */
export function HeatLegend() {
  return (
    <p className="legend" aria-hidden="true">
      <span>Less</span>
      <svg className="chart heat-legend" width={5 * (CELL + GAP)} height={CELL} viewBox={`0 0 ${5 * (CELL + GAP)} ${CELL}`}>
        {[0, 1, 2, 3, 4].map((l) => <rect key={l} className={`heat-${l}`} x={l * (CELL + GAP)} y={0} width={CELL} height={CELL} rx={2} />)}
      </svg>
      <span>More</span>
    </p>
  );
}
