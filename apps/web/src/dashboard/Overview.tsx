import type { DashboardViewModel } from "@odw/reports";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { api, dashboardQueryString, errorMessage, type ConnectionView, type Me } from "../api-client";
import { providerLabel } from "../capability-presentation";
import { isUnauthorized, SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { FirstSyncContext } from "../components/Tile";
import { usePolled } from "../components/usePolled";
import { connectionLabels } from "../connections/connection-labels";
import { Banner, ErrorState, LoadingState, Skeleton } from "../ui/primitives";
import { BelowFold, SyncIssues } from "./BelowFold";
import { LanguagesPanel, ProviderPanel, TopReposPanel } from "./Bands";
import { CoverageBanner, coverageMeta, DateKindNotice } from "./Coverage";
import { OverviewActions, OverviewControls, OverviewTitle, SyncMeta, useChipLabel } from "./OverviewHeader";
import { isLowerBoundDetail } from "./format";
import { DailyObservations, MonthlyPanel, RecordsPanel } from "./Panels";
import { hasCoverageGap } from "./records";
import { dashboardSearchParams, parseDashboardSearch, toDashboardQuery, type DashboardSearch } from "./query";
import { HeadlineReadings, SecondaryReadings, splitReadings } from "./Readings";

export function Overview() {
  return <SessionGate>{(me) => <OverviewLoader me={me} />}</SessionGate>;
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
export function isReady(v: unknown): v is DashboardViewModel {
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

/** The newest Wrapped snapshot of `year`, for the Play and Share actions; null when there is none (or the list fails). */
function useLatestSnapshot(year: number): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.listWrapped().then(
      (list) => {
        if (!live) return;
        const mine = list.reports.filter((r) => r.periodStart.startsWith(`${year}-`)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        setId(mine[0]?.id ?? null);
      },
      () => live && setId(null),
    );
    return () => {
      live = false;
    };
  }, [year]);
  return id;
}

function OverviewLoader({ me: _me }: { me: Me }) {
  const [params, setParams] = useSearchParams();
  const currentYear = new Date().getFullYear();
  const search = parseDashboardSearch(params, currentYear);
  const [nonce, setNonce] = useState(0);
  const state = useDashboard(search, nonce);
  const snapshot = useLatestSnapshot(search.year);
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

  const ready = state.status === "ok" && isReady(state.value) ? state.value : null;
  const label = ready?.header.period.label ?? String(search.year);

  return (
    <FirstSyncContext.Provider value={firstSync}>
      <div className="overview" aria-busy={state.status === "ok" && state.refreshing}>
        <PageHeader
          title={<OverviewTitle label={label} />}
          meta={ready ? <SyncMeta header={ready.header} firstSync={firstSync} /> : null}
          controls={ready ? <OverviewControls model={ready} search={search} update={update} names={names} /> : null}
          actions={<OverviewActions snapshotId={snapshot} />}
        />
        {state.status === "loading" && (
          <div className="overview-loading">
            <LoadingState label="Loading your overview..." />
            <Skeleton lines={4} />
          </div>
        )}
        {state.status === "error" && (
          <ErrorState title="Could not load the overview." retry={() => setNonce((n) => n + 1)}>
            <p>{errorMessage(state.error)}</p>
          </ErrorState>
        )}
        {state.status === "ok" && state.error !== undefined && (
          <Banner tone="error" title="Could not update the overview.">
            <p>{errorMessage(state.error)} The numbers below are from before the change.</p>
          </Banner>
        )}
        {state.status === "ok" &&
          (ready ? (
            <ReadyOverview model={ready} names={names} stale={ready.header.stale && !firstSync} />
          ) : (
            <EmptyOverview count={connectionCount(state.value)} year={search.year} />
          ))}
      </div>
    </FirstSyncContext.Provider>
  );
}

/** Same frame as the EmptyState primitive, with a real heading so the page keeps an outline. */
function EmptyOverview({ count, year }: { count: number; year: number }) {
  return (
    <section className="empty-state overview-empty" aria-labelledby="overview-empty-title">
      {count === 0 ? (
        <>
          <h2 className="empty-title" id="overview-empty-title">No connections yet</h2>
          <p className="empty-body">Connect a code host to start building your year in review. Access is read-only, and source code is never downloaded.</p>
          <p className="empty-action"><Link to="/connections" className="btn">Connect a code host</Link></p>
        </>
      ) : (
        <>
          <h2 className="empty-title" id="overview-empty-title">Nothing to show for {year} yet</h2>
          <p className="empty-body">
            {count === 1 ? "Your connection has" : `Your ${count} connections have`} not synced any activity for this period yet. Numbers appear here once a sync
            finishes.
          </p>
          <p className="empty-action row-start">
            <Link to="/sync" className="btn">Sync status</Link>
            <Link to="/connections" className="btn secondary">Manage connections</Link>
          </p>
        </>
      )}
    </section>
  );
}

function ReadyOverview({ model, names, stale }: { model: DashboardViewModel; names: ReadonlyMap<string, string>; stale: boolean }) {
  const { headline, secondary } = splitReadings(model);
  const chipLabel = useChipLabel(model, names);
  return (
    <div className="overview-body">
      <CoverageBanner coverage={model.coverage} stale={stale} />
      <DateKindNotice caveat={model.dateKindCaveat} />
      <HeadlineReadings tiles={headline} meta={coverageMeta(model.coverage)} />
      <DailyObservations model={model} />
      <div className="overview-split">
        <MonthlyPanel section={model.monthly} records={model.records} />
        <RecordsPanel
          section={model.records}
          partial={hasCoverageGap(model.coverage)}
          streakMayBeLonger={model.kpis.some((k) => k.id === "longest_streak" && isLowerBoundDetail(k))}
        />
      </div>
      <LanguagesPanel section={model.languages} />
      <ProviderPanel model={model} chipLabel={chipLabel} />
      <TopReposPanel section={model.topRepos} />
      <BelowFold model={model} />
      <SecondaryReadings tiles={secondary} model={model} />
      <SyncIssues issues={model.syncIssues} />
    </div>
  );
}
