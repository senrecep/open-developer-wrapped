import type { InsightText, WrappedFigure } from "@odw/reports";
import NumberFlow, { useCanAnimate } from "@number-flow/react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { notCollectedReasonLabel, providerListLabel } from "../capability-presentation";
import { internalHref } from "../dashboard/format";
import { countUpTarget, figureSentence, figureText, insightDisplay, type CountUpTarget } from "./model";

/** True when the user asked for reduced motion, or when motion cannot be detected (then nothing animates). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const GROUPED = { useGrouping: true } as const;

/**
 * A number that counts up once when its screen becomes active: it starts at 0 and is set to the target on the next
 * frame, and NumberFlow animates the digits. With reduced motion the target renders on the first paint and nothing
 * moves. The animated digits are hidden from assistive technology; a visually hidden sibling carries the final text.
 * Without a target (a number the en-US grouping would not reproduce) the text renders as it is, without animation.
 */
export function CountUp({ target, text, unit }: { target: CountUpTarget | null; text: string; unit?: string }) {
  const canAnimate = useCanAnimate({ respectMotionPreference: true });
  const [shown, setShown] = useState(() => (target && !prefersReducedMotion() ? 0 : (target?.value ?? 0)));
  useEffect(() => {
    if (!target) return;
    if (prefersReducedMotion()) {
      setShown(target.value);
      return;
    }
    const frame = requestAnimationFrame(() => setShown(target.value));
    return () => cancelAnimationFrame(frame);
  }, [target?.value]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!target) {
    return (
      <span className="wr-count wr-count-static">
        {text}
        {unit && <span className="wr-unit"> {unit}</span>}
      </span>
    );
  }
  return (
    <>
      <span className="wr-count" data-countup="" data-final={target.final} aria-hidden="true">
        {target.prefix !== "" && <span className="wr-count-prefix">{target.prefix.trim()}</span>}
        <NumberFlow value={shown} locales="en-US" format={GROUPED} respectMotionPreference animated={canAnimate} />
        {unit && <span className="wr-unit">{unit}</span>}
      </span>
      <span className="sr-only">{unit ? `${text} ${unit}` : text}</span>
    </>
  );
}

/**
 * A reading written as text ("6 hours", "2,140 lines changed"): the number keeps the mono figure face and the words
 * after it are set as the sans unit, like the unit of a counted figure. Text without a leading number stays as it is.
 */
export function FigureText({ text }: { text: string }) {
  const m = /^([^\s\d]*\s?[\d][\d.,]*)\s+(\S.*)$/u.exec(text.trim());
  if (!m) return <>{text}</>;
  return (
    <>
      {m[1]}
      <span className="wr-unit">{m[2]}</span>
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
 * One Wrapped number in its availability state: a value, a lower bound ("≥ N" with its note and a Partial mark), a
 * hatched "Not available" cell with the caveat (never 0), or a dashed "not collected" cell with its call to action.
 * Size "lg" is the screen's one giant reading; "sm" is a row of a ruled list of supporting readings.
 */
export function Figure({ label, figure, size = "sm" }: { label: string; figure: WrappedFigure; size?: "lg" | "sm" }) {
  const cls = `wr-fig wr-fig-${size}`;
  switch (figure.kind) {
    case "value":
      return (
        <div className={cls} data-figure="value">
          <p className="wr-fig-label">{label}</p>
          <p className="wr-fig-value"><CountUp target={countUpTarget(figure)} text={figureText(figure)} /></p>
        </div>
      );
    case "lower_bound":
      return (
        <div className={cls} data-figure="lower_bound">
          <p className="wr-fig-label">
            {label} <span className="wr-badge">Partial</span>
          </p>
          <p className="wr-fig-value"><CountUp target={countUpTarget(figure)} text={figureText(figure)} /></p>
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
            <p><Link className="wr-link" to={href}>{figure.cta.label.trim() || `Collect ${label.toLowerCase()}`}</Link></p>
          ) : (
            figure.cta.label.trim() !== "" && <p className="wr-fig-note">{figure.cta.label}</p>
          )}
        </div>
      );
    }
  }
}

/** Supporting readings as a ruled list, one figure per row. */
export function RuledReadings({ children }: { children: readonly ReactNode[] }) {
  const rows = children.filter((c) => c !== null && c !== undefined && c !== false);
  if (rows.length === 0) return null;
  return (
    <ul className="wr-ruled">
      {rows.map((c, i) => <li key={i}>{c}</li>)}
    </ul>
  );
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
