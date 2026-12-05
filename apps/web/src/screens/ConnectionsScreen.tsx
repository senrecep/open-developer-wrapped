import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { api, errorCodeMessage, errorMessage, type ConnectionView, type DisconnectResponse, type Me } from "../api-client";
import { manualRevokeHelp, providerLabel } from "../capability-presentation";
import { AppHeader, isUnauthorized, SessionGate } from "../components/AppShell";
import { NoticeList, useNotices, type PushNotice } from "../components/Notices";
import { useAsync } from "../components/useAsync";
import { ACTIVE_POLL_MS, IDLE_POLL_MS, usePolled } from "../components/usePolled";
import { AddConnectionPanel } from "../connections/AddConnectionPanel";
import { ConnectionCard } from "../connections/ConnectionCard";
import { DisconnectDialog } from "../connections/DisconnectDialog";
import { ErrorText } from "../ui";

export function ConnectionsScreen() {
  return <SessionGate>{(me) => <Connections me={me} />}</SessionGate>;
}

/** Text for a disconnect result; the revoke outcome and the data choice are both stated explicitly. */
export function disconnectNotice(result: DisconnectResponse, providerId: string, providerName: string, login: string): Parameters<PushNotice>[0] {
  const data = result.dataDeleted ? "Its synced data was deleted." : "Its synced data was kept.";
  if (result.revoke === "revoked") return { tone: "ok", text: `Disconnected ${login}. The credential was revoked at ${providerName}. ${data}` };
  const help = manualRevokeHelp(providerId);
  const why = result.revoke === "not_supported" ? `${providerName} does not let this server revoke the credential.` : `Revoking the credential at ${providerName} failed.`;
  const notice: Parameters<PushNotice>[0] = { tone: "info", text: `Disconnected ${login}. ${data} ${why} ${help.text}` };
  if (help.url) notice.link = { href: help.url, label: "Open settings" };
  return notice;
}

function Connections({ me }: { me: Me }) {
  const [params, setParams] = useSearchParams();
  const [notices, push, dismiss] = useNotices();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<ConnectionView | null>(null);
  const providers = useAsync(() => api.providers(), []);
  const [conns, reload] = usePolled(
    () => api.connections(),
    (v) => (v?.connections.some((c) => c.activeRun !== null) ? ACTIVE_POLL_MS : IDLE_POLL_MS),
    [],
  );

  // Return from the OAuth web flow: /connections?connected=<id> or ?error=<code>. The code is mapped to a known
  // message (never rendered raw) and the parameters are removed from the address bar.
  const handledReturn = useRef(false);
  useEffect(() => {
    if (handledReturn.current) return;
    handledReturn.current = true;
    const connected = params.get("connected");
    const error = params.get("error");
    if (connected === null && error === null) return;
    if (error !== null) push({ tone: "error", text: errorCodeMessage(error) });
    else push({ tone: "ok", text: "Connected. The first sync has started." });
    setParams({}, { replace: true });
  }, [params, push, setParams]);

  const providerList = providers.status === "ok" ? providers.value.providers : [];
  const providerNames = useMemo(() => new Map(providerList.map((p) => [p.id, p.displayName])), [providerList]);
  const nameOf = (id: string) => providerLabel(id, providerNames.get(id));
  const methodOf = (c: ConnectionView) => providerList.find((p) => p.id === c.provider)?.authMethods.find((m) => m.id === c.authMethodId);

  if (conns.status === "error" && isUnauthorized(conns.error)) return <Navigate to="/login" replace />;
  if (conns.status === "ok" && isUnauthorized(conns.refreshError)) return <Navigate to="/login" replace />;

  async function withBusy(id: string, fn: () => Promise<void>) {
    setBusyId(id);
    try {
      await fn();
    } catch (e) {
      push({ tone: "error", text: errorMessage(e) });
    } finally {
      setBusyId(null);
      reload();
    }
  }

  const syncNow = (c: ConnectionView) =>
    withBusy(c.id, async () => {
      const res = await api.syncNow(c.id);
      push(res.deduped ? { tone: "info", text: `A sync is already running for ${c.login}.` } : { tone: "ok", text: `Sync started for ${c.login}.` });
    });

  const cancel = (c: ConnectionView) =>
    withBusy(c.id, async () => {
      if (!c.activeRun) return;
      const res = await api.cancelRun(c.activeRun.runId);
      push(res.cancelled ? { tone: "ok", text: `Sync cancelled for ${c.login}.` } : { tone: "info", text: `The sync for ${c.login} had already finished.` });
    });

  function connected(c: ConnectionView) {
    push({ tone: "ok", text: `Connected ${nameOf(c.provider)} account ${c.login}. The first sync has started.` });
    reload();
  }

  const list = conns.status === "ok" ? conns.value.connections : [];

  return (
    <div className="stack">
      <AppHeader me={me} />
      <h1>Connections</h1>
      <NoticeList notices={notices} onDismiss={dismiss} />

      <section className="stack" aria-labelledby="your-connections">
        <h2 id="your-connections">Your connections</h2>
        {conns.status === "loading" && <p role="status">Loading connections...</p>}
        {conns.status === "error" && <ErrorText message={errorMessage(conns.error)} />}
        {conns.status === "ok" && conns.refreshError !== undefined && <ErrorText message={`Could not refresh: ${errorMessage(conns.refreshError)}`} />}
        {conns.status === "ok" && list.length === 0 && <p className="muted">No connections yet. Add one below.</p>}
        {list.map((c) => (
          <ConnectionCard
            key={c.id}
            connection={c}
            method={methodOf(c)}
            providerName={nameOf(c.provider)}
            busy={busyId === c.id}
            onSyncNow={() => void syncNow(c)}
            onCancel={() => void cancel(c)}
            onDisconnect={() => setDisconnecting(c)}
            onChanged={reload}
          />
        ))}
      </section>

      <AddConnectionPanel providers={providers} onConnected={connected} />
      <section className="card stack" aria-labelledby="identity-link">
        <h2 id="identity-link">Your identity</h2>
        <p className="muted">
          Commits count as yours only when their author matches a confirmed alias. Review the emails and names suggested from these connections.
        </p>
        <p><Link className="btn secondary" to="/identity">Review aliases</Link></p>
      </section>

      {disconnecting && (
        <DisconnectDialog
          connection={disconnecting}
          providerName={nameOf(disconnecting.provider)}
          onClose={() => setDisconnecting(null)}
          onDone={(result) => {
            push(disconnectNotice(result, disconnecting.provider, nameOf(disconnecting.provider), disconnecting.login));
            setDisconnecting(null);
            reload();
          }}
        />
      )}
    </div>
  );
}
