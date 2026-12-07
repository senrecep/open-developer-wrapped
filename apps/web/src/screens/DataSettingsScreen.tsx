import { useId, useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { api, ApiError, DELETE_EVERYTHING_PHRASE, errorMessage, tooManyAttemptsMessage, type Me } from "../api-client";
import { isUnauthorized, SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { downloadBlob } from "../share/export";
import { ErrorText, Field, onSubmit } from "../ui";

// /settings/data: export everything this instance holds about you, or delete all of it (report §12, P6). Both ask for
// the password again; the server rate-limits wrong passwords and answers 429 with Retry-After.

/** Message shown on /setup after a successful delete when backup files still hold the data. */
export const BACKUPS_REMAIN_NOTICE = "All data was deleted. Backups in your backup directory still contain it; delete them too.";
export const DELETED_NOTICE = "All data was deleted.";
/**
 * Message shown on /setup when the rows were deleted but the server could not rewrite the database file (another
 * process held it open): the old content may remain in the file until the server restarts.
 */
export const WIPE_INCOMPLETE_NOTICE =
  "All data was deleted, but another process still had the database open, so the file could not be fully rewritten. Restart the server to finish erasing. Backups in your backup directory are not touched; delete them too.";

/** Location state the setup screen reads to show a one-time notice. */
export interface SetupNoticeState { notice: string }

function accountErrorMessage(e: unknown): string {
  if (e instanceof ApiError && e.status === 429) return tooManyAttemptsMessage(e.retryAfterSeconds, "Too many password attempts.");
  return errorMessage(e);
}

export function DataSettingsScreen() {
  return <SessionGate>{(me) => <DataSettings me={me} />}</SessionGate>;
}

function DataSettings({ me }: { me: Me }) {
  const [unauthorized, setUnauthorized] = useState(false);
  if (unauthorized) return <Navigate to="/login" replace />;
  return (
    <>
      <div className="stack" data-data-settings="">
        <PageHeader title="Data settings" />
        <ExportSection onUnauthorized={() => setUnauthorized(true)} />
        <DeleteSection onUnauthorized={() => setUnauthorized(true)} />
      </div>
    </>
  );
}

function ExportSection({ onUnauthorized }: { onUnauthorized: () => void }) {
  const titleId = useId();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const file = await api.account.exportData(password);
      downloadBlob(file.blob, file.filename);
      setDone(`Your export was saved as ${file.filename}.`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.code !== "reauth_failed") return onUnauthorized();
      setError(accountErrorMessage(e));
    } finally {
      // The password is never kept after an attempt, successful or not.
      setPassword("");
      setBusy(false);
    }
  }

  return (
    <section className="instrument panel-section stack" aria-labelledby={titleId} data-export-data="">
      <h2 id={titleId}>Export my data</h2>
      <p className="muted">
        Downloads one JSON file with the data this instance holds: connections, synced activity, identities, settings
        and saved Wrapped. It never contains passwords, sign-in sessions, passkeys or provider tokens.
      </p>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <div className="row-start">
          <button type="submit" className="btn" disabled={busy || password === ""}>{busy ? "Exporting..." : "Export my data"}</button>
        </div>
      </form>
      <ErrorText message={error} />
      <p role="status" className="muted">{done ?? ""}</p>
    </section>
  );
}

function DeleteSection({ onUnauthorized }: { onUnauthorized: () => void }) {
  const titleId = useId();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = phrase === DELETE_EVERYTHING_PHRASE;

  async function submit() {
    if (!confirmed) {
      setError(errorMessage(new ApiError(400, "confirm_required")));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.account.deleteEverything(password);
      const state: SetupNoticeState = { notice: res.backupsRemain ? BACKUPS_REMAIN_NOTICE : DELETED_NOTICE };
      navigate("/setup", { replace: true, state });
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.code !== "reauth_failed") return onUnauthorized();
      if (e instanceof ApiError && e.code === "wipe_incomplete") {
        // The data and the account are gone (setup starts over), but the erase is not finished: say so on /setup.
        const state: SetupNoticeState = { notice: WIPE_INCOMPLETE_NOTICE };
        navigate("/setup", { replace: true, state });
        return;
      }
      setError(accountErrorMessage(e));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  return (
    <section className="instrument panel-section stack" aria-labelledby={titleId} data-delete-everything="">
      <h2 id={titleId}>Delete everything</h2>
      <p>
        Deletes all data in this instance: your account, connections and their tokens, synced activity, identities,
        settings and every saved Wrapped. This cannot be undone. Afterwards the app starts again at setup.
      </p>
      <p className="muted">Backup files in your backup directory are not touched; delete them yourself if you want them gone too.</p>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <Field
          label={`Type ${DELETE_EVERYTHING_PHRASE} to confirm`}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          required
          value={phrase}
          onChange={(e) => setPhrase(e.target.value)}
        />
        <div className="row-start">
          <button type="submit" className="btn danger" disabled={busy || password === "" || !confirmed}>
            {busy ? "Deleting..." : "Delete everything"}
          </button>
        </div>
      </form>
      <ErrorText message={error} />
    </section>
  );
}
