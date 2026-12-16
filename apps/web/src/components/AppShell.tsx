import type { ReactNode } from "react";
import { createContext, useContext } from "react";
import { Navigate } from "react-router";
import { api, ApiError, type Me } from "../api-client";
import { LoadingState } from "../ui/primitives";
import { readSignInMarker } from "../me/model";
import { useAsync } from "./useAsync";

/** The signed-in user, provided by the outermost SessionGate so nested gates do not fetch /api/me again. */
const SessionContext = createContext<Me | null>(null);

export function useSession(): Me | null {
  return useContext(SessionContext);
}

/**
 * Redirects to /setup or /login when needed, then renders `children(me)`. Inside another gate (the layout's), it
 * reuses that gate's `me` and renders at once. `loggedOut`, when given, is shown to a signed-out visitor in place of
 * the /login redirect (the hosted landing page on `/`); setup still comes first.
 */
export function SessionGate({ children, loggedOut }: { children: (me: Me) => ReactNode; loggedOut?: ReactNode }) {
  const outer = useContext(SessionContext);
  if (outer) return <>{children(outer)}</>;
  return <SessionLoader loggedOut={loggedOut}>{children}</SessionLoader>;
}

function SessionLoader({ children, loggedOut }: { children: (me: Me) => ReactNode; loggedOut?: ReactNode }) {
  const state = useAsync(async () => {
    const status = await api.setupStatus();
    if (!status.setupComplete) return { redirect: "/setup" as const };
    try {
      return { me: await api.me() };
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return { redirect: "/login" as const };
      // A signed-in public user (OAuth sign-in on) is not the owner: their home is /me, not the owner's screens.
      if (e instanceof ApiError && e.status === 403 && readSignInMarker().enabled) return { redirect: "/me" as const };
      throw e;
    }
  }, []);
  if (state.status === "loading") return <LoadingState />;
  if (state.status === "error") return <p role="alert" className="error">Could not load your session.</p>;
  if ("redirect" in state.value && state.value.redirect === "/login" && loggedOut !== undefined) return <>{loggedOut}</>;
  if ("redirect" in state.value) return <Navigate to={state.value.redirect} replace />;
  const me = state.value.me;
  return <SessionContext.Provider value={me}>{children(me)}</SessionContext.Provider>;
}

/**
 * @deprecated The shell (components/shell) now draws navigation, identity and Log out. Kept as a no-op so screens
 * that still render it keep compiling; remove it from a screen when that screen is restyled.
 */
export function AppHeader(_props: { me: Me }): null {
  return null;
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
