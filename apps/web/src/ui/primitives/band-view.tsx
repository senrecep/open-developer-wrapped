import type { BandSegment } from "./band";
import { assertBandSum, bandRects, bandSumLine } from "./band";

const VIEW_WIDTH = 1000;
const VIEW_HEIGHT = 24;

/**
 * A horizontal band showing how a total splits, with a two-column legend and a "a + b + ... = total" line so the
 * arithmetic is on the page. In development the parts must add up to the total.
 */
export function Band({
  ariaLabel,
  segments,
  total,
  formatValue,
  sumLine = true,
}: {
  ariaLabel: string;
  segments: readonly BandSegment[];
  total: number;
  formatValue: (n: number) => string;
  sumLine?: boolean;
}) {
  if (import.meta.env?.DEV) assertBandSum(segments, total);
  const rects = bandRects(segments, total, VIEW_WIDTH);
  return (
    <figure className="band">
      <svg
        className="band-bar"
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={ariaLabel}
      >
        <rect className="band-track" x={0} y={0} width={VIEW_WIDTH} height={VIEW_HEIGHT} />
        {rects.map((r) => (
          <rect key={r.key} className={`band-seg tone-${r.tone}`} x={r.x} y={0} width={r.width} height={VIEW_HEIGHT} />
        ))}
      </svg>
      <ul className="band-legend">
        {segments.map((s) => (
          <li key={s.key}>
            <span className={`band-swatch tone-${s.tone}`} aria-hidden="true" />
            <span className="band-legend-label">{s.label}</span>
            <span className="band-legend-value num">{formatValue(s.value)}</span>
          </li>
        ))}
      </ul>
      {sumLine && <figcaption className="band-sum num">{bandSumLine(segments, total, formatValue)}</figcaption>}
    </figure>
  );
}
