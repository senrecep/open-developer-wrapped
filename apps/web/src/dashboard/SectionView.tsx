import type { Section } from "@odw/reports";
import { useContext, type ReactNode } from "react";
import { Link } from "react-router";
import { unavailableReasonLabel } from "../capability-presentation";
import { FirstSyncContext } from "../components/Tile";
import { internalHref, readable } from "./format";

/** Renders a section's data, or says in words why there is none (empty, unavailable, or not collected yet). */
export function SectionView<T>({ section, children, emptyText }: { section: Section<T>; children: (data: T) => ReactNode; emptyText?: string }) {
  const syncing = useContext(FirstSyncContext);
  switch (section.state) {
    case "ready":
      return <>{children(section.data)}</>;
    case "empty":
      return <p className="muted empty-section">{emptyText ?? (section.message ? readable(section.message) : "Nothing in this period.")}</p>;
    case "unavailable":
      return (
        <div className="section-unavailable">
          <p className="tile-note-strong">Not available</p>
          <p className="empty-section">{unavailableReasonLabel(section.reason)}</p>
          {section.caveat && <p className="empty-section">{section.caveat}</p>}
        </div>
      );
    case "not_collected": {
      const href = internalHref(section.cta.href);
      if (syncing && section.reason === "not_synced_yet") {
        return (
          <div className="section-not-collected">
            <p className="tile-note-strong">Not collected</p>
            <p className="muted">Sync in progress.</p>
          </div>
        );
      }
      return (
        <div className="section-not-collected">
          <p className="tile-note-strong">Not collected</p>
          {href ? (
            <p><Link className="btn small secondary" to={href}>{section.cta.label || "Collect this data"}</Link></p>
          ) : (
            section.cta.label && <p className="muted">{section.cta.label}</p>
          )}
        </div>
      );
    }
  }
}

/** The data of a ready section, else null. */
export function readyData<T>(section: Section<T> | undefined | null): T | null {
  return section && section.state === "ready" ? section.data : null;
}
