import { useId, useState } from "react";
import { api, errorMessage, type AliasView, type ConnectionView } from "../api-client";
import { aliasKindLabel, aliasSourceLabel, providerLabel } from "../capability-presentation";
import { IDLE_POLL_MS, usePolled } from "../components/usePolled";
import { ErrorText } from "../ui";

/**
 * Suggested identity aliases (e.g. provider-verified emails and no-reply addresses). Commits are attributed only through
 * confirmed aliases, so suggestions stay inert until the user confirms them.
 */
export function AliasesPanel({ connections, providerNames }: { connections: ConnectionView[]; providerNames: Map<string, string> }) {
  const headingId = useId();
  const [state, reload] = usePolled(() => api.aliases(), () => IDLE_POLL_MS, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      reload();
    }
  }

  function connectionLabel(a: AliasView): string {
    const c = connections.find((x) => x.id === a.connectionId);
    return c ? `${providerLabel(c.provider, providerNames.get(c.provider))} · ${c.login}` : "";
  }

  const aliases = state.status === "ok" ? state.value.aliases : [];
  const suggested = aliases.filter((a) => a.status === "suggested");
  const confirmed = aliases.filter((a) => a.status === "confirmed").length;
  const rejected = aliases.filter((a) => a.status === "rejected").length;

  return (
    <section className="card stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Suggested aliases</h2>
      <p className="muted">
        Commits count as yours only when their author matches a confirmed alias. Confirm the addresses and names that are yours; rejected
        suggestions are never used.
      </p>
      {state.status === "loading" && <p role="status">Loading aliases...</p>}
      {state.status === "error" && <ErrorText message={errorMessage(state.error)} />}
      {state.status === "ok" && (
        <>
          <p>{confirmed} confirmed, {rejected} rejected, {suggested.length} waiting for review.</p>
          {suggested.length === 0 ? (
            <p className="muted">No suggestions waiting for review.</p>
          ) : (
            <>
              <div className="table-wrap">
                <table aria-label="Suggested aliases">
                  <thead>
                    <tr><th scope="col">Alias</th><th scope="col">Kind</th><th scope="col">Source</th><th scope="col">Connection</th><th scope="col"><span className="sr-only">Actions</span></th></tr>
                  </thead>
                  <tbody>
                    {suggested.map((a) => (
                      <tr key={a.id}>
                        <td><code>{a.value}</code></td>
                        <td>{aliasKindLabel(a.kind)}</td>
                        <td>{aliasSourceLabel(a.source)}</td>
                        <td>{connectionLabel(a)}</td>
                        <td className="actions">
                          <button type="button" className="btn small" disabled={busy} aria-label={`Confirm ${a.value}`} onClick={() => void act(() => api.confirmAlias(a.id))}>Confirm</button>
                          <button type="button" className="btn small secondary" disabled={busy} aria-label={`Reject ${a.value}`} onClick={() => void act(() => api.rejectAlias(a.id))}>Reject</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {suggested.length > 1 && (
                <button type="button" className="btn secondary" disabled={busy} onClick={() => void act(() => api.confirmAllAliases())}>Confirm all</button>
              )}
            </>
          )}
          {state.refreshError !== undefined && <ErrorText message={errorMessage(state.refreshError)} />}
        </>
      )}
      <ErrorText message={error} />
    </section>
  );
}
