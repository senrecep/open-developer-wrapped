import { useId, useState } from "react";
import { Link } from "react-router";
import { api, errorMessage, type AuthMethodView, type ConnectionView } from "../api-client";
import { authMethodLabel, writeScopeWarning } from "../capability-presentation";
import { CONNECTION_STATUS_TONE, connectionStatusLabel, outcomeLabel, runProgress } from "../components/labels";
import { formatDate, formatDateTime, formatTime, isFuture, relativeTime } from "../components/time";
import { CapabilitiesSection } from "./CapabilitiesSection";
import { ErrorText, onSubmit } from "../ui";
import { MAX_CONNECTION_LABEL_LENGTH, ownLabel, renameBody } from "./connection-labels";
import { CoverageSection } from "./CoverageSection";

const EXPIRY_WARN_MS = 14 * 86_400_000;

function TokenExpiry({ iso }: { iso: string | null }) {
  if (iso === null) return <>No expiry</>;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return <>Unknown</>;
  if (t <= Date.now()) return <span className="error">Expired {formatDate(iso)}</span>;
  const soon = t - Date.now() < EXPIRY_WARN_MS;
  return <span className={soon ? "warn-text" : undefined}>{formatDate(iso)} ({relativeTime(iso)})</span>;
}

/** The connection's name with an inline form to change or clear it (PATCH /api/connections/:id). */
function NameFact({ connection: c, onChanged }: { connection: ConnectionView; onChanged: () => void }) {
  const inputId = useId();
  const current = ownLabel(c);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(current ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const body = renameBody(value);

  async function save() {
    if (body === null) {
      setError(`Use at most ${MAX_CONNECTION_LABEL_LENGTH} characters, without line breaks or control characters.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.renameConnection(c.id, body.label);
      setEditing(false);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (!editing) {
    return (
      <span className="row-start">
        <span>{current ?? <span className="muted">None</span>}</span>
        <button type="button" className="btn secondary" onClick={() => { setValue(current ?? ""); setError(null); setEditing(true); }}>
          {current === null ? "Add name" : "Rename"}
        </button>
      </span>
    );
  }
  return (
    <form className="stack" onSubmit={onSubmit(save)}>
      <label htmlFor={inputId}>Connection name</label>
      <input
        id={inputId}
        value={value}
        maxLength={MAX_CONNECTION_LABEL_LENGTH}
        autoComplete="off"
        aria-describedby={`${inputId}-hint`}
        onChange={(e) => setValue(e.target.value)}
      />
      <p id={`${inputId}-hint`} className="muted">Shown instead of the login to tell connections apart. Leave empty to remove the name.</p>
      <ErrorText message={error} />
      <span className="row-start">
        <button type="submit" className="btn" disabled={busy}>{busy ? "Saving..." : "Save name"}</button>
        <button type="button" className="btn secondary" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
      </span>
    </form>
  );
}

export function ConnectionCard({ connection: c, title, detail, method, providerName, busy, onSyncNow, onCancel, onDisconnect, onChanged }: {
  connection: ConnectionView;
  /** What tells it apart from the provider's other connections (connectionDetail), for sentences naming the login. */
  detail?: string;
  /** The connection's name on screen (connectionLabels): "<Provider> · <name or login>", with the instance if needed. */
  title?: string | undefined;
  method: AuthMethodView | undefined;
  providerName: string;
  busy: boolean;
  onSyncNow: () => void;
  onCancel: () => void;
  onDisconnect: () => void;
  /** Called after a change made inside the card (an opt-in toggled), so the parent reloads the connection list. */
  onChanged: () => void;
}) {
  const titleId = useId();
  const tone = Object.hasOwn(CONNECTION_STATUS_TONE, c.status) ? CONNECTION_STATUS_TONE[c.status] : "neutral";
  const run = c.activeRun;
  const progress = run ? runProgress(run) : null;
  // The coverage check runs inside a sync, so a running sync also reloads the report as its jobs finish.
  const coverageKey = `${c.id}:${c.lastRun?.runId ?? ""}:${c.lastRun?.finishedAt ?? ""}:${run?.runId ?? ""}:${progress?.done ?? ""}`;

  return (
    <article className="instrument panel-section stack connection" data-connection-id={c.id} aria-labelledby={titleId}>
      <div className="row">
        <h3 id={titleId}>{title ?? `${providerName} · ${c.login}`}</h3>
        <span className={`badge ${tone}`}>{connectionStatusLabel(c.status)}</span>
      </div>

      {c.writeCapable && (
        // Persistent: no dismiss control, rendered for as long as the connection exists.
        <div className="banner warning" role="note" aria-label="Write access warning">
          <strong>Write access.</strong> {writeScopeWarning(c.provider)}
        </div>
      )}

      <dl className="facts">
        <dt>Account</dt>
        <dd>{c.login}</dd>
        {c.instanceLabel !== undefined && c.instanceLabel !== "" && (
          <>
            <dt>Instance</dt>
            <dd>{c.instanceLabel}</dd>
          </>
        )}
        {c.resourceOwner && (
          <>
            <dt>Resource owner</dt>
            <dd>{c.resourceOwner}</dd>
          </>
        )}
        <dt>Name</dt>
        <dd><NameFact connection={c} onChanged={onChanged} /></dd>
        <dt>Method</dt>
        <dd>{authMethodLabel(c.provider, c.authMethodId)}</dd>
        <dt>Token expires</dt>
        <dd><TokenExpiry iso={c.tokenExpiresAt} /></dd>
        <dt>Last sync</dt>
        <dd>
          {c.lastRun ? (
            <>
              {c.lastRun.outcome ? outcomeLabel(c.lastRun.outcome) : "Unfinished"}
              {c.lastRun.finishedAt && <span className="muted"> · {formatDateTime(c.lastRun.finishedAt)}</span>}
            </>
          ) : (
            "Never"
          )}
        </dd>
        <dt>Connected</dt>
        <dd>{formatDate(c.createdAt)}</dd>
      </dl>

      {run && progress && (
        <div className="stack">
          <div className="progress-row">
            <progress max={Math.max(progress.total, 1)} value={progress.done} aria-label={`Sync progress for ${c.login}${detail ?? ""}`} />
            <span>{progress.done} of {progress.total} jobs done</span>
          </div>
          {isFuture(run.waitingUntil) && (
            <p className="warn-text">Paused by the rate limit until {formatTime(run.waitingUntil)} ({relativeTime(run.waitingUntil)}).</p>
          )}
        </div>
      )}

      <div className="row-start">
        <button type="button" className="btn" disabled={busy} onClick={onSyncNow}>Sync now</button>
        {run && <button type="button" className="btn secondary" disabled={busy} onClick={onCancel}>Cancel</button>}
        <button type="button" className="btn danger" disabled={busy} onClick={onDisconnect}>Disconnect</button>
        <Link to={`/sync?connectionId=${encodeURIComponent(c.id)}`}>Sync details</Link>
      </div>

      <CapabilitiesSection connection={c} onChanged={onChanged} />

      <CoverageSection key={c.id} connection={c} method={method} reloadKey={coverageKey} />
    </article>
  );
}
