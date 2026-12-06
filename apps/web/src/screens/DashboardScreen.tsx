import type { DashboardViewModel, HeatmapModel, Section } from "@odw/reports";
import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { api, dashboardQueryString, errorMessage, type ConnectionView, type DashboardScopeParam, type Me } from "../api-client";
import {
  coverageCaveatLabel,
  coverageReasonLabel,
  issueLabel,
  providerLabel,
  reviewStateLabel,
  unavailableReasonLabel,
} from "../capability-presentation";
import { AppHeader, isUnauthorized, SessionGate } from "../components/AppShell";
import { connectionLabels } from "../connections/connection-labels";
import { BarChart } from "../components/charts/BarChart";
import { Donut } from "../components/charts/Donut";
import { Funnel } from "../components/charts/Funnel";
import { Heatmap, HeatLegend } from "../components/charts/Heatmap";
import { PunchCard } from "../components/charts/PunchCard";
import { FirstSyncContext, Tile } from "../components/Tile";
import { formatDateTime, relativeTime } from "../components/time";
import { usePolled } from "../components/usePolled";
import { coAuthoredTileView, coverageCaveatRepos, dateKindNoticeText, formatCount, formatHours, formatPercent, internalHref, readable } from "../dashboard/format";
import { ratioFraction, shareFractions } from "../dashboard/layout";
import { dashboardSearchParams, parseDashboardSearch, toDashboardQuery, toggleConnection, type DashboardSearch } from "../dashboard/query";
import { Card } from "../ui";

export function DashboardScreen() {
  return <SessionGate>{(me) => <Dashboard me={me} />}</SessionGate>;
}

type Load = { status: "loading" } | { status: "ok"; value: unknown; refreshing: boolean; error: unknown } | { status: "error"; error: unknown };

/** Fetches whenever `key` changes, but keeps showing the previous result (marked busy) while the next one loads. */
function useDashboard(search: DashboardSearch, nonce: number): Load {
  const query = toDashboardQuery(search);
  const key = dashboardQueryString(query);
  const [state, setState] = useState<Load>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setState((prev) => (prev.status === "ok" ? { ...prev, refreshing: true, error: undefined } : { status: "loading" }));
    api.dashboard(query).then(
      (value: unknown) => live && setState({ status: "ok", value, refreshing: false, error: undefined }),
      (error: unknown) =>
        live && setState((prev) => (prev.status === "ok" ? { ...prev, refreshing: false, error } : { status: "error", error })),
    );
    return () => {
      live = false;
    };
    // `key` captures every field of `query`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  return state;
}

/** A dashboard the screen can lay out; anything else (an empty instance, an older server) gets the empty state. */
function isReady(v: unknown): v is DashboardViewModel {
  if (v === null || typeof v !== "object") return false;
  const d = v as Partial<DashboardViewModel>;
  return d.state === "ready" && Array.isArray(d.kpis) && d.header !== undefined && d.heatmap !== undefined;
}

/** How many connections an empty answer reports, for both the view model and the older `{connections}` shape. */
function connectionCount(v: unknown): number {
  if (v === null || typeof v !== "object") return 0;
  const o = v as { header?: { providers?: unknown }; connections?: unknown };
  if (Array.isArray(o.header?.providers)) return o.header.providers.length;
  if (Array.isArray(o.connections)) return o.connections.length;
  return 0;
}

/** setTimeout's largest delay; passed to usePolled to pause polling. */
const POLL_PAUSED_MS = 2_147_483_647;
const FIRST_SYNC_POLL_MS = 5_000;

/**
 * True when nothing has synced yet and every selected connection that has never finished a run has one in
 * progress (at least one). A never-synced selected connection that is idle keeps the "Not synced yet" state.
 */
