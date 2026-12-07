import type { MonthlyPoint } from "@odw/reports";
import { useId } from "react";
import { formatCount } from "../../dashboard/format";
import { barLayout, labelRows, niceMax, niceTickCount, normalLineY, ticks } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const PLOT_H = 168;
const TOP = 24;
const LABEL_ROW = 14;

/**
 * Twelve monthly bars that always fit the measured width (the viewBox is in real pixels, so text keeps its size), a
 * dashed "normal" line at the mean of the elapsed months, the record month in record ink, and hatched placeholders
 * for months that have not happened yet. Month labels move onto two rows when a slot is too narrow for one.
 */
export function MonthlyChart({
  title,
  points,
  normal,
  width,
  valueLabel,
}: {
  title: string;
  points: readonly MonthlyPoint[];
  normal: number;
  width: number;
  valueLabel: string;
}) {
  const raw = useId();
  const hatchId = `hatch-${raw.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const axisW = width < 420 ? 30 : 40;
  const plotW = Math.max(120, width - axisW - 4);
  const total = axisW + plotW + 4;
  const max = niceMax(Math.max(normal, ...points.filter((p) => p.elapsed).map((p) => p.value)));
  const bars = barLayout(points.map((p) => (p.elapsed ? p.value : 0)), plotW, PLOT_H, max, 0.28);
  const slot = plotW / Math.max(1, points.length);
  const rows = labelRows(points.length, slot, 30);
  const stagger = rows.some((r) => r > 0);
  const height = TOP + PLOT_H + LABEL_ROW * (stagger ? 2 : 1) + 6;
  const normalY = TOP + normalLineY(normal, PLOT_H, max);
  const normalText = `normal = ${formatCount(Math.round(normal))}/mo`;
  const record = points.find((p) => p.record) ?? null;
  const pending = points.filter((p) => !p.elapsed);
  const summary =
    `${title}: ${formatCount(points.reduce((a, p) => a + (p.elapsed ? p.value : 0), 0))} ${valueLabel.toLowerCase()} in total, ` +
    `normal ${formatCount(Math.round(normal))} a month` +
    (record ? `, record month ${record.label} (${formatCount(record.value)})` : "") +
    (pending.length > 0 ? `; ${pending.length} ${pending.length === 1 ? "month has" : "months have"} not happened yet` : "") +
    ". The table that follows lists every month.";

  return (
    <ChartFrame
      label={title}
      table={
        <table>
          <caption>{title}</caption>
          <thead><tr><th scope="col">Month</th><th scope="col">{valueLabel}</th><th scope="col">Note</th></tr></thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.month}>
                <th scope="row">{p.label}</th>
                <td>{p.elapsed ? formatCount(p.value) : "Not yet"}</td>
                <td>{!p.elapsed ? "Month not yet elapsed" : p.record ? "Record month" : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      <svg className="chart monthly-chart" role="img" aria-label={summary} width={total} height={height} viewBox={`0 0 ${total} ${height}`}>
        <defs>
          <pattern id={hatchId} patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
            <rect className="hatch-bg" width="6" height="6" />
            <line className="hatch-line" x1="0" y1="0" x2="0" y2="6" />
          </pattern>
        </defs>
        {ticks(max, niceTickCount(max)).map((t) => {
          const y = TOP + PLOT_H - (t / max) * PLOT_H;
          return (
            <g key={t}>
              <line className="grid-line" x1={axisW} x2={axisW + plotW} y1={y} y2={y} />
              <text className="axis-text" x={axisW - 6} y={y + 4} textAnchor="end">{formatCount(t)}</text>
            </g>
          );
        })}
        {bars.map((b, i) => {
          const p = points[i];
          if (!p) return null;
          const cx = axisW + b.x + b.width / 2;
          const labelY = TOP + PLOT_H + LABEL_ROW + (rows[i] ?? 0) * LABEL_ROW - 2;
          return (
            <g key={p.month} data-month={p.month} data-elapsed={p.elapsed ? "true" : "false"}>
              {p.elapsed ? (
                <rect
                  className={p.record ? "bar bar-record" : "bar"}
                  {...(p.record ? { "data-record": "" } : {})}
                  x={axisW + b.x}
                  y={TOP + b.y}
                  width={b.width}
                  height={b.height}
                />
              ) : (
                <rect className="bar-pending" fill={`url(#${hatchId})`} x={axisW + b.x} y={TOP} width={b.width} height={PLOT_H} />
              )}
              {p.record && (
                <text className="bar-record-value" data-record="" x={cx} y={TOP + b.y - 5} textAnchor="middle">{formatCount(p.value)}</text>
              )}
              <text className="month-label" x={cx} y={labelY} textAnchor="middle">{p.label}</text>
            </g>
          );
        })}
        <line className="normal-line" x1={axisW} x2={axisW + plotW} y1={normalY} y2={normalY} />
        <text className="normal-label" x={axisW + plotW} y={Math.max(11, normalY - 5)} textAnchor="end">{normalText}</text>
        <line className="axis-line" x1={axisW} x2={axisW + plotW} y1={TOP + PLOT_H} y2={TOP + PLOT_H} />
      </svg>
    </ChartFrame>
  );
}
