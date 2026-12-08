import { useId, useMemo, useState } from "react";
import { Navigate, useSearchParams } from "react-router";
import { api, errorMessage, type ConnectionView, type Me, type RunView, type SyncOverview } from "../api-client";
import { issueHint, issueLabel, jobTypeLabel, providerLabel, rateLimitBucketLabel } from "../capability-presentation";
import { isUnauthorized, SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { connectionLabels } from "../connections/connection-labels";
import { isRunActive, issueDetailText, jobStateLabel, runProgress, runStatusLabel, triggerLabel } from "../components/labels";
import { NoticeList, useNotices } from "../components/Notices";
import { formatDateTime, formatTime, isFuture, isPast, relativeTime } from "../components/time";
import { useAsync } from "../components/useAsync";
import { ACTIVE_POLL_MS, IDLE_POLL_MS, usePolled } from "../components/usePolled";
import { ErrorText } from "../ui";

export function SyncScreen() {
  return <SessionGate>{(me) => <Sync me={me} />}</SessionGate>;
}

function Sync({ me }: { me: Me }) {
  const filterId = useId();
  const [params, setParams] = useSearchParams();
  const connectionId = params.get("connectionId") ?? "";
  const [notices, push, dismiss] = useNotices();
  const [busy, setBusy] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const providers = useAsync(() => api.providers(), []);
  const connections = useAsync(() => api.connections(), []);
  const [overview, reload] = usePolled(
    () => api.sync(connectionId || undefined),
    (v) => (v?.runs.some(isRunActive) ? ACTIVE_POLL_MS : IDLE_POLL_MS),
    [connectionId],
  );

  const providerNames = useMemo(
    () => new Map(providers.status === "ok" ? providers.value.providers.map((p) => [p.id, p.displayName]) : []),
    [providers],
  );
  const connList: ConnectionView[] = connections.status === "ok" ? connections.value.connections : [];
  const connNames = connectionLabels(connList, (p) => providerLabel(p, providerNames.get(p)));
  const connLabel = (id: string) => connNames.get(id) ?? id;

  if (overview.status === "error" && isUnauthorized(overview.error)) return <Navigate to="/login" replace />;
  if (overview.status === "ok" && isUnauthorized(overview.refreshError)) return <Navigate to="/login" replace />;

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      push({ tone: "error", text: errorMessage(e) });
    } finally {
      setBusy(false);
      reload();
    }
  }

  const syncNow = () =>
    act(async () => {
      if (!connectionId) return;
      const res = await api.syncNow(connectionId);
      push(res.deduped ? { tone: "info", text: "A sync is already running for this connection." } : { tone: "ok", text: "Sync started." });
      setSelectedRunId(res.runId);
    });

  const cancel = (run: RunView) =>
    act(async () => {
      const res = await api.cancelRun(run.runId);
      push(res.cancelled ? { tone: "ok", text: "Sync cancelled." } : { tone: "info", text: "The run had already finished." });
    });

  const data: SyncOverview | null = overview.status === "ok" ? overview.value : null;
  const runs = data ? [...data.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) : [];
  const selected = runs.find((r) => r.runId === selectedRunId) ?? runs[0] ?? null;
  const jobs = data && selected ? data.jobs.filter((j) => j.runId === selected.runId) : [];
  const now = Date.now();

  return (
    <div className="stack">
      <PageHeader title="Sync" />
      <NoticeList notices={notices} onDismiss={dismiss} />

      <div className="row-start">
        <div className="field">
          <label htmlFor={filterId}>Connection</label>
          <select
            id={filterId}
            value={connectionId}
            onChange={(e) => {
              setSelectedRunId(null);
              setParams(e.target.value ? { connectionId: e.target.value } : {}, { replace: true });
            }}
          >
            <option value="">All connections</option>
            {connList.map((c) => <option key={c.id} value={c.id}>{connLabel(c.id)}</option>)}
            {connectionId && !connList.some((c) => c.id === connectionId) && <option value={connectionId}>{connectionId}</option>}
          </select>
        </div>
        {connectionId && <button type="button" className="btn" disabled={busy} onClick={() => void syncNow()}>Sync now</button>}
      </div>

      {overview.status === "loading" && <p role="status">Loading sync status...</p>}
      {overview.status === "error" && <ErrorText message={errorMessage(overview.error)} />}
      {overview.status === "ok" && overview.refreshError !== undefined && <ErrorText message={`Could not refresh: ${errorMessage(overview.refreshError)}`} />}

      {data && (
        <>
          <section className="instrument panel-section stack" aria-labelledby="runs-h">
            <h2 id="runs-h">Runs</h2>
            {runs.length === 0 ? (
              <p className="muted">No sync runs yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="ruled" aria-label="Sync runs">
                  <thead>
                    <tr>
                      <th scope="col">Started</th><th scope="col">Connection</th><th scope="col">Trigger</th><th scope="col">Status</th>
                      <th scope="col">Jobs done</th><th scope="col"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((r) => {
                      const p = runProgress(r);
                      const waiting = isRunActive(r) && isFuture(r.waitingUntil, now);
                      return (
                        <tr key={r.runId} data-run-id={r.runId} aria-selected={selected?.runId === r.runId} className={selected?.runId === r.runId ? "selected" : undefined}>
                          <td>{formatDateTime(r.startedAt)}</td>
                          <td>{connLabel(r.connectionId)}</td>
                          <td>{triggerLabel(r.trigger)}</td>
                          <td>
                            {runStatusLabel(r)}
                            {waiting && (
                              <div className="warn-text">Paused until {formatTime(r.waitingUntil)} ({relativeTime(r.waitingUntil, now)})</div>
                            )}
                          </td>
                          <td>
                            <progress max={Math.max(p.total, 1)} value={p.done} aria-label={`Progress of run started ${formatDateTime(r.startedAt)}`} /> {p.done}/{p.total}
                          </td>
                          <td className="actions">
                            <button type="button" className="btn small secondary" onClick={() => setSelectedRunId(r.runId)}>Show jobs</button>
                            {isRunActive(r) && (
                              <button type="button" className="btn small secondary" disabled={busy} onClick={() => void cancel(r)}>Cancel</button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {selected && (
            <section className="instrument panel-section stack" aria-labelledby="jobs-h">
              <h2 id="jobs-h">Jobs of the run started {formatDateTime(selected.startedAt)}</h2>
              {jobs.length === 0 ? (
                <p className="muted">No jobs recorded for this run.</p>
              ) : (
                <div className="table-wrap">
                  <table className="ruled" aria-label="Jobs">
                    <thead>
                      <tr><th scope="col">Job</th><th scope="col">Repository</th><th scope="col">State</th><th scope="col">Attempt</th><th scope="col">Next attempt</th><th scope="col">Last error</th></tr>
                    </thead>
                    <tbody>
                      {jobs.map((j) => (
                        <tr key={j.id}>
                          <td>{jobTypeLabel(j.type)}</td>
                          <td>{j.repoFullName ? <code>{j.repoFullName}</code> : <span className="muted">all</span>}</td>
                          <td>{jobStateLabel(j.state, j.lastErrorCode)}</td>
                          <td>{j.attempt}</td>
                          <td>{isFuture(j.runAfter, now) ? relativeTime(j.runAfter, now) : ""}</td>
                          <td>{j.lastErrorCode ? issueLabel(j.lastErrorCode) : ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          <section className="instrument panel-section stack" aria-labelledby="issues-h">
            <h2 id="issues-h">Issues</h2>
            {data.issues.length === 0 ? (
              <p className="muted">No open issues.</p>
            ) : (
              <div className="table-wrap">
                <table className="ruled" aria-label="Sync issues">
                  <thead>
                    <tr><th scope="col">Issue</th><th scope="col">Connection</th><th scope="col">Repository</th><th scope="col">Stream</th><th scope="col">Last seen</th><th scope="col">Detail</th></tr>
                  </thead>
                  <tbody>
                    {data.issues.map((i) => (
                      <tr key={`${i.connectionId}:${i.repoFullName ?? ""}:${i.stream ?? ""}:${i.code}`}>
                        <td>
                          {issueLabel(i.code)}
                          <IssueHint text={issueHint(connList.find((c) => c.id === i.connectionId)?.provider, i.code)} />
                        </td>
                        <td>{connLabel(i.connectionId)}</td>
                        <td>{i.repoFullName ? <code>{i.repoFullName}</code> : ""}</td>
                        <td>{i.stream ? jobTypeLabel(i.stream) : ""}</td>
                        <td title={`First seen ${formatDateTime(i.firstSeenAt)}`}>{relativeTime(i.lastSeenAt, now)}</td>
                        <td>{issueDetailText(i.detail)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="instrument panel-section stack" aria-labelledby="limits-h">
            <h2 id="limits-h">Rate limits</h2>
            {data.rateLimits.length === 0 ? (
              <p className="muted">No rate-limit data yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="ruled" aria-label="Rate limits">
                  <thead>
                    <tr><th scope="col">Connection</th><th scope="col">Bucket</th><th scope="col">Remaining</th><th scope="col">Resets</th></tr>
                  </thead>
                  <tbody>
                    {data.rateLimits.map((l) => (
                      <tr key={`${l.connectionId}:${l.bucket}`}>
                        <td>{connLabel(l.connectionId)}</td>
                        <td>{rateLimitBucketLabel(l.bucket)}</td>
                        <td>{isPast(l.resetAt, now) ? "Full after reset" : l.remaining.toLocaleString()}</td>
                        <td>{isPast(l.resetAt, now) ? "Reset; refreshes on next request." : l.resetAt ? `${formatTime(l.resetAt)} (${relativeTime(l.resetAt, now)})` : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function IssueHint({ text }: { text: string | null }) {
  return text === null ? null : <p className="muted">{text}</p>;
}
