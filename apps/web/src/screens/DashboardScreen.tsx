import { Link, Navigate } from "react-router";
import { api, ApiError } from "../api-client";
import { AppHeader } from "../components/AppShell";
import { useAsync } from "../components/useAsync";
import { Card } from "../ui";

export function DashboardScreen() {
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
  const count = dash.connections.length;

  return (
    <div className="stack">
      <AppHeader me={me} />
      <h1>Open Developer Wrapped</h1>
      <Card>
        {count === 0 ? (
          <>
            <h2>No connections yet</h2>
            <p className="muted">Connect a code host to start building your year in review. Access is read-only, and source code is never downloaded.</p>
            <p><Link to="/connections" className="btn">Connect a code host</Link></p>
          </>
        ) : (
          <>
            <h2>{count === 1 ? "1 connection" : `${count} connections`}</h2>
            <p className="muted">Your year in review is built from the data these connections sync.</p>
            <p className="row-start">
              <Link to="/connections">Manage connections</Link>
              <Link to="/sync">Sync status</Link>
            </p>
          </>
        )}
      </Card>
    </div>
  );
}
