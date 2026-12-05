import type { ChartPoint } from "@odw/reports";
import { formatCount } from "../../dashboard/format";
import { barLayout, niceMax, ticks } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const PLOT_H = 140;
const AXIS_W = 44;
const LABEL_H = 22;
const TOP = 8;

/** Vertical bars, one per point (e.g. commits per month), with a 0-based value axis. */
export function BarChart({ title, points, valueLabel }: { title: string; points: readonly ChartPoint[]; valueLabel: string }) {
  const max = niceMax(Math.max(0, ...points.map((p) => p.value)));
  const slot = 40;
  const plotW = Math.max(points.length, 1) * slot;
  const width = AXIS_W + plotW;
  const height = TOP + PLOT_H + LABEL_H;
  const bars = barLayout(points.map((p) => p.value), plotW, PLOT_H, max, 0.3);
  const total = points.reduce((a, p) => a + Math.max(0, p.value), 0);
  const peak = points.reduce<ChartPoint | null>((best, p) => (best === null || p.value > best.value ? p : best), null);
  const summary =
    `${title}: ${formatCount(total)} ${valueLabel.toLowerCase()} in total` +
    (peak && peak.value > 0 ? `, most in ${peak.label} (${formatCount(peak.value)})` : "") +
    ". The table that follows lists every value.";

  return (
    <ChartFrame
      label={title}
      table={
        <table>
          <caption>{title}</caption>
          <thead><tr><th scope="col">Period</th><th scope="col">{valueLabel}</th></tr></thead>
          <tbody>
            {points.map((p) => <tr key={p.key}><th scope="row">{p.label}</th><td>{formatCount(p.value)}</td></tr>)}
          </tbody>
        </table>
      }
    >
      <svg className="chart" role="img" aria-label={summary} width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        {ticks(max, 4).map((t) => {
          const y = TOP + PLOT_H - (t / max) * PLOT_H;
          return (
            <g key={t}>
              <line className="grid-line" x1={AXIS_W} x2={width} y1={y} y2={y} />
              <text x={AXIS_W - 6} y={y + 4} textAnchor="end">{formatCount(t)}</text>
            </g>
          );
        })}
        {bars.map((b, i) => {
          const p = points[i];
          if (!p) return null;
          return (
            <g key={p.key}>
              <rect className="bar" x={AXIS_W + b.x} y={TOP + b.y} width={b.width} height={b.height} rx={2} />
              <text x={AXIS_W + b.x + b.width / 2} y={TOP + PLOT_H + 16} textAnchor="middle">{p.label}</text>
            </g>
          );
        })}
      </svg>
    </ChartFrame>
  );
}
