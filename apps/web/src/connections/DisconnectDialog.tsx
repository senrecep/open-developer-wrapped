import { useEffect, useId, useRef, useState } from "react";
import { api, errorMessage, type ConnectionView, type DisconnectResponse } from "../api-client";
import { ErrorText, onSubmit } from "../ui";

/**
 * Disconnect confirmation. Keeping synced data is the default; deleting it requires typing the account login.
 * The credential is always deleted; the server asks the provider to revoke it where the provider allows this.
 */
export function DisconnectDialog({ connection, providerName, detail = "", onClose, onDone }: {
  connection: ConnectionView;
  providerName: string;
  /** What tells it apart from the provider's other connections (connectionDetail), e.g. ` on ghe.example.com`. */
  detail?: string;
  onClose: () => void;
  onDone: (result: DisconnectResponse) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const confirmId = useId();
  const [mode, setMode] = useState<"keep" | "delete">("keep");
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => d?.close();
  }, []);

  const canSubmit = !busy && (mode === "keep" || confirmText.trim() === connection.login);

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await api.disconnect(connection.id, mode));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form className="stack" onSubmit={onSubmit(submit)}>
        <h2 id={titleId}>Disconnect {providerName} account {connection.login}{detail}?</h2>
        <p>
          The stored credential is deleted from this server and ODW asks {providerName} to revoke it where the provider allows this. To
          sync this account again you will have to connect it again.
        </p>
        <fieldset className="stack">
          <legend>Synced data</legend>
          <label className="check">
            <input type="radio" name="data" value="keep" checked={mode === "keep"} onChange={() => setMode("keep")} /> Keep synced data (it stays in your
            reports)
          </label>
          <label className="check">
            <input type="radio" name="data" value="delete" checked={mode === "delete"} onChange={() => setMode("delete")} /> Delete synced data that only
            this connection collected (repositories, commits, pull requests, reviews)
          </label>
        </fieldset>
        {mode === "delete" && (
          <div className="field">
            <label htmlFor={confirmId}>Type {connection.login} to confirm deleting its data</label>
            <input id={confirmId} autoComplete="off" spellCheck={false} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} />
          </div>
        )}
        <ErrorText message={error} />
        <div className="row-start">
          <button type="submit" className="btn danger" disabled={!canSubmit}>{mode === "delete" ? "Disconnect and delete data" : "Disconnect"}</button>
          <button type="button" className="btn secondary" disabled={busy} onClick={onClose}>Keep connection</button>
        </div>
      </form>
    </dialog>
  );
}
