import type { DashboardViewModel, LanguagesModel, TopRepoRow } from "@odw/reports";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { providerLabel } from "../capability-presentation";
import { Band, Footnote, FootnoteList, FootnoteRef, InstrumentPanel, RuledTable, type BandTone } from "../ui/primitives";
import { formatCount, formatPercent, readable } from "./format";
import { readyData, SectionView } from "./SectionView";

const CAT_TONES: readonly BandTone[] = ["cat-1", "cat-2", "cat-3", "cat-4", "cat-5", "cat-6", "cat-7"];
const percent = (n: number) => `${formatCount(n)}%`;

/** Whole percents that add up to exactly 100 (largest remainder), for older answers that carry only fractions. */
function wholePercents(shares: readonly number[]): number[] {
  const total = shares.reduce((a, b) => a + Math.max(0, b), 0);
  if (total <= 0) return shares.map(() => 0);
  const exact = shares.map((s) => (Math.max(0, s) / total) * 100);
  const out = exact.map(Math.floor);
  let rest = 100 - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (rest <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    rest -= 1;
  }
  return out;
}

function LanguageBand({ data }: { data: LanguagesModel }) {
  if (data.shares.length === 0) return <p className="muted empty-section">No languages detected</p>;
  const percents = data.shares.every((s) => typeof s.percent === "number") ? data.shares.map((s) => s.percent) : wholePercents(data.shares.map((s) => s.share));
  const segments = data.shares.map((s, i) => ({
    key: s.language,
    label: s.language,
    value: percents[i] ?? 0,
    tone: s.language === "Other" ? ("other" as const) : (CAT_TONES[i % CAT_TONES.length] ?? "cat-1"),
  }));
  return (
    <>
      <Band
        ariaLabel={`Languages: ${segments.map((s) => `${s.label} ${percent(s.value)}`).join(", ")}`}
        segments={segments}
        total={100}
        formatValue={percent}
      />
      {data.approximate && data.caption && <p className="muted section-caption">{data.caption}</p>}
    </>
  );
}

/** Top six detected languages plus Other as a 100% band, and the share of activity with no language data beside it. */
export function LanguagesPanel({ section }: { section: DashboardViewModel["languages"] }) {
  const data = readyData(section);
  const nd = data?.notDetected ?? null;
  const named = data ? data.shares.filter((s) => s.language !== "Other").length : 0;
  const hasOther = data ? data.shares.some((s) => s.language === "Other") : false;
  const title = named === 0 ? "Languages" : `Languages · top ${named}${hasOther ? " + other" : ""}`;
  return (
    <InstrumentPanel
      id="languages"
      title={title}
      meta="share of detected activity"
      footnotes={
        nd ? (
          <FootnoteList label="Notes on languages">
            <Footnote id="languages-not-detected" n={1}>
              {readable(nd.reason)}. These repositories are left out of the band, so its parts still add up to 100%.{" "}
              <Link to="/about-data#languages">How languages are detected</Link>
            </Footnote>
          </FootnoteList>
        ) : null
      }
    >
      <SectionView section={section} emptyText="No languages detected">
        {(l) => (
          <>
            <LanguageBand data={l} />
            {l.notDetected && (
              <p className="not-detected" data-not-detected="">
                Not detected: {percent(l.notDetected.percent)} of activity in {formatCount(l.notDetected.repoCount)}{" "}
                {l.notDetected.repoCount === 1 ? "repository" : "repositories"} without language data
                <FootnoteRef id="languages-not-detected" n={1} />
              </p>
            )}
          </>
        )}
      </SectionView>
    </InstrumentPanel>
  );
}

/** "GitHub", or "in both" for commits two providers saw; more than two read "in 3 hosts". */
function segmentLabel(ids: readonly string[]): string {
  if (ids.length === 1) return providerLabel(ids[0] ?? "");
  if (ids.length === 2) return `in both (${ids.map((id) => providerLabel(id)).join(" and ")})`;
  return `in ${ids.length} hosts`;
}

