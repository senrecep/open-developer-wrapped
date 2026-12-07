import { formatCount } from "../../dashboard/format";
import { funnelWidths } from "../../dashboard/layout";

export interface FunnelStep { key: string; label: string; value: number }

/** Horizontal bars from the widest step down, each with its name and count in text; fits any width. */
export function Funnel({ title, steps }: { title: string; steps: readonly FunnelStep[] }) {
  const widths = funnelWidths(steps.map((s) => s.value));
  return (
    <dl className="funnel" aria-label={title}>
      {steps.map((s, i) => (
        <div key={s.key} className="funnel-row">
          <dt>{s.label}</dt>
          <dd className="funnel-bar" aria-hidden="true">
            <FunnelFill fraction={widths[i] ?? 0} />
          </dd>
          <dd className="num funnel-value">{formatCount(s.value)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Width through the CSSOM, which the style-src 'self' policy allows. */
function FunnelFill({ fraction }: { fraction: number }) {
  return <span style={{ width: `${(fraction * 100).toFixed(2)}%` }} />;
}
