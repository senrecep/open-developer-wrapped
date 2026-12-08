import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { track } from "../analytics";
import { api, authClient, SIGN_IN_UNREACHABLE, signInErrorMessage } from "../api-client";
import { useAsync } from "../components/useAsync";
import { ErrorText, Field, onSubmit } from "../ui";

export function LoginScreen() {
  const navigate = useNavigate();
  const status = useAsync(() => api.setupStatus(), []);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
