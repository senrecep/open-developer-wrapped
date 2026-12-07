import type { ReactNode } from "react";

/**
 * A chart plus the visually hidden data table screen readers use instead of the drawing. With `scroll`, the drawing
 * sits in a labelled, focusable region that scrolls sideways (narrow screens only); otherwise it fits its container.
 */
export function ChartFrame({ label, children, table, scroll = false }: { label: string; children: ReactNode; table: ReactNode; scroll?: boolean }) {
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