function isFirstSync(value: unknown, list: readonly ConnectionView[]): boolean {
  if (!isReady(value) || value.header.lastSyncAt) return false;
  const selected = new Set(value.header.providers.filter((p) => p.selected).map((p) => p.connectionId as string));
  const never = list.filter((c) => selected.has(c.id) && c.lastRun === null);
  return never.length > 0 && never.every((c) => c.activeRun !== null && c.activeRun !== undefined);
}

function Dashboard({ me }: { me: Me }) {
  const [params, setParams] = useSearchParams();
  const currentYear = new Date().getFullYear();
  const search = parseDashboardSearch(params, currentYear);
  const [nonce, setNonce] = useState(0);
  const state = useDashboard(search, nonce);
  // Polled only while the first sync runs (see isFirstSync); the delay is read after every fetch.
  const firstSyncRef = useRef(false);
  const [connections, reloadConnections] = usePolled(
    () => api.connections().catch(() => ({ connections: [] as ConnectionView[] })),
    () => (firstSyncRef.current ? FIRST_SYNC_POLL_MS : POLL_PAUSED_MS),
    [],
  );
  const firstSync = isFirstSync(state.status === "ok" ? state.value : null, connections.status === "ok" ? connections.value.connections : []);
  const wasFirstSync = useRef(false);
  useEffect(() => {
    firstSyncRef.current = firstSync;
    if (firstSync) reloadConnections();
    // The run ended: load the numbers it produced.
    if (wasFirstSync.current && !firstSync) setNonce((n) => n + 1);
    wasFirstSync.current = firstSync;
  }, [firstSync, reloadConnections]);
  // "<Provider> · <name or login>", with the instance when one provider spans several (P8-A31).
  const names = useMemo(
    () => connectionLabels(connections.status === "ok" ? connections.value.connections : [], (id) => providerLabel(id)),
    [connections],
  );

  const update = (next: Partial<DashboardSearch>) => setParams(dashboardSearchParams({ ...search, ...next }, currentYear));

  if (state.status !== "loading" && isUnauthorized(state.error)) return <Navigate to="/login" replace />;

  return (
    <div className="stack">
      <AppHeader me={me} />
      <h1>Open Developer Wrapped</h1>
      {state.status === "loading" && <p role="status">Loading your dashboard...</p>}
      {state.status === "error" && (
        <div role="alert" className="stack">
          <p className="error">Could not load the dashboard. {errorMessage(state.error)}</p>
          <p><button type="button" className="btn secondary" onClick={() => setNonce((n) => n + 1)}>Try again</button></p>
        </div>
      )}
      {state.status === "ok" && state.error !== undefined && (
        <p role="alert" className="error">Could not update the dashboard. {errorMessage(state.error)} The numbers below are from before the change.</p>
      )}
      {state.status === "ok" &&
        (isReady(state.value) ? (
          <ReadyDashboard
            model={state.value}
            search={search}
            update={update}
            names={names}
            busy={state.refreshing}
            firstSync={firstSync}
          />
        ) : (
          <EmptyDashboard count={connectionCount(state.value)} year={search.year} />
        ))}
    </div>
  );
}

function EmptyDashboard({ count, year }: { count: number; year: number }) {
  return (
    <Card>
      {count === 0 ? (
        <>
          <h2>No connections yet</h2>
          <p className="muted">Connect a code host to start building your year in review. Access is read-only, and source code is never downloaded.</p>
          <p><Link to="/connections" className="btn">Connect a code host</Link></p>
        </>
      ) : (
        <>
          <h2>Nothing to show for {year} yet</h2>
          <p className="muted">
            {count === 1 ? "Your connection has" : `Your ${count} connections have`} not synced any activity for this period yet. Numbers appear here once a sync
            finishes.
          </p>
          <p className="row-start">
            <Link to="/sync" className="btn">Sync status</Link>
            <Link to="/connections" className="btn secondary">Manage connections</Link>
          </p>
        </>
      )}
    </Card>
  );
}

const SCOPE_OPTIONS: { value: DashboardScopeParam; label: string }[] = [
  { value: "default_branch", label: "Default branch only" },
  { value: "all_branches", label: "All branches" },
  { value: "per_repo", label: "Per repository settings" },
];

