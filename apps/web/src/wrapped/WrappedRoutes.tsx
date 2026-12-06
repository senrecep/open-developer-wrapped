import { useEffect, useId, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { api, ApiError, errorMessage, type Me, type MonthlyReportResponse, type WrappedListResponse, type WrappedReportResponse } from "../api-client";
import { AppHeader, isUnauthorized, SessionGate } from "../components/AppShell";
import { useAsync } from "../components/useAsync";
import { ErrorText } from "../ui";
import { compareYearMonth, currentYearMonth, formatYearMonth, parseYearMonth, shiftMonth, yearMonthLabel } from "./model";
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
// /wrapped: stored snapshots, year picker and Create
// ---------------------------------------------------------------------------------------------------------------

export function WrappedListScreen() {
  return <SessionGate>{(me) => <WrappedList me={me} />}</SessionGate>;
}

function WrappedList({ me }: { me: Me }) {
  const navigate = useNavigate();
  const yearId = useId();
  const [reload, setReload] = useState(0);
  const state = useAsync(() => api.listWrapped(), [reload]);
  const [year, setYear] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      const { id } = await api.createWrapped({ year });
      navigate(`/wrapped/${encodeURIComponent(id)}`);
    } catch (e) {
      if (isUnauthorized(e)) setUnauthorized(true);
      else setError(errorMessage(e));
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setError(null);
    try {
      await api.deleteWrapped(id);
      setReload((n) => n + 1);
    } catch (e) {
      if (isUnauthorized(e)) setUnauthorized(true);
      else setError(errorMessage(e));
    }
  }

  const month = formatYearMonth(shiftMonth(currentYearMonth(), -1));
  return (
    <>
      <AppHeader me={me} />
      <section className="card stack" aria-labelledby="wr-list-title" data-wrapped-list="">
        <h1 id="wr-list-title">Wrapped</h1>
        <p className="muted">A year of your activity as a short story, made from the data synced into this app.</p>
        {state.status === "loading" && <p role="status">Loading...</p>}
        {state.status === "error" && <ErrorText message={errorMessage(state.error)} />}
        {list && (
          <>
            {list.availableYears.length === 0 ? (
              <p>No synced activity yet. <Link to="/connections">Connect a provider</Link> and run a sync first.</p>
            ) : (
              <div className="row-start">
                <div className="field">
                  <label htmlFor={yearId}>Year</label>
                  <select id={yearId} value={year ?? ""} onChange={(e) => setYear(Number(e.target.value))}>
                    {list.availableYears.map((y) => <option key={y} value={y}>{y}</option>)}
                  </select>
                </div>
                <button type="button" className="btn" disabled={busy || year === null} onClick={() => void create()}>
                  {busy ? "Creating..." : "Create Wrapped"}
                </button>
              </div>
            )}
            <ErrorText message={error} />
            <h2>Saved</h2>
            {list.reports.length === 0 ? (
              <p className="muted">No Wrapped saved yet.</p>
            ) : (
              <ul className="wr-list">
                {list.reports.map((r) => (
                  <li key={r.id} className="wr-list-item" data-report-id={r.id}>
                    <div>
                      <Link className="tap" to={`/wrapped/${encodeURIComponent(r.id)}`}>{r.periodLabel}</Link>
                      <p className="muted">Made {dateText(r.createdAt)}</p>
                    </div>
                    <div className="row-start">
                      <Link className="btn small secondary tap" to={`/wrapped/${encodeURIComponent(r.id)}/share`} aria-label={`Share Wrapped ${r.periodLabel}`}>
                        Share
                      </Link>
                      <button type="button" className="btn small danger" onClick={() => void remove(r.id)} aria-label={`Delete Wrapped ${r.periodLabel}`}>
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <p><Link className="tap" to={`/reports/monthly/${month}`}>Monthly report for {yearMonthLabel(shiftMonth(currentYearMonth(), -1))}</Link></p>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// /wrapped/:reportId: one stored snapshot in the player, with the stale banner
// ---------------------------------------------------------------------------------------------------------------

// Keyed by the route parameter so moving to another snapshot starts from a clean state (no frame of the previous
// snapshot under the new URL, and the player starts again at screen 1).
export function WrappedReportScreen() {
  const { reportId = "" } = useParams();
  return <SessionGate>{(me) => <WrappedReport key={reportId} me={me} reportId={reportId} />}</SessionGate>;
}

function WrappedReport({ me, reportId }: { me: Me; reportId: string }) {
  const navigate = useNavigate();
  const state = useAsync<WrappedReportResponse>(() => api.getWrapped(reportId), [reportId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <>
      <AppHeader me={me} />
      {state.status === "loading" && <p role="status">Loading...</p>}
      {state.status === "error" && (
        <section className="card stack" aria-labelledby="wr-err-title">
          <h1 id="wr-err-title">{state.error instanceof ApiError && state.error.status === 404 ? "Wrapped not found" : "Could not load this Wrapped"}</h1>
          <p>{state.error instanceof ApiError && state.error.status === 404 ? "It may have been deleted." : errorMessage(state.error)}</p>
          <p><Link className="tap" to="/wrapped">Back to Wrapped</Link></p>
        </section>
      )}
      {state.status === "ok" && (
        <div className="stack">
          {state.value.stale.stale && (
            <div className="banner warning row" role="status" data-stale-banner="">
              <span>{STALE_TEXT[state.value.stale.reason ?? ""] ?? "This Wrapped may be out of date."}</span>
              <button type="button" className="btn small secondary" disabled={busy} onClick={() => void refresh(state.value.meta.config)}>
                {busy ? "Creating..." : "Create a fresh one"}
              </button>
            </div>
          )}
          <ErrorText message={error} />
          <Player view={state.value.view} exitTo="/wrapped" exitLabel="Back to Wrapped" shareTo={`/wrapped/${encodeURIComponent(reportId)}/share`} />
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// /reports/monthly/:yyyy-mm: the live monthly report in the same player, with previous and next month links
// ---------------------------------------------------------------------------------------------------------------

// Keyed by the month for the same reason as the snapshot page: a new month never shows the previous one's numbers.
export function MonthlyReportScreen() {
  const raw = useParams()["yyyyMm"];
  return <SessionGate>{(me) => <MonthlyReport key={raw ?? ""} me={me} raw={raw} />}</SessionGate>;
}

function MonthlyReport({ me, raw }: { me: Me; raw: string | undefined }) {
  const ym = parseYearMonth(raw);
  const state = useAsync<MonthlyReportResponse | null>(() => (ym ? api.getMonthly(formatYearMonth(ym)) : Promise.resolve(null)), [raw]);

  if (state.status === "error" && isUnauthorized(state.error)) return <Navigate to="/login" replace />;

  const now = currentYearMonth();
  const prev = ym ? shiftMonth(ym, -1) : null;
  const next = ym ? shiftMonth(ym, 1) : null;
  const nav = ym && prev && next && (
    <nav className="wr-month-nav" aria-label="Months">
      <Link className="tap" to={`/reports/monthly/${formatYearMonth(prev)}`}>Previous: {yearMonthLabel(prev)}</Link>
      {compareYearMonth(next, now) <= 0 && <Link className="tap" to={`/reports/monthly/${formatYearMonth(next)}`}>Next: {yearMonthLabel(next)}</Link>}
    </nav>
  );

  let body;
  if (!ym || (state.status === "ok" && state.value === null)) {
    body = <MonthlyProblem title="Month not understood" text="Monthly reports use a year and month such as 2026-03." />;
  } else if (state.status === "loading") {
    body = <p role="status">Loading...</p>;
  } else if (state.status === "error") {
    const future = state.error instanceof ApiError && state.error.code === "future_period";
    body = future ? (
      <MonthlyProblem title="That month has not happened yet" text={`${yearMonthLabel(ym)} is still ahead.`} />
    ) : (
      <MonthlyProblem title="Could not load this month" text={errorMessage(state.error)} />
    );
  } else if (state.value) {
    body = <Player view={state.value.view} exitTo="/wrapped" exitLabel="Back to Wrapped" />;
  }

  return (
    <>
      <AppHeader me={me} />
      <div className="stack">
        {nav}
        {body}
      </div>
    </>
  );
}

function MonthlyProblem({ title, text }: { title: string; text: string }) {
  return (
    <section className="card stack" aria-labelledby="wr-month-problem">
      <h1 id="wr-month-problem">{title}</h1>
      <p>{text}</p>
      <p><Link className="tap" to="/wrapped">Back to Wrapped</Link></p>
    </section>
  );
}
