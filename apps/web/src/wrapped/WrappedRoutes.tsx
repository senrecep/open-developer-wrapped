import { useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { track } from "../analytics";
import { api, ApiError, errorMessage, type MonthlyReportResponse, type WrappedListResponse, type WrappedReportResponse } from "../api-client";
import { isUnauthorized } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { useAsync } from "../components/useAsync";
import { ErrorText } from "../ui";
import { PlayIcon, PlusIcon, ShareIcon } from "../ui/icons";
import { Banner, Button, EmptyState, ErrorState, LoadingState, RuledTable, Select, type RuledColumn } from "../ui/primitives";
import { compareYearMonth, createWrappedRequest, deleteWrappedNotice, currentYearMonth, formatYearMonth, parseYearMonth, shiftMonth, yearMonthLabel } from "./model";
import { Player } from "./Player";
import "./wrapped.css";

const STALE_TEXT: Record<string, string> = {
  data_changed: "Your data has changed since this Wrapped was made.",
  schema_changed: "This Wrapped was made by an older version of the app.",
};

function dateText(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(t);
}

// ---------------------------------------------------------------------------------------------------------------
// /wrapped (Operate shell): the create form and the stored snapshots
// ---------------------------------------------------------------------------------------------------------------

/** "" keeps the stored branch settings: the request then carries no scope at all. */
const SCOPE_OPTIONS = [
  { value: "", label: "Your branch settings" },
  { value: "all_branches", label: "All branches" },
  { value: "default_branch", label: "Default branch only" },
] as const;

type SnapshotRow = { period: ReactNode; created: string; status: string; actions: ReactNode };

export function WrappedListScreen() {
  const navigate = useNavigate();
  const [reload, setReload] = useState(0);
  const state = useAsync(() => api.listWrapped(), [reload]);
  const [year, setYear] = useState<number | null>(null);
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);

  const list: WrappedListResponse | null = state.status === "ok" ? state.value : null;
  useEffect(() => {
    if (!list || year !== null) return;
    setYear(list.defaultYear ?? list.availableYears[0] ?? null);
  }, [list, year]);

  if (unauthorized || (state.status === "error" && isUnauthorized(state.error))) return <Navigate to="/login" replace />;

  async function create() {
    if (year === null) return;
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.createWrapped(createWrappedRequest(year, scope));
      navigate(`/wrapped/${encodeURIComponent(id)}`);
    } catch (e) {
      if (isUnauthorized(e)) setUnauthorized(true);
      else setError(errorMessage(e));
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setError(null);
    setNotice(null);
    try {
      const res = await api.deleteWrapped(id);
      setNotice(deleteWrappedNotice(res));
      setReload((n) => n + 1);
    } catch (e) {
      if (isUnauthorized(e)) setUnauthorized(true);
      else setError(errorMessage(e));
    }
  }

  const lastMonth = shiftMonth(currentYearMonth(), -1);
  const columns: RuledColumn<SnapshotRow>[] = [
    { key: "period", header: "Period" },
    { key: "created", header: "Created" },
    { key: "status", header: "Status" },
    { key: "actions", header: "Actions", align: "right" },
  ];
  const rows: SnapshotRow[] = (list?.reports ?? []).map((r) => {
    const href = `/wrapped/${encodeURIComponent(r.id)}`;
    return {
      period: (
        <span className="wr-period-cell">
          <Link className="wr-link" to={href}>{r.periodLabel}</Link>
        </span>
      ),
      created: dateText(r.createdAt),
      status: "Saved",
      actions: (
        <span className="wr-row-actions">
          <Link className="btn quiet" to={href} aria-label={`Play Wrapped ${r.periodLabel}`}>
            <PlayIcon size={18} />
            <span>Play</span>
          </Link>
          <Link className="btn quiet" to={`${href}/share`} aria-label={`Share Wrapped ${r.periodLabel}`}>
            <ShareIcon size={18} />
            <span>Share</span>
          </Link>
          <Button variant="danger" onClick={() => void remove(r.id)} aria-label={`Delete Wrapped ${r.periodLabel}`}>
            Delete
          </Button>
        </span>
      ),
    };
  });

  return (
    <div className="wr-list-page" data-wrapped-list="">
      <PageHeader title="Wrapped" meta={<p>A year of your activity as a short story, made from the data synced into this app.</p>} />
      {state.status === "loading" && <LoadingState />}
      {state.status === "error" && <ErrorState title="Could not load your Wrapped" retry={() => setReload((n) => n + 1)}>{errorMessage(state.error)}</ErrorState>}
      {list && (
        <>
          <section className="wr-create" aria-labelledby="wr-create-title">
            <h2 id="wr-create-title" className="wr-section-title">Create</h2>
            {list.availableYears.length === 0 ? (
              <EmptyState title="No synced activity yet" action={<Link className="btn" to="/connections">Connect a provider</Link>}>
                <p>Connect a provider and run a sync first.</p>
              </EmptyState>
            ) : (
              <div className="wr-create-form">
                <Select
                  label="Year"
                  value={year === null ? "" : String(year)}
                  onChange={(v) => setYear(Number(v))}
                  options={list.availableYears.map((y) => ({ value: String(y), label: String(y) }))}
                />
                <Select label="Scope" value={scope} onChange={setScope} options={SCOPE_OPTIONS} />
                <Button icon={<PlusIcon size={18} />} loading={busy} disabled={year === null} onClick={() => void create()}>
                  Create Wrapped
                </Button>
              </div>
            )}
            <ErrorText message={error} />
          </section>
          <section className="wr-saved" aria-labelledby="wr-saved-title">
            <h2 id="wr-saved-title" className="wr-section-title">Saved</h2>
            {notice !== null && <Banner role="status">{notice}</Banner>}
            {rows.length === 0 ? (
              <p className="wr-fig-detail">No Wrapped saved yet.</p>
            ) : (
              <RuledTable caption="Saved Wrapped snapshots" columns={columns} rows={rows} rowKey={(_, i) => list.reports[i]?.id ?? i} rowAttrs={(_, i) => ({ "data-report-id": list.reports[i]?.id })} />
            )}
          </section>
        </>
      )}
      <p className="wr-monthly-link">
        <Link className="wr-link" to={`/reports/monthly/${formatYearMonth(lastMonth)}`}>Monthly report for {yearMonthLabel(lastMonth)}</Link>
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// /wrapped/:reportId (Stage shell): one stored snapshot in the player, with the stale banner
// ---------------------------------------------------------------------------------------------------------------

// Keyed by the route parameter so moving to another snapshot starts from a clean state (no frame of the previous
// snapshot under the new URL, and the player starts again at screen 1).
export function WrappedReportScreen() {
  const { reportId = "" } = useParams();
  return <WrappedReport key={reportId} reportId={reportId} />;
}

function WrappedReport({ reportId }: { reportId: string }) {
  const navigate = useNavigate();
  const state = useAsync<WrappedReportResponse>(() => api.getWrapped(reportId), [reportId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One report_view per opened report (the component is keyed by its id); nothing is sent unless analytics is on.
  const loaded = state.status === "ok";
  useEffect(() => {
    if (loaded) track("report_view");
  }, [loaded]);

  if (state.status === "error" && isUnauthorized(state.error)) return <Navigate to="/login" replace />;

  async function refresh(config: WrappedReportResponse["meta"]["config"]) {
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.createWrapped(config);
      setBusy(false);
      navigate(`/wrapped/${encodeURIComponent(id)}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  if (state.status === "loading") return <LoadingState />;
  if (state.status === "error") {
    const missing = state.error instanceof ApiError && state.error.status === 404;
    return (
      <StageProblem title={missing ? "Wrapped not found" : "Could not load this Wrapped"} text={missing ? "It may have been deleted." : errorMessage(state.error)} />
    );
  }
  return (
    <div className="wr-stage-page">
      {state.value.stale.stale && (
        <div className="wr-stale">
          <Banner
            data-stale-banner=""
            tone="warning"
            role="status"
            title={STALE_TEXT[state.value.stale.reason ?? ""] ?? "This Wrapped may be out of date."}
            action={
              <Button variant="secondary" loading={busy} onClick={() => void refresh(state.value.meta.config)}>
                Create a fresh one
              </Button>
            }
          />
        </div>
      )}
      <ErrorText message={error} />
      <Player view={state.value.view} exitTo="/wrapped" exitLabel="Back to Wrapped" shareTo={`/wrapped/${encodeURIComponent(reportId)}/share`} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// /reports/monthly/:yyyy-mm (Stage shell): the live monthly report in the same player, with month links
// ---------------------------------------------------------------------------------------------------------------

// Keyed by the month for the same reason as the snapshot page: a new month never shows the previous one's numbers.
export function MonthlyReportScreen() {
  const raw = useParams()["yyyyMm"];
  return <MonthlyReport key={raw ?? ""} raw={raw} />;
}

function MonthlyReport({ raw }: { raw: string | undefined }) {
  const ym = parseYearMonth(raw);
  const state = useAsync<MonthlyReportResponse | null>(() => (ym ? api.getMonthly(formatYearMonth(ym)) : Promise.resolve(null)), [raw]);

  if (state.status === "error" && isUnauthorized(state.error)) return <Navigate to="/login" replace />;

  const now = currentYearMonth();
  const prev = ym ? shiftMonth(ym, -1) : null;
  const next = ym ? shiftMonth(ym, 1) : null;
  const nav = ym && prev && next && (
    <nav className="wr-month-nav" aria-label="Months">
      <Link className="wr-link wr-month-link" to={`/reports/monthly/${formatYearMonth(prev)}`}>Previous: {yearMonthLabel(prev)}</Link>
      {compareYearMonth(next, now) <= 0 && <Link className="wr-link wr-month-link" to={`/reports/monthly/${formatYearMonth(next)}`}>Next: {yearMonthLabel(next)}</Link>}
    </nav>
  );

  let body;
  if (!ym || (state.status === "ok" && state.value === null)) {
    body = <StageProblem title="Month not understood" text="Monthly reports use a year and month such as 2026-03." />;
  } else if (state.status === "loading") {
    body = <LoadingState />;
  } else if (state.status === "error") {
    const future = state.error instanceof ApiError && state.error.code === "future_period";
    body = future ? (
      <StageProblem title="That month has not happened yet" text={`${yearMonthLabel(ym)} is still ahead.`} />
    ) : (
      <StageProblem title="Could not load this month" text={errorMessage(state.error)} />
    );
  } else if (state.value) {
    body = <Player view={state.value.view} exitTo="/wrapped" exitLabel="Back to Wrapped" />;
  }

  return (
    <div className="wr-stage-page">
      {nav}
      {body}
    </div>
  );
}

/** A problem page in the story world: one sheet with the heading, the reason and the way back. */
function StageProblem({ title, text }: { title: string; text: string }) {
  return (
    <section className="wr-sheet wr-problem" aria-labelledby="wr-problem-title">
      <h1 id="wr-problem-title" className="wr-title">{title}</h1>
      <p>{text}</p>
      <p><Link className="wr-link" to="/wrapped">Back to Wrapped</Link></p>
    </section>
  );
}
