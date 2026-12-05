import type { ReactNode } from "react";

/**
 * A chart's scroll container (charts keep their natural width and scroll sideways on narrow screens) plus the
 * visually hidden data table that screen readers use instead of the drawing.
 */
export function ChartFrame({ label, children, table, scroll = true }: { label: string; children: ReactNode; table: ReactNode; scroll?: boolean }) {
  return (
    <>
      {scroll ? (
        <div className="chart-scroll" role="region" aria-label={`${label} (scrolls sideways)`} tabIndex={0}>
          {children}
        </div>
      ) : (
        children
      )}
      <div className="sr-only">{table}</div>
    </>
  );
}
