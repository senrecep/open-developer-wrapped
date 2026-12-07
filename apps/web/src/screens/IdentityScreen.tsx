import { useId, useMemo, useState } from "react";
import { Link, Navigate } from "react-router";
import { api, errorMessage, type AliasView, type IdentityMutationResponse, type Me } from "../api-client";
import { aliasKindLabel, aliasSourceLabel, providerLabel } from "../capability-presentation";
import { isUnauthorized, SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { connectionLabels as namesOf } from "../connections/connection-labels";
import { useAsync } from "../components/useAsync";
import { IDLE_POLL_MS, usePolled } from "../components/usePolled";
import { evidenceText, looksLikeEmail, reattributionMessage } from "../identity/messages";
import { ErrorText, onSubmit } from "../ui";

export function IdentityScreen() {
  return <SessionGate>{(me) => <Identity me={me} />}</SessionGate>;
}

const STATUS_LABELS: Record<string, { text: string; tone: "ok" | "warn" | "neutral" }> = {
  suggested: { text: "Waiting for review", tone: "warn" },
  confirmed: { text: "Confirmed", tone: "ok" },
  rejected: { text: "Rejected", tone: "neutral" },
};

function statusOf(status: string): { text: string; tone: "ok" | "warn" | "neutral" } {
  return Object.hasOwn(STATUS_LABELS, status) ? (STATUS_LABELS[status] as { text: string; tone: "ok" | "warn" | "neutral" }) : { text: status.replace(/_/g, " "), tone: "neutral" };
}

/**
 * Identity review (report §10.4): which emails, names and accounts count as "you". Commits are attributed only through
 * confirmed aliases; every change is followed by an immediate local recompute whose result is shown here.
 */
function Identity({ me }: { me: Me }) {
  const [state, reload] = usePolled(() => api.aliases(), () => IDLE_POLL_MS, []);
  const connections = useAsync(() => api.connections().catch(() => ({ connections: [] })), []);
  const providers = useAsync(() => api.providers().catch(() => ({ providers: [] })), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recompute, setRecompute] = useState<string | null>(null);

  const connectionLabels = useMemo(() => {
    const names = new Map((providers.status === "ok" ? providers.value.providers : []).map((p) => [p.id, p.displayName] as const));
    const list = connections.status === "ok" ? connections.value.connections : [];
    return namesOf(list, (id) => providerLabel(id, names.get(id)));
  }, [connections, providers]);
  const connectionOf = (a: AliasView) => (a.connectionId ? (connectionLabels.get(a.connectionId) ?? "") : "");

  /** Runs one identity change; reports the recompute or the error, then reloads the list. Returns true on success. */
  async function act(fn: () => Promise<IdentityMutationResponse>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      setRecompute(res.reattribution ? reattributionMessage(res.reattribution) : "Saved. Updated statistics arrive with the next background job.");
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
      reload();
    }
  }

  if (state.status === "error" && isUnauthorized(state.error)) return <Navigate to="/login" replace />;
  if (state.status === "ok" && isUnauthorized(state.refreshError)) return <Navigate to="/login" replace />;

  const aliases = state.status === "ok" ? state.value.aliases : [];

  return (
    <div className="stack">
      <PageHeader title="Identity" />
      <p className="muted">
        Commits count as yours only when their author email or name matches a confirmed alias. Review the suggestions, add any other email you
        commit with, and reject anything that is not you. Nothing here is sent to a code host.
      </p>
      <div aria-live="polite" role="status" className="notices">
        {recompute && <div className="notice ok"><p>{recompute}</p></div>}
      </div>
      <ErrorText message={error} />
      {state.status === "loading" && <p role="status">Loading aliases...</p>}
      {state.status === "error" && <ErrorText message={errorMessage(state.error)} />}
      {state.status === "ok" && state.refreshError !== undefined && <ErrorText message={`Could not refresh: ${errorMessage(state.refreshError)}`} />}
      {state.status === "ok" && (
        <>
          <SuggestedAliases aliases={aliases} busy={busy} act={act} connectionOf={connectionOf} />
          <AddEmail busy={busy} act={act} />
          <AllAliases aliases={aliases} busy={busy} act={act} connectionOf={connectionOf} />
        </>
      )}
      <p className="muted">
        How attribution works is explained in <Link className="tap" to="/about-data#identity">About the data: identity</Link>.
      </p>
    </div>
  );
}

type Act = (fn: () => Promise<IdentityMutationResponse>) => Promise<boolean>;

