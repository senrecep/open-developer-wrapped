import type { ReactNode } from "react";
import { useId } from "react";
import type { ReadingState } from "./reading";
import { PARTIAL_SR_TEXT, readingDisplay } from "./reading";

type HeadingLevel = 2 | 3 | 4;

/** A framed instrument: a ruled title bar, optional meta at the right, the body, and footnotes under a rule. */
export function InstrumentPanel({
  id,
  title,
  headingLevel = 2,
  meta,
  footnotes,
  children,
}: {
  id?: string;
  title: ReactNode;
  headingLevel?: HeadingLevel;
  meta?: ReactNode;
  footnotes?: ReactNode;
  children: ReactNode;
}) {
  const auto = useId();
  const headingId = `${id ?? auto}-title`;
  const H = `h${headingLevel}` as const;
  return (
    <section className="instrument" aria-labelledby={headingId} {...(id ? { id } : {})}>
      <header className="instrument-head">
        <H id={headingId} className="instrument-title">{title}</H>
        {meta != null && <div className="instrument-meta">{meta}</div>}
      </header>
      <div className="instrument-body">{children}</div>
      {footnotes != null && <footer className="instrument-foot">{footnotes}</footer>}
    </section>
  );
}

/** A row of readings: 6 columns wide from 1280px, 3 below, 2 on phones, 1 below 400px. */
export function ReadingRow({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <dl className="reading-row" {...(label ? { "aria-label": label } : {})}>
      {children}
    </dl>
  );
}

/** One measured value: an 11px label over a 32px mono reading. Unavailable and not-collected read as words. */
export function Reading({
  label,
  value,
  unit,
  detail,
  state,
  footnoteRef,
}: {
  label: ReactNode;
  value: string;
  unit?: string;
  detail?: ReactNode;
  state: ReadingState;
  footnoteRef?: ReactNode;
}) {
  const shown = readingDisplay(state, value);
  const isWord = state === "unavailable" || state === "not_collected";
  return (
    <div className="reading" data-state={state}>
      <dt className="reading-label">
        {label}
      </dt>
      <dd className="reading-value">
        {shown.atLeast && <PartialMark />}
        <span className={isWord ? "reading-word" : "num"}>{shown.text}</span>
        {!isWord && unit && <span className="reading-unit"> {unit}</span>}
        {footnoteRef}
      </dd>
      {detail != null && <dd className="reading-detail">{detail}</dd>}
    </div>
  );
}

/**
 * The one mark of a lower bound, wherever a figure is partial: an ochre square and "≥", read aloud as `srText` (end it with the space before the number). Put it
 * straight before the number it qualifies.
 */
export function PartialMark({ srText = `${PARTIAL_SR_TEXT}: ` }: { srText?: string }) {
  return (
    <>
      <span className="partial-mark" aria-hidden="true" data-partial-mark="" />
      <span className="partial-ge" aria-hidden="true">≥&nbsp;</span>
      <span className="sr-only">{srText}</span>
    </>
  );
}

/** A static, slightly rotated stamp for a personal record. Red is reserved for records. */
export function RecordStamp({ children }: { children: ReactNode }) {
  return (
    <span className="record-stamp">
      RECORD · {children}
    </span>
  );
}
