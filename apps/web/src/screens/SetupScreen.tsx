import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { api, authClient, errorMessage, SIGN_IN_UNREACHABLE, signInErrorMessage, type KeyInfo } from "../api-client";
import { ErrorText, Field, onSubmit } from "../ui";

type Step = "loading" | "admin" | "signin" | "key" | "timezone" | "done" | "finished";

/** One-time notice passed in the location state (Delete everything lands here with it). */
function noticeOf(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("notice" in state)) return null;
  const notice = (state as { notice: unknown }).notice;
  return typeof notice === "string" && notice !== "" ? notice : null;
}

export function SetupScreen() {
  const notice = noticeOf(useLocation().state);
  const [step, setStep] = useState<Step>("loading");
  const [error, setError] = useState<string | null>(null);

  const resolve = useCallback(async () => {
    try {
      const status = await api.setupStatus();
      if (status.setupComplete) return setStep("finished");
      if (!status.adminExists) return setStep("admin");
      const session = await authClient.getSession();
      if (!session.data) return setStep("signin");
      setStep(status.keyBackupConfirmed ? "timezone" : "key");
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => { void resolve(); }, [resolve]);

  if (step === "finished") return <Navigate to="/" replace />;
  return (
    <div className="stack">
      <h1>Set up Open Developer Wrapped</h1>
      {notice && <p className="banner warning" role="status" data-setup-notice="">{notice}</p>}
      <ErrorText message={error} />
      {step === "loading" && !error && <p role="status">Loading...</p>}
      {step === "admin" && <AdminStep onDone={resolve} onSignInFailed={setError} />}
      {step === "signin" && <SignInStep onDone={async () => { setError(null); await resolve(); }} />}
      {step === "key" && <KeyStep onDone={resolve} />}
      {step === "timezone" && <TimezoneStep onDone={() => setStep("done")} />}
      {step === "done" && (
        <section className="stack auth-step">
          <h2>Setup complete</h2>
          <p>Your instance is ready.</p>
          <Link to="/">Go to dashboard</Link>
        </section>
      )}
    </div>
  );
}

function AdminStep({ onDone, onSignInFailed }: { onDone: () => Promise<void>; onSignInFailed: (message: string) => void }) {
  const [setupToken, setToken] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.createAdmin({ setupToken, name, email, password });
      // The admin exists now either way; on a failed or unreachable sign-in the wizard moves on to its sign-in step
      // instead of offering to create the admin again (WP-2).
      try {
        const res = await authClient.signIn.email({ email, password });
        if (res.error) onSignInFailed(signInErrorMessage(res.error, "The admin account was created, but signing in failed. Sign in below."));
      } catch {
        onSignInFailed(`The admin account was created, but signing in failed. ${SIGN_IN_UNREACHABLE} Sign in below.`);
      }
      await onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="stack auth-step">
      <h2>Create the admin account</h2>
      <p className="muted">The setup token is in the <code>setup-token</code> file inside the server data directory.</p>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <Field label="Setup token" autoComplete="off" required value={setupToken} onChange={(e) => setToken(e.target.value)} />
        <Field label="Name" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />
        <Field label="Email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Field label="Password" type="password" autoComplete="new-password" minLength={12} required value={password} onChange={(e) => setPassword(e.target.value)} />
        <ErrorText message={error} />
        <button type="submit" className="btn" disabled={busy}>Create admin</button>
      </form>
    </section>
  );
}

function SignInStep({ onDone }: { onDone: () => Promise<void> }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    setError(null);
    let signedIn = false;
    try {
      const res = await authClient.signIn.email({ email, password });
      if (res.error) setError(signInErrorMessage(res.error, "Invalid email or password."));
      else signedIn = true;
    } catch {
      setError(SIGN_IN_UNREACHABLE);
    } finally {
      setBusy(false);
    }
    if (signedIn) await onDone();
  }

  return (
    <section className="stack auth-step">
      <h2>Sign in to continue setup</h2>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <Field label="Email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <ErrorText message={error} />
        <button type="submit" className="btn" disabled={busy}>Sign in</button>
      </form>
    </section>
  );
}

function KeyStep({ onDone }: { onDone: () => Promise<void> }) {
  const [info, setInfo] = useState<KeyInfo | null>(null);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.keyInfo().then(setInfo, (e: unknown) => setError(errorMessage(e)));
  }, []);

  async function confirm() {
    setError(null);
    try {
      await api.confirmBackup();
      await onDone();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <section className="stack auth-step">
      <h2>Back up your encryption key</h2>
      <p>Stored credentials are encrypted with a master key. Without it a restored database cannot be decrypted. Copy the key to a safe place that is separate from the database backups.</p>
      {info && (
        <dl>
          <dt>Key ID</dt>
          <dd><code className="block">{info.keyId}</code></dd>
          <dt>Source</dt>
          <dd>{info.source === "file" ? "Key file" : "Environment variable"}</dd>
          {info.path && (<><dt>Path</dt><dd><code className="block">{info.path}</code></dd></>)}
        </dl>
      )}
      <ErrorText message={error} />
      <form className="stack" onSubmit={onSubmit(confirm)}>
        <label>
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> I have backed up the encryption key
        </label>
        <button type="submit" className="btn" disabled={!checked || !info}>Confirm backup</button>
      </form>
    </section>
  );
}

function detectTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function TimezoneStep({ onDone }: { onDone: () => void }) {
  const detected = detectTimezone();
  const zones = Intl.supportedValuesOf("timeZone");
  const options = zones.includes(detected) ? zones : [detected, ...zones];
  const [tz, setTz] = useState(detected);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    try {
      await api.completeSetup(tz);
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <section className="stack auth-step">
      <h2>Choose your timezone</h2>
      <p className="muted">Used to decide which calendar day your activity belongs to.</p>
      <form className="stack" onSubmit={onSubmit(submit)}>
        <div className="field">
          <label htmlFor="tz">Timezone</label>
          <select id="tz" value={tz} onChange={(e) => setTz(e.target.value)}>
            {options.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </div>
        <ErrorText message={error} />
        <button type="submit" className="btn">Finish setup</button>
      </form>
    </section>
  );
}
