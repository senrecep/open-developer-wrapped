import { useId, useRef } from "react";
import { api, ApiError, errorMessage, type AuthMethodView, type ConnectionView } from "../api-client";
import {
  authMethodPresentation,
  coverageReasonLabel,
  coverageSourceLabel,
  restrictedContributionsLabel,
} from "../capability-presentation";
import { formatDateTime } from "../components/time";
import { useAsync } from "../components/useAsync";

/**
 * Coverage report of one connection: what the credential can reach, what it cannot (and why), and contribution
 * counts the provider reports without a repository. Reloaded whenever the connection's last run changes.
 */
export function CoverageSection({
  connection,
  method,
  reloadKey,
}: {
  connection: ConnectionView;
  method: AuthMethodView | undefined;
  /** Changes when the report may have changed (a run finished, or a job of the running sync did). */
  reloadKey: string;
}) {
  const headingId = useId();
  const state = useAsync(async () => {
    try {
      const report = await api.coverage(connection.id);
      // The server answers with an empty report (no check time) until the first coverage check has run.
      return report.generatedAt === null ? null : report;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }, [connection.id, reloadKey]);
  // While a reload runs, keep showing the last report so it does not flash "Loading" on every finished job.
  const last = useRef<{ value: Awaited<ReturnType<typeof api.coverage>> | null } | null>(null);
  if (state.status === "ok") last.current = { value: state.value };
  const shown = state.status === "ok" ? { value: state.value } : state.status === "loading" ? last.current : null;
  const shape = method ?? { kind: "token" as const, access: connection.writeCapable ? ("read_write" as const) : ("read_only" as const), coverage: "single_owner" as const };
  const help = authMethodPresentation(connection.provider, connection.authMethodId, shape).raiseCoverage;

  return (
    <section className="stack coverage" aria-labelledby={headingId}>
      <h4 id={headingId}>Coverage</h4>
      {shown === null && state.status === "loading" && <p role="status" className="muted">Loading coverage...</p>}
      {state.status === "error" && <p role="alert" className="error">{errorMessage(state.error)}</p>}
      {shown !== null && shown.value === null && (
        <p className="muted">No coverage report yet. The first sync creates it.</p>
      )}
      {shown !== null && shown.value !== null && (
        <>
          <p>
            <strong>{shown.value.reachableCount}</strong> {shown.value.reachableCount === 1 ? "repository" : "repositories"} reachable
            {shown.value.excludedCount > 0 && <>, {shown.value.excludedCount} excluded by you</>}
            {shown.value.unreachable.length > 0 && <>, <strong>{shown.value.unreachable.length}</strong> not reachable</>}.
            <span className="muted"> Report from {formatDateTime(shown.value.generatedAt)}.</span>
          </p>
          {shown.value.unreachable.length > 0 && (
            <div className="table-wrap">
              <table className="ruled" aria-label={`Unreachable repositories for ${connection.login}`}>
                <thead>
                  <tr><th scope="col">Repository</th><th scope="col">Reason</th><th scope="col">Found via</th></tr>
                </thead>
                <tbody>
                  {shown.value.unreachable.map((u) => (
                    <tr key={`${u.fullName}:${u.reason}:${u.source}`}>
                      <td><code>{u.fullName}</code></td>
                      <td>{coverageReasonLabel(u.reason)}</td>
                      <td>{coverageSourceLabel(u.source)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {shown.value.restricted.some((r) => r.count > 0) && (
            <div className="stack">
              <p>{restrictedContributionsLabel(connection.provider)}:</p>
              <ul className="restricted" aria-label={`Restricted contributions for ${connection.login}`}>
                {[...shown.value.restricted].filter((r) => r.count > 0).sort((a, b) => b.year - a.year).map((r) => (
                  <li key={r.year}>{r.year}: {r.count.toLocaleString()}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <p className="muted">How to raise coverage: {help}</p>
    </section>
  );
}
