import { Navigate, useNavigate } from "react-router";
import { api, ApiError, authClient } from "../api-client";
import { useAsync } from "../components/useAsync";
import { Card } from "../ui";

export function DashboardScreen() {
  const navigate = useNavigate();
  const state = useAsync(async () => {
    const status = await api.setupStatus();
    if (!status.setupComplete) return { redirect: "/setup" as const };
    try {
      const [me, dash] = await Promise.all([api.me(), api.dashboard()]);
      return { me, dash };
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return { redirect: "/login" as const };
      throw e;
    }
  }, []);

  if (state.status === "loading") return <p role="status">Loading...</p>;
  if (state.status === "error") return <p role="alert" className="error">Could not load the dashboard.</p>;
  if ("redirect" in state.value) return <Navigate to={state.value.redirect} replace />;
  const { me, dash } = state.value;

  async function logout() {
    await authClient.signOut();
    navigate("/login", { replace: true });
  }

  return (
    <div className="stack">
      <header className="row">
        <h1>Open Developer Wrapped</h1>
        <div className="row">
          <span className="muted">{me.user.email}</span>
          <button type="button" className="btn secondary" onClick={() => void logout()}>Log out</button>
        </div>
      </header>
      <Card>
        <h2>No connections yet</h2>
        {dash.connections.length === 0 && (
          <p className="muted">Connect a code host to start building your year in review. Connections will be available in a later release.</p>
        )}
      </Card>
    </div>
  );
}
