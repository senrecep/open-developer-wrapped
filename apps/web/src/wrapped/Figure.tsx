import type { InsightText, WrappedFigure } from "@odw/reports";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { notCollectedReasonLabel, providerListLabel } from "../capability-presentation";
import { internalHref } from "../dashboard/format";
import { COUNT_UP_MS, countUpText, figureSentence, figureText, insightDisplay } from "./model";

/** True when the user asked for reduced motion, or when motion cannot be detected (then nothing animates). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A number that counts up with requestAnimationFrame, only when reduced motion is off. With reduced motion the final
 * text renders on the first paint. The animated digits are hidden from screen readers, which read the final text.
 */
export function CountUp({ value, final, lowerBound }: { value: number; final: string; lowerBound: boolean }) {
  const [text, setText] = useState(() => (prefersReducedMotion() ? final : countUpText(value, final, 0, lowerBound)));
  useEffect(() => {
    if (prefersReducedMotion()) {
      setText(final);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const progress = (now - start) / COUNT_UP_MS;
      setText(countUpText(value, final, progress, lowerBound));
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, final, lowerBound]);
  return (
    <>
      <span className="wr-count" data-countup="" data-final={final} aria-hidden="true">{text}</span>
      <span className="sr-only">{final}</span>
    </>
  );
}

/** A circle with a slash: "no data here" without relying on colour. */
export function UnavailableGlyph() {
  return (
    <svg className="wr-glyph" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" />
      <line x1="4.5" y1="15.5" x2="15.5" y2="4.5" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

/**
 * One Wrapped number in its availability state: a value, a lower bound ("≥ N" with its note and a Partial badge), a
 * hatched "Not available" cell with the caveat (never 0), or a dashed "not collected" cell with its call to action.
 */
export function Figure({ label, figure, size = "md" }: { label: string; figure: WrappedFigure; size?: "lg" | "md" | "sm" }) {
  const cls = `wr-fig wr-fig-${size}`;
  switch (figure.kind) {
    case "value":
      return (
        <div className={cls} data-figure="value">
          <p className="wr-fig-value"><CountUp value={figure.value} final={figureText(figure)} lowerBound={false} /></p>
          <p className="wr-fig-label">{label}</p>
        </div>
      );
    case "lower_bound":
      return (
        <div className={cls} data-figure="lower_bound">
          <p className="wr-fig-value"><CountUp value={figure.value} final={figureText(figure)} lowerBound /></p>
          <p className="wr-fig-label">
            {label} <span className="wr-badge">Partial</span>
          </p>
          {figure.note.trim() !== "" && <p className="wr-fig-note">{figure.note}</p>}
        </div>
      );
    case "unavailable":
      return (
        <div className={`${cls} wr-hatch`} data-figure="unavailable" role="group" aria-label={figureSentence(label, figure)}>
          <p className="wr-fig-label">{label}</p>
          <p className="wr-fig-na"><UnavailableGlyph /> Not available</p>
          {figure.caveat.trim() !== "" && <p className="wr-fig-note">{figure.caveat}</p>}
          {figure.providerIds.length > 0 && <p className="wr-fig-note">On {providerListLabel(figure.providerIds)}</p>}
        </div>
      );
    case "not_collected": {
      const href = internalHref(figure.cta.href);
      return (
        <div className={`${cls} wr-dashed`} data-figure="not_collected">
          <p className="wr-fig-label">{label}</p>
          <p className="wr-fig-na">{figureText(figure)}</p>
          <p className="wr-fig-note">{notCollectedReasonLabel(figure.reason)}</p>
          {href ? (
            <p><Link className="btn small secondary" to={href}>{figure.cta.label.trim() || `Collect ${label.toLowerCase()}`}</Link></p>
          ) : (
            figure.cta.label.trim() !== "" && <p className="wr-fig-note">{figure.cta.label}</p>
          )}
        </div>
      );
    }
  }
}

/** One insight sentence, with the `{provider}` token resolved and the volume caption when the insight asks for it. */
export function Insight({ insight }: { insight: InsightText }) {
  return (
    <p className="wr-insight" data-insight={insight.id}>
      {insightDisplay(insight)}
      {insight.volumeCaption && <span className="wr-caption"> This counts activity, not its value.</span>}
    </p>
  );
}

export function Insights({ list }: { list: readonly InsightText[] }) {
  if (list.length === 0) return null;
  return (
    <div className="wr-insights">
      {list.map((i) => <Insight key={i.id} insight={i} />)}
    </div>
  );
}
