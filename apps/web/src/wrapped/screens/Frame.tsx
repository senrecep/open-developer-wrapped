import type { WrappedScreen } from "@odw/reports";
import { useId, type ReactNode, type Ref } from "react";
import { Link } from "react-router";
import { internalHref } from "../../dashboard/format";
import { RecordStamp } from "../../ui/primitives";

/** What every screen component receives from the player. */
export interface ScreenProps<Id extends WrappedScreen["id"]> {
  screen: Extract<WrappedScreen, { id: Id }>;
  /** The player moves focus here (the h1 has tabIndex -1) whenever the screen changes. */
  headingRef: Ref<HTMLHeadingElement>;
  /** The report-wide coverage note, shown on every screen when coverage is partial. */
  coverageNote: string | null;
  /** Back to the first screen (the summary's Replay button). */
  onReplay: () => void;
  /** Share composer of a stored snapshot (the summary's Share link); absent for live reports such as monthly ones. */
  shareTo?: string | undefined;
}

/**
 * The shared record sheet of a Wrapped screen: the focusable h1, a visually hidden summary sentence, an optional
 * personal-record stamp (only busiest day, longest streak and busiest month pass one), the screen body, its notes and
 * the coverage note as footnotes, and the "About this number" link.
 */
export function Frame({ screen, headingRef, coverageNote, children, stamp = null }: { screen: WrappedScreen; headingRef: Ref<HTMLHeadingElement>; coverageNote: string | null; children: ReactNode; stamp?: string | null }) {
  const headingId = useId();
  const aboutHref = internalHref(screen.about.href);
  const aboutLabel = screen.about.label.trim();
  return (
    <section className={`wr-screen wr-screen-${screen.id}`} data-screen={screen.id} aria-labelledby={headingId}>
      <h1 id={headingId} ref={headingRef} tabIndex={-1} className="wr-title">{screen.title}</h1>
      {screen.ariaSummary.trim() !== "" && <p className="sr-only">{screen.ariaSummary}</p>}
      {stamp && <p className="wr-stamp" data-record-stamp=""><RecordStamp>{stamp}</RecordStamp></p>}
      <div className="wr-body">{children}</div>
      {(screen.notes.length > 0 || coverageNote) && (
        <ul className="wr-notes" aria-label="Notes">
          {screen.notes.map((n, i) => <li key={`n-${i}`}>{n}</li>)}
          {coverageNote && <li className="wr-coverage" data-coverage-note="">{coverageNote}</li>}
        </ul>
      )}
      {aboutHref && (
        <p className="wr-about">
          <Link className="wr-link" to={aboutHref}>
            About this number{aboutLabel !== "" && <span className="sr-only">: {aboutLabel}</span>}
          </Link>
        </p>
      )}
    </section>
  );
}