function SuggestedAliases({ aliases, busy, act, connectionOf }: { aliases: AliasView[]; busy: boolean; act: Act; connectionOf: (a: AliasView) => string }) {
  const headingId = useId();
  const suggested = aliases.filter((a) => a.status === "suggested");
  const confirmed = aliases.filter((a) => a.status === "confirmed").length;
  const rejected = aliases.filter((a) => a.status === "rejected").length;
  return (
    <section className="instrument panel-section stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Suggested aliases</h2>
      <p>{confirmed} confirmed, {rejected} rejected, {suggested.length} waiting for review.</p>
      {suggested.length === 0 ? (
        <p className="muted">No suggestions waiting for review.</p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="ruled" aria-label="Suggested aliases">
              <thead>
                <tr>
                  <th scope="col">Alias</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Source</th>
                  <th scope="col">Commits matched</th>
                  <th scope="col">Connection</th>
                  <th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {suggested.map((a) => (
                  <tr key={a.id}>
                    <td><code>{a.value}</code></td>
                    <td>{aliasKindLabel(a.kind)}</td>
                    <td>{aliasSourceLabel(a.source)}</td>
                    <td>{evidenceText(a.evidenceCount)}</td>
                    <td>{connectionOf(a)}</td>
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
            <p>
              <button type="button" className="btn secondary" disabled={busy} onClick={() => void act(() => api.confirmAllAliases())}>Confirm all</button>
            </p>
          )}
        </>
      )}
    </section>
  );
}

function AddEmail({ busy, act }: { busy: boolean; act: Act }) {
  const headingId = useId();
  const inputId = useId();
  const hintId = useId();
  const [email, setEmail] = useState("");
  const [invalid, setInvalid] = useState(false);

  async function submit() {
    const value = email.trim();
    if (!looksLikeEmail(value)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (await act(() => api.identity.addEmail(value))) setEmail("");
  }

  return (
    <section className="instrument panel-section stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Add an email</h2>
      <form className="stack" noValidate onSubmit={onSubmit(submit)}>
        <div className="field">
          <label htmlFor={inputId}>Email address</label>
          <input
            id={inputId}
            type="email"
            autoComplete="email"
            value={email}
            aria-describedby={hintId}
            aria-invalid={invalid || undefined}
            onChange={(e) => setEmail(e.target.value)}
          />
          <p id={hintId} className="muted">An address you used as a commit author, for example an old work email. It is confirmed at once.</p>
        </div>
        {invalid && <p role="alert" className="error">Enter a valid email address.</p>}
        <p><button type="submit" className="btn" disabled={busy}>Add email</button></p>
      </form>
    </section>
  );
}

function AllAliases({ aliases, busy, act, connectionOf }: { aliases: AliasView[]; busy: boolean; act: Act; connectionOf: (a: AliasView) => string }) {
  const headingId = useId();
  const reviewed = aliases.filter((a) => a.status !== "suggested");
  return (
    <section className="instrument panel-section stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Your aliases</h2>
      {reviewed.length === 0 ? (
        <p className="muted">No confirmed or rejected aliases yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="ruled" aria-label="Your aliases">
            <thead>
              <tr>
                <th scope="col">Alias</th>
                <th scope="col">Kind</th>
                <th scope="col">Status</th>
                <th scope="col">Source</th>
                <th scope="col">Commits matched</th>
                <th scope="col">Connection</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {reviewed.map((a) => {
                const status = statusOf(a.status);
                return (
                  <tr key={a.id}>
                    <td><code>{a.value}</code></td>
                    <td>{aliasKindLabel(a.kind)}</td>
                    <td><span className={`badge ${status.tone}`}>{status.text}</span></td>
                    <td>{aliasSourceLabel(a.source)}</td>
                    <td>{evidenceText(a.evidenceCount)}</td>
                    <td>{connectionOf(a)}</td>
                    <td className="actions">
                      {a.status === "confirmed" && a.kind !== "provider_account" && (
                        <button type="button" className="btn small secondary" disabled={busy} aria-label={`Stop using ${a.value}`} onClick={() => void act(() => api.rejectAlias(a.id))}>
                          Stop using
                        </button>
                      )}
                      {a.status === "rejected" && (
                        <button type="button" className="btn small secondary" disabled={busy} aria-label={`Use ${a.value}`} onClick={() => void act(() => api.confirmAlias(a.id))}>
                          Use
                        </button>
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
  );
}
