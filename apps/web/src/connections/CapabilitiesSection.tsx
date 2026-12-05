import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError, errorMessage, type ConnectionView, type OptInView } from "../api-client";
import {
  capabilityLabel,
  commitDateKindLabel,
  costHintLabel,
  optInPresentation,
  optInStatusText,
  supportLabel,
  unavailableReasonLabel,
} from "../capability-presentation";
import { useAsync } from "../components/useAsync";
import { ErrorText } from "../ui";

const SUPPORT_TONE: Record<string, string> = { native: "ok", computed: "ok", partial: "warn", unavailable: "neutral" };

/**
 * The capability page of one connection: what the code host can supply (support, caveats, cost) and the opt-ins that
 * cost extra API budget, each with its cost preview. Changing an opt-in calls `onChanged` (the server requests a sync
 * when one is enabled, so the parent reloads its run state).
 */
export function CapabilitiesSection({ connection, onChanged }: { connection: ConnectionView; onChanged: () => void }) {
  const headingId = useId();
  const caps = connection.capabilities ?? null;
  const states = caps ? Object.entries(caps.states) : [];
  const dateKind = caps?.semantics.commitDateKind;
  const dateCaveat = caps?.semantics.dateCaveat?.trim();

  return (
    <section className="stack capabilities" aria-labelledby={headingId}>
      <h4 id={headingId}>What this connection can collect</h4>
      {caps === null ? (
        <p className="muted">Not checked yet. The capabilities are read from the code host when the connection is checked or synced.</p>
      ) : (
        <>
          <dl className="facts">
            {states.map(([key, s]) => (
              <CapabilityRow key={key} capability={key} state={s} />
            ))}
            {dateKind !== undefined && (
              <>
                <dt>Commit dates</dt>
                <dd>
                  {commitDateKindLabel(dateKind)}
                  {dateCaveat && <span className="muted"> {dateCaveat}</span>}
                </dd>
              </>
            )}
          </dl>
          <OptIns connection={connection} onChanged={onChanged} />
        </>
      )}
    </section>
  );
}

function CapabilityRow({ capability, state }: { capability: string; state: NonNullable<ConnectionView["capabilities"]>["states"][string] }) {
  const tone = Object.hasOwn(SUPPORT_TONE, state.support) ? SUPPORT_TONE[state.support] : "neutral";
  const caveat = state.display.caveat?.trim();
  return (
    <>
      <dt>{capabilityLabel(capability)}</dt>
      <dd>
        <span className={`badge ${tone}`}>{supportLabel(state.support)}</span>
        {state.support === "unavailable" && state.reason && <span className="muted"> {unavailableReasonLabel(state.reason)}</span>}
        {caveat && <span className="muted"> {caveat}</span>}
        {state.costHint && <span className="muted"> Cost: {costHintLabel(state.costHint)}.</span>}
        {state.optIn && <span className="muted"> Opt-in.</span>}
      </dd>
    </>
  );
}

function OptIns({ connection, onChanged }: { connection: ConnectionView; onChanged: () => void }) {
  const [version, setVersion] = useState(0);
  // Refetched after a change and whenever a run finishes (the pending count shrinks as items are fetched).
  const runKey = `${connection.lastRun?.runId ?? ""}:${connection.lastRun?.finishedAt ?? ""}`;
  const state = useAsync(async () => {
    try {
      return (await api.getOptIns(connection.id)).optIns;
    } catch (e) {
      // An older server without opt-ins answers 404: there is nothing to opt into.
      if (e instanceof ApiError && e.status === 404) return [];
      throw e;
    }
  }, [connection.id, runKey, version]);

  // While a refetch runs, keep showing the last list so the toggles stay mounted (focus is not lost after a click).
  const last = useRef<OptInView[] | null>(null);
  if (state.status === "ok") last.current = state.value;
  const list = state.status === "ok" ? state.value : state.status === "loading" ? last.current : null;

  if (state.status === "error") return <ErrorText message={errorMessage(state.error)} />;
  if (list === null) return <p role="status" className="muted">Loading opt-ins...</p>;
  if (list.length === 0) return null;
  return (
    <div className="stack">
      {list.map((v) => (
        <OptInToggle
          key={v.capability}
          connection={connection}
          initial={v}
          onSaved={() => {
            setVersion((n) => n + 1);
            onChanged();
          }}
        />
      ))}
    </div>
  );
}

function OptInToggle({ connection, initial, onSaved }: { connection: ConnectionView; initial: OptInView; onSaved: () => void }) {
  const titleId = useId();
  const [view, setView] = useState(initial);
  // A refetch (after a save or a finished run) brings a fresher pending count.
  useEffect(() => setView(initial), [initial]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = optInPresentation(connection.provider, view.capability, view);

  async function set(enabled: boolean) {
    setBusy(true);
    setError(null);
    try {
      setView(await api.setOptIn(connection.id, view.capability, enabled));
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="optin stack" data-opt-in={view.capability} aria-labelledby={titleId}>
      <div className="row">
        <h5 id={titleId}>{p.title}</h5>
        <span className={`badge ${view.enabled ? "ok" : "neutral"}`}>{view.enabled ? "On" : "Off"}</span>
      </div>
      <p className="muted">{p.description}</p>
      <ErrorText message={error} />
      {view.enabled ? (
        <p className="row-start">
          <span>{optInStatusText(view)}</span>
          <button type="button" className="btn secondary" disabled={busy} onClick={() => void set(false)}>Turn off</button>
        </p>
      ) : (
        <p>
          <button type="button" className="btn" disabled={busy} onClick={() => void set(true)}>{busy ? "Saving..." : p.ctaLabel}</button>
        </p>
      )}
    </div>
  );
}
