import { useId } from "react";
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
export function CoverageSection({ connection, method }: { connection: ConnectionView; method: AuthMethodView | undefined }) {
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
  }, [connection.id]);
  const shape = method ?? { kind: "token" as const, access: connection.writeCapable ? ("read_write" as const) : ("read_only" as const), coverage: "single_owner" as const };
  const help = authMethodPresentation(connection.provider, connection.authMethodId, shape).raiseCoverage;

  return (
    <section className="stack coverage" aria-labelledby={headingId}>
      <h4 id={headingId}>Coverage</h4>
      {state.status === "loading" && <p role="status" className="muted">Loading coverage...</p>}
      {state.status === "error" && <p role="alert" className="error">{errorMessage(state.error)}</p>}
      {state.status === "ok" && state.value === null && (
        <p className="muted">No coverage report yet. The first sync creates it.</p>
      )}
      {state.status === "ok" && state.value !== null && (
        <>
          <p>
            <strong>{state.value.reachableCount}</strong> {state.value.reachableCount === 1 ? "repository" : "repositories"} reachable
            {state.value.excludedCount > 0 && <>, {state.value.excludedCount} excluded by you</>}
            {state.value.unreachable.length > 0 && <>, <strong>{state.value.unreachable.length}</strong> not reachable</>}.
            <span className="muted"> Report from {formatDateTime(state.value.generatedAt)}.</span>
          </p>
          {state.value.unreachable.length > 0 && (
            <div className="table-wrap">
              <table aria-label={`Unreachable repositories for ${connection.login}`}>
                <thead>
                  <tr><th scope="col">Repository</th><th scope="col">Reason</th><th scope="col">Found via</th></tr>
                </thead>
                <tbody>
                  {state.value.unreachable.map((u) => (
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
          {state.value.restricted.some((r) => r.count > 0) && (
            <div className="stack">
              <p>{restrictedContributionsLabel(connection.provider)}:</p>
              <ul className="restricted" aria-label={`Restricted contributions for ${connection.login}`}>
                {[...state.value.restricted].filter((r) => r.count > 0).sort((a, b) => b.year - a.year).map((r) => (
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
