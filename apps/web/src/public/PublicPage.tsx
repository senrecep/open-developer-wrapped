import { useEffect, useState } from "react";
import { useParams } from "react-router";
import {
  type CardTheme,
  SHARE_KPI_LABELS,
  SHARE_KPI_ORDER,
  type ShareFigure,
  type ShareSize,
  type ShareViewModel,
  shareFigureText,
  shareLanguagePercentText,
  sharePercentText,
  sharePeriodText,
  shareRepoNameText,
} from "@odw/reports/share";
import { ApiError } from "../api-client";
import { publicEmbedPath, publicPagePath, publicPageApi, publicPageUrlFrom, type PublicPageResponse } from "../api-client/public";
import { ThemeMenu } from "../components/shell/ThemeMenu";
import type { ReadingState } from "../ui/primitives";
import { EmptyState, ErrorState, Footnote, FootnoteList, FootnoteRef, InstrumentPanel, LoadingState, Reading, ReadingRow, RuledTable, Skeleton } from "../ui/primitives";
import { EmbedTabs } from "./EmbedTabs";
import { embedAlt } from "./snippets";
import "./public.css";

const NUMBER = new Intl.NumberFormat("en-US");
const DATE = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
const SIZE_LABELS: Record<ShareSize, string> = { landscape: "Landscape", square: "Square", story: "Story" };
const THEME_LABELS: Record<CardTheme, string> = { paper: "Paper", night: "Night", survey: "Survey" };
const SIZE_ORDER: readonly ShareSize[] = ["landscape", "square", "story"];
const SITE_TITLE = "Open Developer Wrapped";

type Load = { status: "loading" } | { status: "ready"; data: PublicPageResponse } | { status: "missing" } | { status: "error"; limited: boolean };

/** How a share figure reads as an instrument reading: a lower bound uses the partial state (≥), a bucket its text. */
export function figureReading(f: ShareFigure): { value: string; state: ReadingState } {
  if (f.kind === "bucket") return { value: shareFigureText(f), state: "value" };
  if (f.lowerBound) return { value: NUMBER.format(f.value), state: "partial" };
  return { value: NUMBER.format(f.value), state: f.value === 0 ? "zero" : "value" };
}

/** The footnote under a lower bound: "At least 64: …" for one, a general line when several figures are marked. */
export function lowerBoundNote(figures: readonly ShareFigure[]): string | null {
  const marked = figures.filter((f) => f.kind !== "bucket" && f.lowerBound);
  const only = marked[0];
  if (only === undefined) return null;
  if (marked.length === 1 && only.kind !== "bucket") return `At least ${NUMBER.format(only.value)}: some repositories were not fully read.`;
  return "Figures marked ≥ are lower bounds: some repositories were not fully read.";
}

function publishedText(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : DATE.format(d);
}

/** The header every state shares: the wordmark (not a link: a visitor has no app to go back to) and the theme menu. */
function PublicHeader({ period }: { period?: string }) {
  return (
    <header className="public-header">
      <span className="wordmark-static">
        <span className="wordmark-mark" aria-hidden="true">
          ODW
        </span>
        <span className="wordmark-name">Open Developer Wrapped</span>
      </span>
      {period !== undefined && <p className="public-header-period num">{period}</p>}
      <div className="public-header-theme">
        <ThemeMenu side="bottom" triggerClassName="btn quiet" />
      </div>
    </header>
  );
}

/** Public share page for /p/:slug: only the published allow-list projection, no session, no app chrome. */
export function PublicPage() {
  const { slug = "" } = useParams();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoad({ status: "loading" });
    publicPageApi.get(slug).then(
      (data) => live && setLoad({ status: "ready", data }),
      (e: unknown) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 404) setLoad({ status: "missing" });
        else setLoad({ status: "error", limited: e instanceof ApiError && e.status === 429 });
      },
    );
    return () => {
      live = false;
    };
  }, [slug, attempt]);

  useEffect(() => {
    if (load.status === "ready") {
      const vm = load.data.share;
      document.title = `${vm.identity.text} · ${sharePeriodText(vm.period)} · Developer Wrapped`;
    } else if (load.status === "missing") document.title = `Not found · ${SITE_TITLE}`;
  }, [load]);

  if (load.status === "loading") {
    return (
      <div className="public-page">
        <PublicHeader />
        <LoadingState label="Loading this Developer Wrapped..." />
        <Skeleton lines={4} />
      </div>
    );
  }
  if (load.status === "missing") {
    return (
      <div className="public-page" data-public-state="missing">
        <PublicHeader />
        <div className="public-missing">
          <h1 className="public-missing-title">Not found</h1>
          <EmptyState title="This page is not available">
            <p>The link may be mistyped, or its owner took the page down.</p>
          </EmptyState>
        </div>
      </div>
    );
  }
  if (load.status === "error") {
    return (
      <div className="public-page">
        <PublicHeader />
        <h1 className="sr-only">Developer Wrapped</h1>
        <ErrorState title={load.limited ? "Too many requests" : "This page could not load"} retry={() => setAttempt((n) => n + 1)}>
          <p>{load.limited ? "Wait a minute, then try again." : "Check your connection and try again."}</p>
        </ErrorState>
      </div>
    );
  }
  return <PublishedPage data={load.data} />;
}

