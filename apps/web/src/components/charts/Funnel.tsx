import { formatCount } from "../../dashboard/format";
import { funnelWidths } from "../../dashboard/layout";
import { ChartFrame } from "./ChartFrame";

const LABEL_W = 150;
const BAR_W = 260;
const ROW = 28;
const NUM_W = 64;

export interface FunnelStep { key: string; label: string; value: number }

/** Horizontal bars from the widest step down, each labelled with its name and count. */
export function Funnel({ title, steps }: { title: string; steps: readonly FunnelStep[] }) {
  const widths = funnelWidths(steps.map((s) => s.value));
  const width = LABEL_W + BAR_W + NUM_W;
  const height = steps.length * ROW;
  const summary = `${title}: ${steps.map((s) => `${s.label} ${formatCount(s.value)}`).join(", ")}.`;
  return (
    <ChartFrame
      label={title}
      table={
        <table>
          <caption>{title}</caption>
          <thead><tr><th scope="col">Step</th><th scope="col">Pull requests</th></tr></thead>
          <tbody>{steps.map((s) => <tr key={s.key}><th scope="row">{s.label}</th><td>{formatCount(s.value)}</td></tr>)}</tbody>
        </table>
      }
    >
      <svg className="chart" role="img" aria-label={summary} width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        {steps.map((s, i) => {
          const w = Math.max((widths[i] ?? 0) * BAR_W, s.value > 0 ? 2 : 0);
          const y = i * ROW;
          return (
            <g key={s.key}>
              <text x={0} y={y + ROW / 2 + 4}>{s.label}</text>
              <rect className="grid-line" x={LABEL_W} y={y + 6} width={BAR_W} height={ROW - 12} fill="none" />
              <rect className="bar" x={LABEL_W} y={y + 6} width={w} height={ROW - 12} rx={2} />
              <text x={LABEL_W + BAR_W + 8} y={y + ROW / 2 + 4}>{formatCount(s.value)}</text>
            </g>
          );
        })}
      </svg>
    </ChartFrame>
  );
}
