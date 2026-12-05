import { useId } from "react";
import { Link } from "react-router";
import type { AuthMethodView, ConnectionView } from "../api-client";
import { authMethodLabel, writeScopeWarning } from "../capability-presentation";
import { CONNECTION_STATUS_TONE, connectionStatusLabel, outcomeLabel, runProgress } from "../components/labels";
import { formatDate, formatDateTime, formatTime, isFuture, relativeTime } from "../components/time";
import { CapabilitiesSection } from "./CapabilitiesSection";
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

export function ConnectionCard({ connection: c, method, providerName, busy, onSyncNow, onCancel, onDisconnect, onChanged }: {
  connection: ConnectionView;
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
  const coverageKey = `${c.id}:${c.lastRun?.runId ?? ""}:${c.lastRun?.finishedAt ?? ""}`;

  return (
    <article className="card stack connection" data-connection-id={c.id} aria-labelledby={titleId}>
      <div className="row">
        <h3 id={titleId}>{providerName} · {c.login}</h3>
        <span className={`badge ${tone}`}>{connectionStatusLabel(c.status)}</span>
      </div>

      {c.writeCapable && (
        // Persistent: no dismiss control, rendered for as long as the connection exists.
        <div className="banner warning" role="note" aria-label="Write access warning">
          <strong>Write access.</strong> {writeScopeWarning(c.provider)}
        </div>
      )}

      <dl className="facts">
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
            <progress max={Math.max(progress.total, 1)} value={progress.done} aria-label={`Sync progress for ${c.login}`} />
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

      <CoverageSection key={coverageKey} connection={c} method={method} />
    </article>
  );
}
