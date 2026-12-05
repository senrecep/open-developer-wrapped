import { formatCount, formatPercent } from "../../dashboard/format";
import { donutSegments } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const SIZE = 140;
const R = 52;
const STROKE = 22;

export interface DonutDatum { key: string; label: string; value: number }

/** A ring split by share, with a legend that states each label, count and percentage in text. */
export function Donut({ title, data }: { title: string; data: readonly DonutDatum[] }) {
  const segs = donutSegments(data.map((d) => d.value), R);
  const total = segs.reduce((a, s) => a + s.value, 0);
  const c = 2 * Math.PI * R;
  const parts = data.map((d, i) => `${d.label} ${formatCount(d.value)} (${formatPercent(segs[i]?.fraction ?? 0)})`);
  const summary = `${title}: ${formatCount(total)} in total. ${parts.join(", ")}.`;
  return (
    <div className="row-start">
      <ChartFrame
        label={title}
        scroll={false}
        table={
          <table>
            <caption>{title}</caption>
            <thead><tr><th scope="col">State</th><th scope="col">Count</th><th scope="col">Share</th></tr></thead>
            <tbody>
              {data.map((d, i) => (
                <tr key={d.key}><th scope="row">{d.label}</th><td>{formatCount(d.value)}</td><td>{formatPercent(segs[i]?.fraction ?? 0)}</td></tr>
              ))}
            </tbody>
          </table>
        }
      >
        <svg className="chart" role="img" aria-label={summary} width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
          <circle className="donut-ring" cx={SIZE / 2} cy={SIZE / 2} r={R} strokeWidth={STROKE} />
          {segs.map((s, i) =>
            s.length > 0 ? (
              <circle
                key={data[i]?.key ?? i}
                className={`seg cat-${(i % 4) + 1}`}
                cx={SIZE / 2}
                cy={SIZE / 2}
                r={R}
                strokeWidth={STROKE}
                strokeDasharray={`${s.length} ${c - s.length}`}
                strokeDashoffset={-s.offset}
                transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
              />
            ) : null,
          )}
          <text x={SIZE / 2} y={SIZE / 2 + 6} textAnchor="middle" className="donut-total">{formatCount(total)}</text>
        </svg>
      </ChartFrame>
      <ul className="legend" aria-hidden="true">
        {data.map((d, i) => (
          <li key={d.key}>
            <svg width="12" height="12" viewBox="0 0 12 12"><rect className={`swatch cat-${(i % 4) + 1}`} width="12" height="12" rx="2" /></svg>
            {parts[i]}
          </li>
        ))}
      </ul>
    </div>
  );
}