function ReadyDashboard({
  model,
  search,
  update,
  names,
  busy,
  firstSync,
}: {
  model: DashboardViewModel;
  search: DashboardSearch;
  update: (next: Partial<DashboardSearch>) => void;
  names: ReadonlyMap<string, string>;
  busy: boolean;
  firstSync: boolean;
}) {
  const yearId = useId();
  const scopeId = useId();
  const chipsId = useId();
  const kpiId = useId();
  const { header } = model;
  const years = [...new Set([...header.availableYears, search.year])].sort((a, b) => b - a);
  const scopeValue: DashboardScopeParam = search.scope ?? (header.scope === "mixed" ? "per_repo" : header.scope);
  const allIds = header.providers.map((p) => p.connectionId as string);
  const selectedIds = header.providers.filter((p) => p.selected).map((p) => p.connectionId as string);
  const sameProvider = (id: string) => header.providers.filter((p) => p.providerId === id).length > 1;
  const chipLabel = (connectionId: string, providerId: string) => {
    const known = names.get(connectionId);
    const name = providerLabel(providerId);
    return known ?? (sameProvider(providerId) ? `${name} (${allIds.indexOf(connectionId) + 1})` : name);
  };

  return (
    <FirstSyncContext.Provider value={firstSync}>
    <div className="dash" aria-busy={busy}>
      <div className="dash-header">
        <div className="stack">
          <p className="big-number">{header.period.label}</p>
          <p className="sync-meta">
            {header.lastSyncAt ? (
              <span>Last synced {relativeTime(header.lastSyncAt)} ({formatDateTime(header.lastSyncAt)})</span>
            ) : (
              <span>{firstSync ? "First sync in progress. Numbers appear when it finishes." : "Not synced yet"}</span>
            )}
            {header.stale && !firstSync && (
              <span className="stale-chip">
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
                  <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
                  <path d="M7 3.5V7l2.5 1.5" fill="none" stroke="currentColor" strokeWidth="2" />
                </svg>
                Stale: data may be out of date
              </span>
            )}
          </p>
        </div>
        <div className="controls">
          <div className="control">
            <label htmlFor={yearId}>Year</label>
            <select id={yearId} value={search.year} onChange={(e) => update({ year: Number(e.target.value) })}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
          <div className="control">
            <label htmlFor={scopeId}>Branches counted</label>
            <select id={scopeId} value={scopeValue} onChange={(e) => update({ scope: e.target.value as DashboardScopeParam })}>
              {SCOPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          {header.providers.length > 0 && (
            <div className="control" role="group" aria-labelledby={chipsId}>
              <span className="control-label" id={chipsId}>Connections</span>
              <ul className="chips">
                {header.providers.map((p) => (
                  <li key={p.connectionId}>
                    <button
                      type="button"
                      className="chip"
                      aria-pressed={p.selected}
                      onClick={() => update({ connections: toggleConnection(allIds, selectedIds, p.connectionId) })}
                    >
                      <span className="chip-mark" aria-hidden="true">{p.selected ? "✓" : "+"}</span>
                      {chipLabel(p.connectionId, p.providerId)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <CoverageBanner coverage={model.coverage} />
      <DateKindNotice caveat={model.dateKindCaveat} />

      <section aria-labelledby={kpiId} className="stack">
        <h2 id={kpiId}>Highlights</h2>
        <div className="tiles">
          {model.kpis.map((t) => <Tile key={t.id} tile={t} />)}
        </div>
        <CoAuthoredAside model={model} />
      </section>

      <HeatmapPanel activity={model.heatmap.activity} contributions={model.heatmap.contributions} />

      <div className="panels">
        <Panel title="Commits by month">
          <SectionView section={model.monthly}>{(points) => <BarChart title="Commits by month" points={points} valueLabel="Commits" />}</SectionView>
        </Panel>
        <Panel title="Top repositories">
          <SectionView section={model.topRepos}>
            {(repos) =>
              repos.length === 0 ? (
                <p className="muted empty-section">No repository activity in this period.</p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead><tr><th scope="col">Repository</th><th scope="col">Commits</th><th scope="col">Pull requests</th></tr></thead>
                    <tbody>
                      {repos.map((r) => (
                        <tr key={r.label}>
                          <th scope="row">
                            {r.label}
                            {r.fullNames.length > 1 && <div className="muted">Includes {r.fullNames.join(", ")}</div>}
                          </th>
                          <td>{formatCount(r.commits)}</td>
                          <td>{formatCount(r.prs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            }
          </SectionView>
        </Panel>
        <Panel title="When you work" wide>
          <SectionView section={model.punchCard}>
            {(p) => (
              <>
                <PunchCard title="Activity by weekday and hour" weekdays={p.weekdays} cells={p.cells} max={p.max} />
                {model.dateKindCaveat?.text && <p className="muted section-caption">{model.dateKindCaveat.text}</p>}
              </>
            )}
          </SectionView>
        </Panel>
        <Panel title="Languages">
          <SectionView section={model.languages} emptyText="No languages detected">
            {(l) => <Languages shares={l.shares} caption={l.caption} approximate={l.approximate} />}
          </SectionView>
        </Panel>
        <Panel title="Pull requests">
          <SectionView section={model.prFunnel}>
            {(f) => (
              <>
                <Funnel
                  title="Pull request outcomes"
                  steps={[
                    { key: "opened", label: "Opened", value: f.opened },
                    { key: "merged", label: "Merged", value: f.merged },
                    { key: "closed", label: "Closed unmerged", value: f.closed },
                    { key: "open", label: "Still open", value: f.open },
                    { key: "draft", label: "Drafts", value: f.draft },
                  ]}
                />
                {f.mergedDateUnknown > 0 && (
                  <p className="muted section-caption">
                    {formatCount(f.mergedDateUnknown)} merged {f.mergedDateUnknown === 1 ? "pull request has" : "pull requests have"} no known merge date and
                    {f.mergedDateUnknown === 1 ? " is" : " are"} counted as merged without a date.
                  </p>
                )}
              </>
            )}
          </SectionView>
        </Panel>
        <Panel title="Pull request lifetime">
          <SectionView section={model.prLifetime}>
            {(l) => (
              <dl className="facts">
                <dt>Median, open to close</dt><dd className="big-number">{formatHours(l.medianHours)}</dd>
                <dt>Slowest tenth take longer than</dt><dd className="big-number">{formatHours(l.p90Hours)}</dd>
              </dl>
            )}
          </SectionView>
        </Panel>
        <Panel title="Reviews you gave">
          <SectionView section={model.reviewDonut}>
            {(rows) =>
              rows.every((r) => r.count <= 0) ? (
                <p className="muted empty-section">No reviews in this period.</p>
              ) : (
                <Donut title="Reviews by outcome" data={rows.map((r) => ({ key: r.state, label: reviewStateLabel(r.state), value: r.count }))} />
              )
            }
          </SectionView>
        </Panel>
      </div>

      <ProviderSplit rows={model.providerSplit} chipLabel={chipLabel} />

      {model.syncIssues.length > 0 && (
        <details className="issues">
          <summary>Sync issues ({formatCount(model.syncIssues.length)})</summary>
          <ul className="notes">
            {model.syncIssues.map((i) => (
              <li key={`${i.code}-${i.fullName ?? ""}`}>
                {issueLabel(i.code)}
                {i.fullName && <> in <code>{i.fullName}</code></>}
                {i.count > 1 && <> ({formatCount(i.count)} times)</>}
              </li>
            ))}
          </ul>
          <p><Link className="tap" to="/sync">Open sync status</Link></p>
        </details>
      )}
    </div>
    </FirstSyncContext.Provider>
  );
}

function Panel({ title, wide = false, children }: { title: string; wide?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <section className={`card stack panel${wide ? " panel-wide" : ""}`} aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  );
}

/** Renders a section's data, or says in words why there is none (empty, unavailable, or not collected yet). */
function SectionView<T>({ section, children, emptyText }: { section: Section<T>; children: (data: T) => ReactNode; emptyText?: string }) {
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
          <div className="stack">
            <p className="tile-note-strong">Not collected</p>
            <p className="muted">Sync in progress.</p>
          </div>
        );
      }
      return (
        <div className="stack">
          <p className="tile-note-strong">Not collected</p>
          {href ? <p><Link className="btn small secondary" to={href}>{section.cta.label || "Collect this data"}</Link></p> : section.cta.label && <p className="muted">{section.cta.label}</p>}
        </div>
      );
    }
  }
}

function HeatmapPanel({ activity, contributions }: { activity: HeatmapModel; contributions: HeatmapModel | null }) {
  const id = useId();
  const [source, setSource] = useState<"activity" | "contributions">("activity");
  const model = source === "contributions" && contributions ? contributions : activity;
  return (
    <section className="card stack" aria-labelledby={id}>
      <div className="row">
        <h2 id={id}>{model.calendarLabel}</h2>
        {contributions && (
          <div className="toggle" role="group" aria-label="Calendar source">
            <button type="button" aria-pressed={source === "activity"} onClick={() => setSource("activity")}>{activity.calendarLabel}</button>
            <button type="button" aria-pressed={source === "contributions"} onClick={() => setSource("contributions")}>{contributions.calendarLabel}</button>
          </div>
        )}
      </div>
      <div className="heatmap-container">
        <Heatmap model={model} />
      </div>
      <div className="row">
        <HeatLegend />
        {model.caveat && <p className="muted section-caption">{model.caveat}</p>}
      </div>
      {contributions && (
        <p className="muted section-caption">
          <Link className="tap" to="/about-data#contributions">Why the two calendars differ</Link>
        </p>
      )}
    </section>
  );
}

function Languages({ shares, caption, approximate }: { shares: ReadonlyArray<{ language: string; share: number }>; caption: string; approximate: boolean }) {
  if (shares.length === 0) return <p className="muted empty-section">No languages detected</p>;
  const fractions = shareFractions(shares.map((s) => s.share));
  return (
    <div className="stack">
      <div className="stack-bar" aria-hidden="true">
        {shares.map((s, i) => (
          <LanguageSegment key={s.language} fraction={fractions[i] ?? 0} index={i} />
        ))}
      </div>
      <ul className="share-list">
        {shares.map((s, i) => (
          <li key={s.language}>
            <span>
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect className={`swatch cat-${(i % 4) + 1}`} width="12" height="12" rx="2" /></svg>{" "}
              {s.language}
            </span>
            <span>{approximate ? "about " : ""}{formatPercent(fractions[i] ?? 0)}</span>
          </li>
        ))}
      </ul>
      {caption && <p className="muted section-caption">{caption}</p>}
    </div>
  );
}

/** One slice of the language bar; its width is set through the CSSOM, which the style-src 'self' policy allows. */
function LanguageSegment({ fraction, index }: { fraction: number; index: number }) {
  return <span className={`bg-cat-${(index % 4) + 1}`} style={{ width: `${(fraction * 100).toFixed(2)}%` }} />;
}

/**
 * Derived from the model on every render (not pushed through useNotices, which would repeat it on each refetch); the
 * link stays in the app. An older server without the field renders nothing.
 */
function DateKindNotice({ caveat }: { caveat: DashboardViewModel["dateKindCaveat"] | undefined }) {
  const text = dateKindNoticeText(caveat);
  if (text === null) return null;
  return (
    <div className="notices">
      <div className="notice info" role="note">
        <p>
          {text} <Link to="/about-data#date-kind">Which dates are used</Link>
        </p>
      </div>
    </div>
  );
}

/**
 * The co-authored commits tile (P8), beside the KPIs and never one of them: its own row under the eight tiles, with
 * the server's note ("not included in totals"). An older server sends no tile and nothing is shown.
 */
function CoAuthoredAside({ model }: { model: DashboardViewModel }) {
  const tile = coAuthoredTileView(model);
  if (tile === null) return null;
  return (
    <div className="tiles-aside" data-aside="co_authored">
      <Tile tile={tile} />
    </div>
  );
}

/** Repositories that were read, but only in part (filtered mode); listed so the reduced coverage is never hidden. */
function CoverageCaveats({ coverage }: { coverage: DashboardViewModel["coverage"] }) {
  const repos = coverageCaveatRepos(coverage);
  if (repos.length === 0) return null;
  return (
    <div className="notices">
      <div className="notice info stack" role="note" data-coverage-caveats="">
        <p>
          {repos.length === 1 ? "1 repository is" : `${formatCount(repos.length)} repositories are`} read with a caveat.{" "}
          <Link to="/about-data#coverage">How coverage is measured</Link>
        </p>
        <ul className="notes">
          {repos.map((r) => (
            <li key={`${r.fullName}:${r.caveat}`}><code>{r.fullName}</code>: {coverageCaveatLabel(r.caveat)}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function CoverageBanner({ coverage }: { coverage: DashboardViewModel["coverage"] }) {
  return (
    <>
      <CoverageProblems coverage={coverage} />
      <CoverageCaveats coverage={coverage} />
    </>
  );
}

function CoverageProblems({ coverage }: { coverage: DashboardViewModel["coverage"] }) {
  const id = useId();
  const ratio = ratioFraction(coverage.ratio);
  if (coverage.failingRepos.length === 0 && !coverage.blocking) {
    return ratio === null ? null : <p className="muted">Coverage: {formatPercent(ratio)} of known repositories were read.</p>;
  }
  return (
    <section className="banner warning stack" aria-labelledby={id}>
      <h2 id={id}>{coverage.blocking ? "Coverage is too low to trust these numbers" : "Some repositories could not be read"}</h2>
      {ratio !== null && <p>Coverage: {formatPercent(ratio)} of known repositories were read. Numbers that depend on the missing ones are marked partial.</p>}
      {coverage.failingRepos.length > 0 && (
        <ul className="notes">
          {coverage.failingRepos.map((r) => (
            <li key={r.fullName}><code>{r.fullName}</code>: {coverageReasonLabel(r.reason)}</li>
          ))}
        </ul>
      )}
      <p>
        <Link className="tap" to="/connections">Review connections and coverage</Link>{" "}
        <Link className="tap" to="/about-data#coverage">How coverage is measured</Link>
      </p>
    </section>
  );
}

function ProviderSplit({ rows, chipLabel }: { rows: DashboardViewModel["providerSplit"]; chipLabel: (connectionId: string, providerId: string) => string }) {
  const id = useId();
  if (rows.length === 0) return null;
  const value = (n: number | null) => (n === null ? <span className="muted">Not available</span> : formatCount(n));
  return (
    <section className="stack" aria-labelledby={id}>
      <h2 id={id}>By connection</h2>
      {rows.length > 1 && (
        <p className="muted">
          Each connection shows what it sees. A commit, pull request or review reached through two connections (two accounts
          or two instances with the same repository) appears under both but counts once in the totals above.
        </p>
      )}
      <ul className="split-cards">
        {rows.map((r) => (
          <li key={r.connectionId} className="card stack">
            <h3>{chipLabel(r.connectionId, r.providerId)}</h3>
            <dl className="facts">
              <dt>Commits</dt><dd>{value(r.commits)}</dd>
              <dt>Pull requests merged</dt><dd>{value(r.prsMerged)}</dd>
              <dt>Reviews given</dt><dd>{value(r.reviewsGiven)}</dd>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}
