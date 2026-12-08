// Wrapped charts: SVG built from attributes only (the CSP allows no inline styles) and no transform attributes (the
// reduced-motion check expects every element's computed transform to be 'none'). Heatmaps use the ramp tokens, series
// the survey colours, and record red appears only on a record bar. Each chart is decorative for assistive technology
// and paired with a visually hidden table (or an accessible name) holding the same numbers.
import { Band } from "../ui/primitives";
import { heatmapCells, languagePercentText, languageSegments, shareText, verticalBars, type LanguageItem } from "./model";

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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface MonthTick {
  /** Week column of the heatmap. */
  col: number;
  /** Zero-based month (0 = January). */
  month: number;
  /** The short month name, or null for a tick without a label (too close to the right edge or to the next tick). */
  label: string | null;
}

/**
 * Month ticks for a week-column heatmap: a tick on the column holding each month's first day, and one on the first
 * column when the period starts mid-month and the next tick is far enough away. A label needs `room` columns to its
 * right, so a label never runs past the chart's edge.
 */
export function monthTicks(cells: readonly { date: string; x: number }[], step: number, columns: number, room = 4): MonthTick[] {
  const byCol = new Map<number, { month: number; first: boolean }>();
  for (const [i, c] of cells.entries()) {
    const m = /^\d{4}-(\d{2})-(\d{2})/.exec(c.date);
    if (!m) continue;
    const month = Number(m[1]) - 1;
    const first = m[2] === "01";
    if (month < 0 || month > 11 || (!first && i !== 0)) continue;
    const col = Math.round(c.x / step);
    // A month's first day wins over a mid-month period start in the same column.
    if (!byCol.has(col) || first) byCol.set(col, { month, first });
  }
  const sorted = [...byCol.entries()].sort((x, y) => x[0] - y[0]);
  // A period that starts mid-month gets a tick on its first column only when the next month is far enough away.
  const [head, second] = sorted;
  if (head && !head[1].first && (second?.[0] ?? columns) - head[0] < room) sorted.shift();
  return sorted.map(([col, t], i) => {
    const next = sorted[i + 1]?.[0] ?? columns;
    return { col, month: t.month, label: next - col >= room ? (MONTHS[t.month] ?? null) : null };
  });
}

/** A small calendar heatmap; levels come from the view model (0-4), so the chart never computes a value itself. */
export function MiniHeatmap({ days, caption }: { days: readonly { date: string; level: 0 | 1 | 2 | 3 | 4 }[]; caption: string }) {
  const cell = 9;
  const gap = 2;
  const layout = heatmapCells(days, cell, gap);
  if (layout.cells.length === 0) return null;
  const counts = [0, 0, 0, 0, 0];
  for (const c of layout.cells) counts[c.level] = (counts[c.level] ?? 0) + 1;
  const columns = Math.round((layout.width + gap) / (cell + gap));
  // On a phone every other label is hidden, counted among the labelled ticks so the first label always stays.
  let labelled = 0;
  const ticks = new Map(monthTicks(layout.cells, cell + gap, columns).map((t) => [t.col, { ...t, alt: t.label !== null && labelled++ % 2 === 1 }]));
  return (
    <figure className="wr-chart">
      <div className={columns <= 8 ? "wr-heat-wrap wr-heat-short" : "wr-heat-wrap"} aria-hidden="true">
        {/* One grid cell per week column, so a tick lines up with its column at any width without inline styles. */}
        <ol className="wr-months">
          {Array.from({ length: columns }, (_, col) => {
            const t = ticks.get(col);
            if (!t) return <li key={col} />;
            return (
              <li key={col} className={t.alt ? "wr-month wr-month-alt" : "wr-month"}>
                {t.label && <span className="wr-month-label">{t.label}</span>}
              </li>
            );
          })}
        </ol>
        <svg className="wr-heat" viewBox={`0 0 ${layout.width} ${layout.height}`} width="100%" focusable="false">
          {layout.cells.map((c) => (
            <rect key={c.date} className={`wr-heat-${c.level}`} x={c.x} y={c.y} width={cell} height={cell} />
          ))}
        </svg>
      </div>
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
export function LanguageBand({ items, caption }: { items: readonly LanguageItem[]; caption: string }) {
  const segments = languageSegments(items);
  if (segments.length === 0) return null;
  const total = segments.reduce((a, s) => a + s.value, 0);
  const label = `${caption}: ${segments.map((s) => `${s.label} ${languagePercentText(s.value)}`).join(", ")}`;
  return (
    <div className="wr-band">
      <Band ariaLabel={label} segments={segments} total={total} formatValue={languagePercentText} sumLine={false} />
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
