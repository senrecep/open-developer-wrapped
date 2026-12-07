import type { HeatmapModel } from "@odw/reports";
import { formatCount } from "../../dashboard/format";
import { heatmapLayout, heatmapPitch, monthByDay, rowWeekdays, streakBracket } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const LEFT = 30;
const TOP = 16;
const BRACKET = 14;
/** Below this container width the grid keeps a fixed pitch and scrolls inside its own region. */
export const HEATMAP_SCROLL_BELOW = 600;
const NARROW_PITCH = 14;

const monthName = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const weekdayName = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
const MONTHS = Array.from({ length: 12 }, (_, m) => monthName.format(Date.UTC(2001, m, 1)));
// 2001-01-07 was a Sunday, so day 0 + i is weekday i.
const WEEKDAYS = Array.from({ length: 7 }, (_, d) => weekdayName.format(Date.UTC(2001, 0, 7 + d)));

/**
 * Week-major calendar of daily counts that fills its container. The record day is outlined and the longest streak
 * bracketed (both in the record colour, the only red on the page); levels use the --heat ramp.
 */
export function Heatmap({
  model,
  width,
  recordDate = null,
  streak = null,
}: {
  model: HeatmapModel;
  width: number;
  recordDate?: string | null;
  streak?: { start: string; end: string; days: number } | null;
}) {
  const narrow = width < HEATMAP_SCROLL_BELOW;
  const pitch = narrow ? NARROW_PITCH : heatmapPitch(model.weeks.length, width, LEFT, 10, 26);
  const gap = Math.max(2, Math.round(pitch * 0.18));
  const cell = pitch - gap;
  const { cells, months, width: gridW, height: gridH } = heatmapLayout(model.weeks, cell, gap);
  const bracket = streak ? streakBracket(model.weeks, streak.start, streak.end, pitch, gap) : null;
  const svgW = LEFT + gridW;
  const svgH = TOP + gridH + (bracket ? BRACKET : 2);
  const weekdays = rowWeekdays(model.weeks);
  const total = cells.reduce((a, c) => a + Math.max(0, c.count), 0);
  const activeDays = cells.filter((c) => c.count > 0).length;
  const record = recordDate ? cells.find((c) => c.date === recordDate) ?? null : null;
  const summary =
    `${model.calendarLabel}: ${formatCount(total)} in total on ${formatCount(activeDays)} active days` +
    (record ? `, record day ${record.date} (${formatCount(record.count)}) outlined` : "") +
    (bracket && streak ? `, longest streak ${streak.start} to ${streak.end} bracketed` : "") +
    ". The table that follows lists every day.";
  const grid = monthByDay(model.weeks);

  return (
    <ChartFrame
      label={model.calendarLabel}
      scroll={narrow}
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
      <svg className="chart heatmap" role="img" aria-label={summary} width={svgW} height={svgH} viewBox={`0 0 ${svgW} ${svgH}`}>
        {months.map((m) => <text key={`${m.month}-${m.x}`} className="axis-text" x={LEFT + m.x} y={11}>{MONTHS[m.month]}</text>)}
        {weekdays.map((wd, r) =>
          wd >= 0 && r % 2 === 1 ? <text key={r} className="axis-text" x={0} y={TOP + r * pitch + cell - 1}>{WEEKDAYS[wd]}</text> : null,
        )}
        {cells.map((c) => (
          <rect key={c.date} className={`heat-${c.level}`} x={LEFT + c.x} y={TOP + c.y} width={cell} height={cell} />
        ))}
        {record && (
          <rect
            className="heat-record"
            data-record=""
            x={LEFT + record.x - 1.5}
            y={TOP + record.y - 1.5}
            width={cell + 3}
            height={cell + 3}
          />
        )}
        {bracket && (
          <path
            className="streak-bracket"
            data-record=""
            d={`M ${LEFT + bracket.x1} ${TOP + gridH + 4} V ${TOP + gridH + 9} H ${LEFT + bracket.x2} V ${TOP + gridH + 4}`}
          />
        )}
      </svg>
    </ChartFrame>
  );
}

/** Less-to-more key for the heatmap levels, with words at both ends. */
export function HeatLegend() {
  const c = 11;
  const g = 3;
  return (
    <p className="legend heat-key" aria-hidden="true">
      <span>Less</span>
      <svg className="chart heat-legend" width={5 * (c + g)} height={c} viewBox={`0 0 ${5 * (c + g)} ${c}`}>
        {[0, 1, 2, 3, 4].map((l) => <rect key={l} className={`heat-${l}`} x={l * (c + g)} y={0} width={c} height={c} />)}
      </svg>
      <span>More</span>
    </p>
  );
}