function PublishedPage({ data }: { data: PublicPageResponse }) {
  const vm = data.share;
  const period = sharePeriodText(vm.period);
  const name = vm.identity.text;
  const alt = embedAlt(name, period);
  const commits = vm.kpis.find((k) => k.id === "commits");
  const kpis = SHARE_KPI_ORDER.flatMap((id) => vm.kpis.filter((k) => k.id === id));
  const landscape = data.cards.find((c) => c.size === "landscape") ?? data.cards[0];
  const pageUrl = (landscape && publicPageUrlFrom(landscape.png, data.slug)) ?? `${window.location.origin}${publicPagePath(data.slug)}`;
  const sizes = SIZE_ORDER.filter((s) => data.cards.some((c) => c.size === s));
  const published = publishedText(data.publishedAt);
  const isMarked = (f: ShareFigure) => f.kind !== "bucket" && f.lowerBound;
  const readingsNote = lowerBoundNote(kpis.map((k) => k.figure));
  const recordNote = lowerBoundNote([...kpis.map((k) => k.figure), ...vm.topRepos.slice(0, 3).map((r) => r.commits)]);
  const recordRef = (f: ShareFigure) => (isMarked(f) && recordNote ? <FootnoteRef id="record-lower-bound" n={1} /> : null);

  return (
    <article className="public-page" data-public-state="ready">
      <PublicHeader period={period} />

      <section className="public-hero" aria-labelledby="public-name">
        <h1 id="public-name" className="public-name">
          {name}
        </h1>
        <p className="public-lede">{heroLine(vm, commits?.figure, period)}</p>
      </section>

      <InstrumentPanel
        title="The year in readings"
        meta={<span className="num">{period}</span>}
        footnotes={
          readingsNote && (
            <FootnoteList>
              <Footnote id="readings-lower-bound" n={1}>{readingsNote}</Footnote>
            </FootnoteList>
          )
        }
      >
        <ReadingRow label="Activity readings">
          {kpis.map((k) => {
            const r = figureReading(k.figure);
            const ref = isMarked(k.figure) && readingsNote ? <FootnoteRef id="readings-lower-bound" n={1} /> : undefined;
            return <Reading key={k.id} label={SHARE_KPI_LABELS[k.id]} value={r.value} state={r.state} {...(ref ? { footnoteRef: ref } : {})} />;
          })}
        </ReadingRow>
      </InstrumentPanel>

      <InstrumentPanel title="Cards" meta="PNG downloads">
        <ul className="public-cards" aria-label="Card downloads">
          {sizes.flatMap((size) =>
            data.themes.map((theme) => {
              const label = `${SIZE_LABELS[size]} · ${THEME_LABELS[theme]}`;
              return (
                <li key={`${size}-${theme}`} className="public-card" data-size={size}>
                  <a className="public-card-link" href={publicEmbedPath(data.slug, "png", size, theme)} download={`developer-wrapped-${size}-${theme}.png`}>
                    <span className="public-card-frame">
                      <img src={publicEmbedPath(data.slug, "svg", size, theme)} alt={`${alt} (${SIZE_LABELS[size].toLowerCase()}, ${THEME_LABELS[theme].toLowerCase()} theme)`} loading="lazy" decoding="async" />
                    </span>
                    <span className="public-card-caption">
                      <span>{label}</span>
                      <span className="public-card-action">Download PNG</span>
                    </span>
                  </a>
                </li>
              );
            }),
          )}
        </ul>
      </InstrumentPanel>

      {landscape && (
        <InstrumentPanel title="Embed this card" meta="Landscape · Paper">
          <EmbedTabs targets={{ pageUrl, imageUrl: landscape.png, alt }} label="Embed code" />
        </InstrumentPanel>
      )}

      <InstrumentPanel
        title="The record"
        footnotes={
          recordNote && (
            <FootnoteList>
              <Footnote id="record-lower-bound" n={1}>{recordNote}</Footnote>
            </FootnoteList>
          )
        }
      >
        <div className="public-tables">
          <RuledTable
            caption="Readings"
            captionVisible
            columns={[
              { key: "measure", header: "Measure" },
              { key: "value", header: "Value", numeric: true },
            ]}
            rows={kpis.map((k) => ({ measure: SHARE_KPI_LABELS[k.id], value: <>{shareFigureText(k.figure)}{recordRef(k.figure)}</> }))}
            rowKey={(_, i) => i}
          />
          {vm.topRepos.length > 0 && (
            <RuledTable
              caption="Top repositories"
              captionVisible
              columns={[
                { key: "name", header: "Repository" },
                { key: "commits", header: "Commits", numeric: true },
                { key: "share", header: "Share", numeric: true },
              ]}
              rows={vm.topRepos.slice(0, 3).map((r) => ({ name: shareRepoNameText(r.name), commits: <>{shareFigureText(r.commits)}{recordRef(r.commits)}</>, share: sharePercentText(r.sharePermille) }))}
              rowKey={(_, i) => i}
            />
          )}
          {vm.languages.length > 0 && (
            <RuledTable
              caption="Languages"
              captionVisible
              columns={[
                { key: "name", header: "Language" },
                { key: "share", header: "Share", numeric: true },
              ]}
              rows={vm.languages.map((l) => ({ name: String(l.name), share: shareLanguagePercentText(l) }))}
              rowKey={(_, i) => i}
            />
          )}
        </div>
      </InstrumentPanel>

      <footer className="public-footer">
        <p>
          Published {published ? <time dateTime={data.publishedAt}>{published}</time> : "earlier"} · from a Wrapped snapshot · the owner can revoke this page
        </p>
      </footer>
    </article>
  );
}

function heroLine(vm: ShareViewModel, commits: ShareFigure | undefined, period: string): string {
  if (vm.quiet || commits === undefined) return `A quiet year: a record of ${period}.`;
  const n = shareFigureText(commits);
  const unit = commits.kind === "exact" && commits.value === 1 && !commits.lowerBound ? "commit" : "commits";
  return `${n} ${unit} in ${period}.`;
}