/** Commits split by the provider that saw them, the overlap as its own part, and the per-connection detail folded. */
export function ProviderPanel({ model, chipLabel }: { model: DashboardViewModel; chipLabel: (connectionId: string, providerId: string) => string }) {
  const band = model.providerBand ?? null;
  const rows = model.providerSplit;
  const value = (n: number | null): ReactNode => (n === null ? <span className="muted">Not available</span> : formatCount(n));
  const singles = band ? band.segments.filter((s) => s.providerIds.length === 1) : [];
  let tone = 0;
  const segments = band
    ? band.segments.map((s) => ({
        key: s.providerIds.join("+"),
        label: segmentLabel(s.providerIds),
        value: s.commits,
        tone: s.providerIds.length > 1 ? ("other" as const) : (CAT_TONES[tone++ % CAT_TONES.length] ?? "cat-1"),
      }))
    : [];
  return (
    <InstrumentPanel id="providers" title="By provider" meta="commits">
      {band ? (
        <Band
          ariaLabel={`Commits by provider: ${segments.map((s) => `${s.label} ${formatCount(s.value)}`).join(", ")}; ${formatCount(band.total)} in total`}
          segments={segments}
          total={band.total}
          formatValue={formatCount}
        />
      ) : (
        <p className="muted empty-section">Not available: commits could not be counted for the selected connections.</p>
      )}
      {band && singles.length < band.segments.length && (
        <p className="muted section-caption">A commit that two hosts both list is counted once, in its own part.</p>
      )}
      {rows.length > 0 && (
        <details className="disclosure per-connection">
          <summary>Per connection; a commit seen by two connections counts in both</summary>
          <RuledTable
            caption="Readings per connection"
            columns={[
              { key: "name", header: "Connection" },
              { key: "commits", header: "Commits", numeric: true },
              { key: "prsMerged", header: "PRs merged", numeric: true },
              { key: "reviewsGiven", header: "Reviews given", numeric: true },
            ]}
            rows={rows.map((r) => ({
              id: r.connectionId as string,
              name: chipLabel(r.connectionId, r.providerId),
              commits: value(r.commits),
              prsMerged: value(r.prsMerged),
              reviewsGiven: value(r.reviewsGiven),
            }))}
            rowKey={(r) => String(r.id)}
          />
        </details>
      )}
    </InstrumentPanel>
  );
}

/** Older answers send the rows as a bare list. */
function topReposOf(section: DashboardViewModel["topRepos"]): DashboardViewModel["topRepos"] {
  if (section.state !== "ready" || !Array.isArray(section.data)) return section;
  const rows = section.data as unknown as TopRepoRow[];
  return { state: "ready", data: { rows, totalRepos: rows.length } };
}

/** The most active repositories, ruled, with each one's share of the commits reading. */
export function TopReposPanel({ section: raw }: { section: DashboardViewModel["topRepos"] }) {
  const section = topReposOf(raw);
  const data = readyData(section);
  const title = data ? `Top repositories, ${formatCount(data.rows.length)} of ${formatCount(data.totalRepos)} · by commits` : "Top repositories";
  return (
    <InstrumentPanel id="top-repos" title={title}>
      <SectionView section={section}>
        {(d) =>
          d.rows.length === 0 ? (
            <p className="muted empty-section">No repository activity in this period.</p>
          ) : (
            <RuledTable
              caption={title}
              columns={[
                { key: "rank", header: "#", numeric: true },
                { key: "repo", header: "Repository" },
                { key: "commits", header: "Commits", numeric: true },
                { key: "share", header: "Share", numeric: true },
                { key: "primary", header: "Primary" },
                { key: "active", header: "Active (days)", numeric: true },
              ]}
              rows={d.rows.map((r, i) => ({
                key: r.label,
                rank: String(i + 1),
                repo: (
                  <>
                    <span className="repo-name">{r.label}</span>
                    {r.fullNames.length > 1 && <span className="muted repo-includes">Includes {r.fullNames.join(", ")}</span>}
                    <span className="muted repo-primary-inline">{r.primaryLanguage ?? "None detected"}</span>
                  </>
                ),
                commits: formatCount(r.commits),
                share: typeof r.share === "number" ? formatPercent(r.share) : "",
                primary: r.primaryLanguage ?? <span className="muted">None detected</span>,
                active: typeof r.activeDays === "number" ? formatCount(r.activeDays) : "",
              }))}
              rowKey={(r) => String(r.key)}
            />
          )
        }
      </SectionView>
    </InstrumentPanel>
  );
}
