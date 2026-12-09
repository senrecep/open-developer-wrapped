import { useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { track } from "../analytics";
import { api, ApiError, authClient, SIGN_IN_UNREACHABLE, signInErrorMessage } from "../api-client";
import { useAsync } from "../components/useAsync";
import { startSocialSignIn } from "../me/api";
import { readSignInMarker, safeCallbackPath, signInErrorText, signInStartErrorText } from "../me/model";
import { ErrorText, Field, onSubmit } from "../ui";

export function LoginScreen() {
  const navigate = useNavigate();
  const status = useAsync(() => api.setupStatus(), []);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // OAuth sign-in (the server's odw-sign-in marker lists the configured providers; absent, nothing below renders).
  const [params] = useSearchParams();
  const signInMarker = readSignInMarker();
  const oauthError = signInMarker.enabled ? signInErrorText(params.get("error")) : null;

  if (status.status === "ok" && !status.value.setupComplete) return <Navigate to="/setup" replace />;
  // Offered only once a passkey is enrolled (GET /api/setup/status says so; a one-bit disclosure, docs/security.md).
  const passkeyAvailable = status.status === "ok" && status.value.passkeyAvailable === true;

  async function signIn() {
    setBusy(true);
    setError(null);
    track("login_start");
    try {
      const res = await authClient.signIn.email({ email, password });
      if (res.error) setError(signInErrorMessage(res.error, "Invalid email or password."));
      else {
        track("login_done");
        navigate("/", { replace: true });
      }
    } catch {
      // A network failure rejects instead of answering: never leave the buttons disabled without a message.
      setError(SIGN_IN_UNREACHABLE);
    } finally {
      setBusy(false);
    }
  }

  async function social(provider: string) {
    setBusy(true);
    setError(null);
    track("login_start");
    try {
      await startSocialSignIn(provider, safeCallbackPath(params.get("next") ?? "/me"));
    } catch (e) {
      setError(signInStartErrorText(e instanceof ApiError ? e.code : null));
      setBusy(false);
    }
  }

  async function passkey() {
    setBusy(true);
    setError(null);
    track("login_start");
    try {
      const res = await authClient.signIn.passkey();
      if (res?.error) setError(signInErrorMessage(res.error, "Passkey sign-in failed."));
      else {
        track("login_done");
        navigate("/", { replace: true });
      }
    } catch {
      setError("Passkey sign-in was cancelled or is not supported.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <h1>Log in</h1>
      {oauthError !== null && (
        <p role="alert" className="error" data-sign-in-error="">
          {oauthError}
        </p>
      )}
      {signInMarker.enabled && (
        <section className="stack auth-step" aria-label="Sign in with a provider account">
          {signInMarker.providers.map((p) => (
            <button key={p.id} type="button" className="btn" disabled={busy} onClick={() => void social(p.id)}>
              Sign in with {p.name}
            </button>
          ))}
          <p className="muted">Read-only: this instance can read your public profile, never write to your account.</p>
        </section>
      )}
      <section className="stack auth-step">
        <form className="stack" onSubmit={onSubmit(signIn)}>
          <Field label="Email" type="email" autoComplete="username webauthn" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <Field label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <ErrorText message={error} />
          <button type="submit" className="btn" disabled={busy}>Sign in</button>
        </form>
        {passkeyAvailable ? (
          <button type="button" className="btn secondary" disabled={busy} onClick={() => void passkey()}>Sign in with a passkey</button>
        ) : null}
      </section>
    </div>
  );
}
