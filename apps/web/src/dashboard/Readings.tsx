import type { DashboardKpiId, DashboardViewModel, TileModel } from "@odw/reports";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { Tile } from "../components/Tile";
import { Footnote, FootnoteList, FootnoteRef, InstrumentPanel } from "../ui/primitives";
import { coAuthoredTileView, formatCount, isLowerBoundDetail, readable } from "./format";

/** The six headline readings when an older server sends no `headline` list. */
export const DEFAULT_HEADLINE: readonly DashboardKpiId[] = ["commits", "active_days", "longest_streak", "prs_opened", "prs_merged", "reviews_given"];

/** Headline and secondary tiles, in the server's order; ids the model does not carry are skipped. */
export function splitReadings(model: Pick<DashboardViewModel, "kpis" | "headline">): { headline: TileModel[]; secondary: TileModel[] } {
  const ids = Array.isArray(model.headline) && model.headline.length > 0 ? model.headline : DEFAULT_HEADLINE;
  const byId = new Map(model.kpis.map((k) => [k.id, k] as const));
  const headline = ids.map((id) => byId.get(id)).filter((t): t is TileModel => t !== undefined);
  const shown = new Set(headline.map((t) => t.id));
  return { headline, secondary: model.kpis.filter((k) => !shown.has(k.id)) };
}

interface Note { id: string; body: ReactNode }

/** Footnotes of a set of tiles: one for every partial reading, one for every methodology note. */
function notesFor(tiles: readonly TileModel[], prefix: string): { notes: Note[]; refs: Map<string, string[]> } {
  const notes: Note[] = [];
  const refs = new Map<string, string[]>();
  const add = (tile: TileModel, id: string, body: ReactNode) => {
    notes.push({ id, body });
    refs.set(tile.id, [...(refs.get(tile.id) ?? []), id]);
  };
  for (const t of tiles) {
    if (t.state.kind === "partial") {
      const n = t.state.missingRepos.length;
      add(
        t,
        `${prefix}-${t.id}-partial`,
        <>
          {t.label}: at least {formatCount(t.state.lowerBound)}.{" "}
          {n === 1 ? "1 repository was" : `${formatCount(n)} repositories were`} not fully read, so this is a lower bound.{" "}
          <Link to="/about-data#coverage">How coverage is measured</Link>
        </>,
      );
    }
    if (isLowerBoundDetail(t) && t.state.kind === "value") {
      add(
        t,
        `${prefix}-${t.id}-lower-bound`,
        <>
          {t.label}: at least {formatCount(t.state.value)}. The run touches days outside the collected data, so it may be longer.{" "}
          <Link to="/about-data#streaks">How streaks are counted</Link>
        </>,
      );
    }
    if (t.footnote) add(t, `${prefix}-${t.id}-note`, <>{t.label}: {readable(t.footnote)}</>);
  }
  return { notes, refs };
}

function readingTiles({ tiles, prefix, className }: { tiles: readonly TileModel[]; prefix: string; className: string }) {
  const { notes, refs } = notesFor(tiles, prefix);
  const number = new Map(notes.map((n, i) => [n.id, i + 1] as const));
  return {
    grid: (
      <div className={className}>
        {tiles.map((t) => (
          <Tile
            key={t.id}
            tile={t}
            footnoteRefs={(refs.get(t.id) ?? []).map((id) => <FootnoteRef key={id} id={id} n={number.get(id) ?? 0} />)}
          />
        ))}
      </div>
    ),
    notes:
      notes.length > 0 ? (
        <FootnoteList label={`Notes on the readings`}>
          {notes.map((n, i) => (
            <Footnote key={n.id} id={n.id} n={i + 1}>{n.body}</Footnote>
          ))}
        </FootnoteList>
      ) : null,
  };
}

/** The six headline readings in a ruled instrument panel, with footnotes for partial values. */
export function HeadlineReadings({ tiles, meta }: { tiles: readonly TileModel[]; meta: ReactNode }) {
  const { grid, notes } = readingTiles({ tiles, prefix: "headline", className: "tiles tiles-headline" });
  return (
    <InstrumentPanel id="readings" title="Readings" meta={meta} footnotes={notes}>
      {grid}
    </InstrumentPanel>
  );
}

/** Current streak, active repositories and lines changed, plus the co-authored aside (never one of the readings). */
export function SecondaryReadings({ tiles, model }: { tiles: readonly TileModel[]; model: DashboardViewModel }) {
  const { grid, notes } = readingTiles({ tiles, prefix: "secondary", className: "tiles tiles-secondary" });
  const coAuthored = coAuthoredTileView(model);
  return (
    <InstrumentPanel id="more-readings" title="More readings" footnotes={notes}>
      {grid}
      {coAuthored && (
        <div className="tiles-aside" data-aside="co_authored">
          <Tile tile={coAuthored} />
        </div>
      )}
    </InstrumentPanel>
  );
}
