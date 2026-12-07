import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Navigate } from "react-router";
import { api, ApiError, errorMessage, tooManyAttemptsMessage, type AccountSecurity, type Me, type PasskeySummary } from "../api-client";
import { ceremonyErrorMessage, createPasskey, passkeysSupported, type RegistrationResponseJSON } from "../account/webauthn";
import { SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { formatDate } from "../components/time";
import { ErrorText, Field, onSubmit } from "../ui";

// /settings/security: passkeys, password and other sessions. Every change asks for the current password in the same
// request; the server checks it against the sign-in throttle (shared counters, 429 with Retry-After). Adding a passkey
// is two requests: the password unlocks a single-use, five-minute confirmation that the browser ceremony then uses.

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSKEY_NAME_MAX_LENGTH = 64;

/** Message for a failed account request; `null` when the session itself ended (the caller goes to /login). */
function accountError(e: unknown): string | null {
  if (e instanceof ApiError && e.status === 401 && e.code !== "reauth_failed") return null;
  if (e instanceof ApiError && e.status === 429) return tooManyAttemptsMessage(e.retryAfterSeconds, "Too many password attempts.");
  if (e instanceof ApiError && e.code === "validation") return `The new password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`;
  return errorMessage(e);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function SecuritySettingsScreen() {
  return <SessionGate>{(me) => <SecuritySettings me={me} />}</SessionGate>;
}

function SecuritySettings({ me }: { me: Me }) {
  const [unauthorized, setUnauthorized] = useState(false);
  const [security, setSecurity] = useState<AccountSecurity | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fail = useCallback((e: unknown): string | null => {
    const message = accountError(e);
    if (message === null) setUnauthorized(true);
    return message;
  }, []);

  const reload = useCallback(async () => {
    try {
      setSecurity(await api.account.security());
      setLoadError(null);
    } catch (e) {
      const message = fail(e);
      if (message !== null) setLoadError("Could not load your security settings. Reload the page to try again.");
    }
  }, [fail]);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (unauthorized) return <Navigate to="/login" replace />;
  return (
    <>
      <div className="stack" data-security-settings="">
        <PageHeader title="Security" />
        {loadError ? <p role="alert" className="error">{loadError}</p> : null}
        {security === null && loadError === null ? <p role="status">Loading...</p> : null}
        {security !== null ? (
          <>
            <PasskeysSection passkeys={security.passkeys} fail={fail} reload={reload} />
            <PasswordSection fail={fail} reload={reload} />
            <SessionsSection otherSessions={security.otherSessions} fail={fail} reload={reload} />
          </>
        ) : null}
      </div>
    </>
  );
}

interface SectionProps {
  fail: (e: unknown) => string | null;
  reload: () => Promise<void>;
}

function PasskeysSection({ passkeys, fail, reload }: SectionProps & { passkeys: PasskeySummary[] }) {
  const titleId = useId();
  const listId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [removing, setRemoving] = useState<PasskeySummary | null>(null);
  const supported = passkeysSupported();

  async function add() {
    setBusy(true);
    setError(null);
    setDone(null);
    const typedPassword = password;
    // The password is never kept after an attempt, successful or not.
    setPassword("");
    try {
      const { options, stepUpToken } = await api.account.passkeyOptions(typedPassword);
      let response: RegistrationResponseJSON;
      try {
        response = await createPasskey(options);
      } catch (e) {
        setError(ceremonyErrorMessage(e));
        return;
      }
      const { passkey } = await api.account.registerPasskey({ stepUpToken, name: name.trim(), response });
      setName("");
      setDone(`Passkey "${passkey.name}" was added. You can now sign in with it.`);
      await reload();
    } catch (e) {
      const message = fail(e);
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="instrument panel-section stack" aria-labelledby={titleId} data-passkeys="">
      <h2 id={titleId} ref={headingRef} tabIndex={-1}>Passkeys</h2>
      <p className="muted">
        A passkey lets you sign in with this device's screen lock or a security key instead of your password. The sign-in
        page offers passkey sign-in once at least one is added.
      </p>
      {passkeys.length === 0 ? (
        <p>No passkeys yet.</p>
      ) : (
        <ul className="stack" id={listId} aria-label="Your passkeys">
          {passkeys.map((p) => (
            <li key={p.id} className="row">
              <span>
                <strong>{p.name}</strong>
                {p.createdAt ? <span className="muted"> added {formatDate(p.createdAt)}</span> : null}
              </span>
              <button
                type="button"
                className="btn secondary"
                ref={(el) => {
                  if (el) removeButtons.current.set(p.id, el);
                  else removeButtons.current.delete(p.id);
                }}
                onClick={() => setRemoving(p)}
                aria-label={`Remove passkey ${p.name}`}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {removing ? (
        <RemovePasskeyForm
          passkey={removing}
          fail={fail}
          onCancel={() => {
            // The form (and the focus inside it) goes away: return focus to the passkey's own Remove button.
            removeButtons.current.get(removing.id)?.focus();
            setRemoving(null);
          }}
          onRemoved={async (removed) => {
            // The passkey's row goes away too, so focus moves to the section heading.
            headingRef.current?.focus();
            setRemoving(null);
            setError(null);
            setDone(`Passkey "${removed.name}" was removed.`);
            await reload();
          }}
        />
      ) : null}
      {supported ? (
        <form className="stack" onSubmit={onSubmit(add)} aria-label="Add a passkey">
          <h3>Add a passkey</h3>
          <Field
            label="Passkey name (optional)"
            autoComplete="off"
            maxLength={PASSKEY_NAME_MAX_LENGTH}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Field label="Current password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <div className="row-start">
            <button type="submit" className="btn" disabled={busy || password === ""}>{busy ? "Adding..." : "Add a passkey"}</button>
          </div>
        </form>
      ) : (
        <p className="muted">This browser cannot create passkeys.</p>
      )}
      <ErrorText message={error} />
      <p role="status" className="muted">{done ?? ""}</p>
    </section>
  );
}

function RemovePasskeyForm({
  passkey,
  fail,
  onCancel,
  onRemoved,
}: {
  passkey: PasskeySummary;
  fail: (e: unknown) => string | null;
  onCancel: () => void;
  onRemoved: (p: PasskeySummary) => Promise<void>;
}) {
  const titleId = useId();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    const typedPassword = password;
    setPassword("");
    try {
      await api.account.deletePasskey(passkey.id, typedPassword);
      await onRemoved(passkey);
    } catch (e) {
      const message = fail(e);
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={onSubmit(submit)} aria-labelledby={titleId} data-remove-passkey="">
      <h3 id={titleId}>Remove passkey "{passkey.name}"</h3>
      <p className="muted">You can no longer sign in with it. Remove it from the device or password manager as well.</p>
      <Field label="Current password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      <div className="row-start">
        <button type="submit" className="btn danger" disabled={busy || password === ""}>{busy ? "Removing..." : "Remove passkey"}</button>
        <button type="button" className="btn secondary" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      <ErrorText message={error} />
    </form>
  );
}

function PasswordSection({ fail, reload }: SectionProps) {
  const titleId = useId();
  const hintId = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function submit() {
    setError(null);
    setDone(null);
    // Checked here rather than with `minLength`, so the rule is announced in the section's own alert.
    if (next.length < PASSWORD_MIN_LENGTH || next.length > PASSWORD_MAX_LENGTH) {
      setError(`The new password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`);
      return;
    }
    if (next !== confirm) {
      setError("The new passwords do not match.");
      return;
    }
    setBusy(true);
    const typedCurrent = current;
    const typedNext = next;
    setCurrent("");
    setNext("");
    setConfirm("");
    try {
      await api.account.changePassword(typedCurrent, typedNext);
      setDone("Your password was changed. Every other session was signed out.");
      await reload();
    } catch (e) {
      const message = fail(e);
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="instrument panel-section stack" aria-labelledby={titleId} data-change-password="">
      <h2 id={titleId}>Change password</h2>
      <p className="muted" id={hintId}>
        {PASSWORD_MIN_LENGTH} to {PASSWORD_MAX_LENGTH} characters. Changing it signs out every other browser and device; this one
        stays signed in.
      </p>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <Field label="Current password" type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
        <Field
          label="New password"
          type="password"
          autoComplete="new-password"
          required
          maxLength={PASSWORD_MAX_LENGTH}
          aria-describedby={hintId}
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
        <Field
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          required
          maxLength={PASSWORD_MAX_LENGTH}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
        <div className="row-start">
          <button type="submit" className="btn" disabled={busy || current === "" || next === "" || confirm === ""}>
            {busy ? "Changing..." : "Change password"}
          </button>
        </div>
      </form>
      <ErrorText message={error} />
      <p role="status" className="muted">{done ?? ""}</p>
    </section>
  );
}

function SessionsSection({ otherSessions, fail, reload }: SectionProps & { otherSessions: number }) {
  const titleId = useId();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    setDone(null);
    const typedPassword = password;
    setPassword("");
    try {
      const { revoked } = await api.account.revokeOtherSessions(typedPassword);
      setDone(revoked === 0 ? "No other session was signed in." : `Signed out ${plural(revoked, "other session", "other sessions")}.`);
      await reload();
    } catch (e) {
      const message = fail(e);
      if (message !== null) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="instrument panel-section stack" aria-labelledby={titleId} data-other-sessions="">
      <h2 id={titleId}>Other sessions</h2>
      <p data-other-session-count="">
        {otherSessions === 0
          ? "Only this browser is signed in."
          : `${plural(otherSessions, "other session is", "other sessions are")} signed in besides this browser.`}
      </p>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <Field label="Current password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <div className="row-start">
          <button type="submit" className="btn" disabled={busy || password === ""}>{busy ? "Signing out..." : "Sign out other sessions"}</button>
        </div>
      </form>
      <ErrorText message={error} />
      <p role="status" className="muted">{done ?? ""}</p>
    </section>
  );
}
