import { createContext, useContext, useId, type ReactNode } from "react";
import { Link } from "react-router";
import { coverageReasonLabel, notCollectedReasonLabel, providerListLabel, unavailableReasonLabel } from "../capability-presentation";
import { formatCount, internalHref, isLowerBoundDetail, readable, tileDescription, type TileView } from "../dashboard/format";
import { PartialMark } from "../ui/primitives";

/** True while the first sync of the selected connections is running; "not synced yet" tiles then say so. */
export const FirstSyncContext = createContext(false);

/**
 * One reading. Every state is told apart by text and shape, never by colour alone: a plain number, a muted "0" with
 * "None in this period", an ochre mark with "≥ N" and a footnote, a hatched cell with a glyph and no number, a dashed
 * cell with a call to action, and a confirm-your-emails cell. A reading shown beside the KPIs (co-authored commits)
 * also carries a short note under its label, such as "not included in totals". `footnoteRefs` are the superscript
 * links to the panel's footnotes for this reading.
 */
export function Tile({ tile, displayNames, footnoteRefs }: { tile: TileView; displayNames?: ReadonlyMap<string, string>; footnoteRefs?: ReactNode }) {
  const labelId = useId();
  const s = tile.state;
  const about = internalHref(tile.aboutHref);
  const common = { className: "tile", "data-kpi": tile.id, "data-state": s.kind, role: "group" } as const;

  if (s.kind === "unavailable") {
    const aboutHref = internalHref(s.aboutHref) ?? about;
    return (
      <div {...common} aria-label={tileDescription(tile, displayNames)}>
        <div className="tile-head">
          <UnavailableGlyph />
          <h3 className="tile-label" id={labelId}>{tile.label}</h3>
        </div>
        {tile.note && <p className="tile-note tile-aside-note">{tile.note}</p>}
        <p className="tile-note-strong">Not available on {providerListLabel(s.providerIds, displayNames)}</p>
        <p className="tile-note">{unavailableReasonLabel(s.reason)}</p>
        {s.caveat && <p className="tile-note">{s.caveat}</p>}
        {aboutHref && (
          <p className="tile-foot">
            <Link className="caveat-chip" to={aboutHref} aria-label={`Why ${tile.label} is not available`}>Why not?</Link>
          </p>
        )}
      </div>
    );
  }

  // A streak that may run on past the collected days is a lower bound: marked like a partial reading, explained in its footnote.
  const lowerBound = isLowerBoundDetail(tile);
  // "How it is counted" sits directly under the figure, before any list of missing repositories.
  const aboutLink = about && s.kind !== "identity_unresolved" && s.kind !== "not_collected" ? (
    <p className="tile-foot">
      <Link className="tap" to={about} aria-label={`How ${tile.label} is counted`}>How it is counted</Link>
    </p>
  ) : null;
  const unit = tile.unit ? <span className="tile-unit"> {tile.unit}</span> : null;
  return (
    <div {...common} aria-labelledby={labelId}>
      <h3 className="tile-label" id={labelId}>{tile.label}</h3>
      {tile.note && <p className="tile-note tile-aside-note">{tile.note}</p>}
      {s.kind === "value" && (
        <p className="tile-value">
          {lowerBound && <PartialMark srText="at least (the streak may be longer) " />}
          <span className="num">{formatCount(s.value)}</span>
          {unit}
          {footnoteRefs}
        </p>
      )}
      {s.kind === "value" && aboutLink}
      {s.kind === "zero" && (
        <>
          <p className="tile-value">
            <span className="num">0</span>
            {unit}
            {footnoteRefs}
          </p>
          <p className="tile-note">None in this period</p>
          {aboutLink}
        </>
      )}
      {s.kind === "partial" && (
        <>
          <p className="tile-value">
            <PartialMark srText="at least " />
            <span className="num">{formatCount(s.lowerBound)}</span>
            {unit}
            {footnoteRefs}
          </p>
          {aboutLink}
          {s.missingRepos.length > 0 && (
            <details>
              <summary>
                {s.missingRepos.length === 1 ? "1 repository missing" : `${formatCount(s.missingRepos.length)} repositories missing`}
              </summary>
              <ul>
                {s.missingRepos.map((r) => (
                  <li key={r.fullName}><code>{r.fullName}</code>: {coverageReasonLabel(r.reason)}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {s.kind === "not_collected" && <NotCollected label={s.cta.label} href={s.cta.href} reason={s.reason} tileLabel={tile.label} />}
      {s.kind === "identity_unresolved" && (
        <>
          <p className="tile-note">Waiting for you to confirm which emails are yours.</p>
          <p className="tile-foot">
            <Link className="btn small" to={internalHref(s.cta.href) ?? "/identity"}>{s.cta.label || "Confirm your emails"}</Link>
          </p>
        </>
      )}
      {tile.detail && !lowerBound && <p className="tile-note">{readable(tile.detail)}</p>}
    </div>
  );
}

function NotCollected({ label, href, reason, tileLabel }: { label: string; href: string; reason: string; tileLabel: string }) {
  const target = internalHref(href);
  const syncing = useContext(FirstSyncContext);
  if (syncing && reason === "not_synced_yet") {
    return (
      <>
        <p className="tile-note-strong">Not collected</p>
        <p className="tile-note">Sync in progress.</p>
      </>
    );
  }
  return (
    <>
      <p className="tile-note-strong">Not collected</p>
      <p className="tile-note">{notCollectedReasonLabel(reason)}</p>
      <p className="tile-foot">
        {target ? (
          <Link className="btn small secondary" to={target} aria-label={label ? undefined : `Collect ${tileLabel}`}>{label || `Collect ${tileLabel}`}</Link>
        ) : (
          label && <span className="tile-note">{label}</span>
        )}
      </p>
    </>
  );
}

/** A circle with a slash: "no data here" without relying on colour. */
function UnavailableGlyph() {
  return (
    <svg className="tile-glyph" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" />
      <line x1="4.5" y1="15.5" x2="15.5" y2="4.5" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}
