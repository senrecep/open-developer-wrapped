// Wrapped charts: SVG built from attributes only (the CSP allows no inline styles) and no transform attributes (the
// reduced-motion check expects every element's computed transform to be 'none'). Heatmaps use the ramp tokens, series
// the survey colours, and record red appears only on a record bar. Each chart is decorative for assistive technology
// and paired with a visually hidden table (or an accessible name) holding the same numbers.
import { Band } from "../ui/primitives";
import { heatmapCells, languageSegments, shareText, verticalBars } from "./model";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export interface BarDatum {
  key: string;
  label: string;
  value: number;
  /** The largest bar of an ordinary series: drawn in the deeper survey colour. */
  peak?: boolean;
  /** A personal record (only the busiest month's peak): the one place record red is used. */
  record?: boolean;
}

function barClass(d: BarDatum): string {
  if (d.record) return "wr-bar wr-bar-record";
  if (d.peak) return "wr-bar wr-bar-peak";
  return "wr-bar";
}

/**
 * Vertical bars with a label under every bar (or every `labelEvery`-th one). The bars stretch with the width; the
 * labels are HTML so they never stretch with them. The chart is aria-hidden; the table after it carries the numbers.
 */
export function BarChart({ data, caption, labelEvery = 1, height = 120 }: { data: readonly BarDatum[]; caption: string; labelEvery?: number; height?: number }) {
  const width = 320;
  const bars = verticalBars(data.map((d) => d.value), width, height);
  return (
    <figure className="wr-chart">
      <div className="wr-bars-wrap" aria-hidden="true">
        <svg className="wr-bars" viewBox={`0 0 ${width} ${height + 1}`} width="100%" height={height + 1} preserveAspectRatio="none" focusable="false">
          {bars.map((b, i) => {
            const d = data[i];
            if (!d) return null;
            return <rect key={d.key} className={barClass(d)} x={b.x} y={b.y} width={b.width} height={b.height} />;
          })}
          <line x1="0" y1={height + 0.5} x2={width} y2={height + 0.5} className="wr-axis" vectorEffect="non-scaling-stroke" />
        </svg>
        <ol className="wr-bar-labels">
          {data.map((d, i) => <li key={`l-${d.key}`} className={d.record ? "wr-bar-label-record" : undefined}>{i % labelEvery === 0 ? d.label : ""}</li>)}
        </ol>
      </div>
      <figcaption className="wr-chart-caption">{caption}</figcaption>
      <div className="sr-only">
        <table>
          <caption>{caption}</caption>
          <tbody>
            {data.map((d) => (
              <tr key={d.key}><th scope="row">{d.label}</th><td>{integer.format(d.value)}{d.record ? " (record)" : d.peak ? " (busiest)" : ""}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

const LEVEL_TEXT = ["No activity", "Light", "Moderate", "Busy", "Busiest"] as const;

/** A small calendar heatmap; levels come from the view model (0-4), so the chart never computes a value itself. */
export function MiniHeatmap({ days, caption }: { days: readonly { date: string; level: 0 | 1 | 2 | 3 | 4 }[]; caption: string }) {
  const cell = 9;
  const gap = 2;
  const layout = heatmapCells(days, cell, gap);
  if (layout.cells.length === 0) return null;
  const counts = [0, 0, 0, 0, 0];
  for (const c of layout.cells) counts[c.level] = (counts[c.level] ?? 0) + 1;
  return (
    <figure className="wr-chart">
      <svg className="wr-heat" viewBox={`0 0 ${layout.width} ${layout.height}`} width="100%" aria-hidden="true" focusable="false">
        {layout.cells.map((c) => (
          <rect key={c.date} className={`wr-heat-${c.level}`} x={c.x} y={c.y} width={cell} height={cell} />
        ))}
      </svg>
      <figcaption className="wr-chart-caption">{caption}</figcaption>
      <div className="sr-only">
        <table>
          <caption>{caption}: days per activity level</caption>
          <tbody>
            {LEVEL_TEXT.map((t, level) => (
              <tr key={t}><th scope="row">{t}</th><td>{counts[level] ?? 0} days</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

/** The language mix as one band (the Band primitive) with its legend; shares are printed, never colour alone. */
export function LanguageBand({ items, caption }: { items: readonly { name: string; share: number }[]; caption: string }) {
  const segments = languageSegments(items);
  if (segments.length === 0) return null;
  const total = segments.reduce((a, s) => a + s.value, 0);
  const label = `${caption}: ${segments.map((s) => `${s.label} ${shareText(s.value)}`).join(", ")}`;
  return (
    <div className="wr-band">
      <Band ariaLabel={label} segments={segments} total={total} formatValue={shareText} sumLine={false} />
    </div>
  );
}

/** Horizontal share bars (top repositories): the bar length is the share, the number is printed beside it. */
export function ShareBar({ share, label }: { share: number; label: string }) {
  const s = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0;
  return (
    <svg className="wr-share" viewBox="0 0 100 8" width="100%" height="8" preserveAspectRatio="none" role="img" aria-label={`${label}: ${shareText(s)} of commits`} focusable="false">
      <rect className="wr-share-track" x="0" y="0" width="100" height="8" />
      {s > 0 && <rect className="wr-share-fill" x="0" y="0" width={Math.max(1, s * 100)} height="8" />}
    </svg>
  );
}

/** A stacked bar of commit sets across providers (the "Venn" of the providers screen). */
export function OverlapBar({ segments, caption, note = null }: { segments: readonly { key: string; label: string; commits: number }[]; caption: string; note?: string | null }) {
  const total = segments.reduce((a, s) => a + Math.max(0, s.commits), 0);
  if (total <= 0) return null;
  let x = 0;
  return (
    <figure className="wr-chart">
      <svg className="wr-overlap" viewBox="0 0 100 14" width="100%" height="14" preserveAspectRatio="none" aria-hidden="true" focusable="false">
        {segments.map((s, i) => {
          const w = (Math.max(0, s.commits) / total) * 100;
          const rect = <rect key={s.key} className={`wr-cat-${(i % 4) + 1}`} x={x} y="0" width={w} height="14" />;
          x += w;
          return rect;
        })}
      </svg>
      <figcaption className="wr-legend">
        <ul className="wr-legend-list">
          {segments.map((s, i) => (
            <li key={s.key}>
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><rect width="12" height="12" className={`wr-swatch wr-cat-${(i % 4) + 1}`} /></svg>
              <span>{s.label}</span> <span className="wr-legend-value">{integer.format(s.commits)} commits</span>
            </li>
          ))}
        </ul>
        {note !== null && <p className="wr-chart-note" data-venn-note>{note}</p>}
        <span className="sr-only">{caption}</span>
      </figcaption>
    </figure>
  );
}
