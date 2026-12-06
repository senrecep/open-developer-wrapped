import type { ReactNode } from "react";
import { Navigate, NavLink, useNavigate } from "react-router";
import { api, ApiError, authClient, type Me } from "../api-client";
import { useAsync } from "./useAsync";

/** Redirects to /setup or /login when needed, then renders `children(me)`. */
export function SessionGate({ children }: { children: (me: Me) => ReactNode }) {
  const state = useAsync(async () => {
    const status = await api.setupStatus();
    if (!status.setupComplete) return { redirect: "/setup" as const };
    try {
      return { me: await api.me() };
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return { redirect: "/login" as const };
      throw e;
    }
  }, []);
  if (state.status === "loading") return <p role="status">Loading...</p>;
  if (state.status === "error") return <p role="alert" className="error">Could not load your session.</p>;
  if ("redirect" in state.value) return <Navigate to={state.value.redirect} replace />;
  return <>{children(state.value.me)}</>;
}

/** Top bar shared by the signed-in screens: main navigation, the signed-in email and Log out. */
export function AppHeader({ me }: { me: Me }) {
  const navigate = useNavigate();
  async function logout() {
    await authClient.signOut();
    navigate("/login", { replace: true });
  }
  return (
    <header className="row topbar">
      <nav aria-label="Main" className="nav">
        <NavLink to="/" end>Dashboard</NavLink>
        <NavLink to="/connections">Connections</NavLink>
        <NavLink to="/sync">Sync</NavLink>
        <NavLink to="/repos">Repositories</NavLink>
        <NavLink to="/identity">Identity</NavLink>
        <NavLink to="/wrapped">Wrapped</NavLink>
        <NavLink to="/about-data">About data</NavLink>
        <NavLink to="/settings/data">Data settings</NavLink>
        <NavLink to="/settings/security">Security</NavLink>
      </nav>
      <div className="row">
        <span className="muted">{me.user.email}</span>
        <button type="button" className="btn secondary" onClick={() => void logout()}>Log out</button>
      </div>
    </header>
  );
}

/** True when a request failed because the session ended; screens send the user back to /login. */
export function isUnauthorized(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}

/** Only http(s) URLs from the API become links (never `javascript:` or other schemes). */
export function safeExternalUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
