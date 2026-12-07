import { formatCount } from "../../dashboard/format";
import { punchRadius } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const MAX_PITCH = 22;
const MIN_PITCH = 14;
const LEFT = 44;
const TOP = 6;
const BOTTOM = 20;

const hourLabel = (h: number) => String(h).padStart(2, "0");

/** Weekday x hour-of-day dots; a dot's area is proportional to the activity in that hour. */
export function PunchCard({ title, weekdays, cells, max, width = 600 }: { title: string; weekdays: readonly string[]; cells: ReadonlyArray<ReadonlyArray<number>>; max: number; width?: number }) {
  const rows = weekdays.length;
  const hours = Math.max(24, ...cells.map((r) => r.length));
  const fit = Math.floor(((width - LEFT - 2) / hours) * 100) / 100;
  const PITCH = Math.min(MAX_PITCH, Math.max(MIN_PITCH, fit));
  const scroll = fit < MIN_PITCH;
  const svgW = LEFT + hours * PITCH;
  const height = TOP + rows * PITCH + BOTTOM;
  const scaleMax = max > 0 ? max : Math.max(0, ...cells.flat());
  let peak: { day: string; hour: number; value: number } | null = null;
  for (const [d, row] of cells.entries()) {
    for (const [h, v] of row.entries()) {
      if (v > 0 && (peak === null || v > peak.value)) peak = { day: weekdays[d] ?? "", hour: h, value: v };
    }
  }
  const summary =
    `${title}: activity by weekday and hour` +
    (peak ? `, busiest ${peak.day} at ${hourLabel(peak.hour)}:00 (${formatCount(peak.value)})` : ", no activity") +
    ". The table that follows lists every value.";

  return (
    <ChartFrame
      label={title}
      scroll={scroll}
      table={
        <table>
          <caption>{title}</caption>
          <thead>
            <tr><th scope="col">Day</th>{Array.from({ length: hours }, (_, h) => <th key={h} scope="col">{hourLabel(h)}:00</th>)}</tr>
          </thead>
          <tbody>
            {weekdays.map((day, d) => (
              <tr key={day}>
                <th scope="row">{day}</th>
                {Array.from({ length: hours }, (_, h) => <td key={h}>{formatCount(cells[d]?.[h] ?? 0)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      <svg className="chart" role="img" aria-label={summary} width={svgW} height={height} viewBox={`0 0 ${svgW} ${height}`}>
        {weekdays.map((day, d) => (
          <text key={day} className="axis-text" x={LEFT - 8} y={TOP + d * PITCH + PITCH / 2 + 4} textAnchor="end">{day}</text>
        ))}
        {Array.from({ length: hours }, (_, h) =>
          h % 3 === 0 ? (
            <text key={h} className="axis-text" x={LEFT + h * PITCH + PITCH / 2} y={TOP + rows * PITCH + 14} textAnchor="middle">{hourLabel(h)}</text>
          ) : null,
        )}
        {cells.map((row, d) =>
          row.map((v, h) => {
            const r = punchRadius(v, scaleMax, PITCH / 2 - 1);
            return r > 0 ? <circle key={`${d}-${h}`} className="dot" cx={LEFT + h * PITCH + PITCH / 2} cy={TOP + d * PITCH + PITCH / 2} r={r} /> : null;
          }),
        )}
      </svg>
    </ChartFrame>
  );
}
