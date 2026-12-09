// Sign-in for public users (OAuth sign-in) and their claimed report (P2) in the browser: pure helpers. The server
// marks every page with `<meta name="odw-sign-in" content="on" data-providers='[{"id","name"}]' data-claims="on|off">`
// only when OAuth sign-in is configured; without the marker (the self-host default) the sign-in buttons and the
// /me and /u pages do not exist. The provider list comes from the server, never from this bundle.

export interface SignInProvider {
  id: string;
  name: string;
}

export interface SignInMarker {
  enabled: boolean;
  providers: SignInProvider[];
  /** Claimed reports (the public lookup is on too): /me shows the own report, /u/:slug serves published ones. */
  claims: boolean;
}

const OFF: SignInMarker = Object.freeze({ enabled: false, providers: [], claims: false }) as SignInMarker;
const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

function parseProviders(raw: string | null): SignInProvider[] {
  if (raw === null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.flatMap((p: unknown) => {
      if (typeof p !== "object" || p === null) return [];
      const { id, name } = p as { id?: unknown; name?: unknown };
      return typeof id === "string" && ID_PATTERN.test(id) && typeof name === "string" && name.trim() !== "" ? [{ id, name: name.slice(0, 64) }] : [];
    });
  } catch {
    return [];
  }
}

/** The marker as the page carries it; `doc` is injectable for tests. */
export function readSignInMarker(doc: Pick<Document, "querySelector"> | undefined = typeof document === "undefined" ? undefined : document): SignInMarker {
  const meta = doc?.querySelector('meta[name="odw-sign-in"]') ?? null;
  if (meta === null || meta.getAttribute("content") !== "on") return OFF;
  const providers = parseProviders(meta.getAttribute("data-providers"));
  if (providers.length === 0) return OFF;
  return { enabled: true, providers, claims: meta.getAttribute("data-claims") === "on" };
}

/**
 * `/login?error=<code>` after an OAuth round trip. A closed map: an unknown code gets the generic text, and the code
 * itself is never shown (it is attacker-controllable through the URL).
 */
const SETUP_PENDING_TEXT = "This instance is not set up yet. Try again once the administrator has finished setup.";

const SIGN_IN_ERRORS: Readonly<Record<string, string>> = Object.freeze({
  signup_disabled: "This instance does not accept new accounts right now. If you already have an account, sign in with the same provider account you used before.",
  // The server's code while setup is pending: the start answers 403 with it, the callback backstop redirects with it.
  OWNER_SETUP_PENDING: SETUP_PENDING_TEXT,
  access_denied: "Sign-in was cancelled at the provider. Nothing was shared and nothing was stored.",
  state_mismatch: "The sign-in took too long or was started in another tab. Start it again from this page.",
  state_not_found: "The sign-in took too long or was started in another tab. Start it again from this page.",
  invalid_state: "The sign-in took too long or was started in another tab. Start it again from this page.",
  please_restart_the_process: "The sign-in took too long or was started in another tab. Start it again from this page.",
});

export const SIGN_IN_ERROR_FALLBACK = "Sign-in did not complete. Start it again from this page.";

/** The message for a `?error=` code, or null when there is none. */
export function signInErrorText(code: string | null): string | null {
  if (code === null || code === "") return null;
  return Object.prototype.hasOwnProperty.call(SIGN_IN_ERRORS, code) ? (SIGN_IN_ERRORS[code] as string) : SIGN_IN_ERROR_FALLBACK;
}

/** The message when starting a provider sign-in fails: the setup text for `OWNER_SETUP_PENDING`, a generic one otherwise. */
export function signInStartErrorText(code: string | null): string {
  return code === "OWNER_SETUP_PENDING" ? SETUP_PENDING_TEXT : "Sign-in with this provider is not available right now. Try again in a moment.";
}

/** Same-origin relative paths only (`/me`, `/me/settings?reauth=1`); anything else falls back to `/me`. */
export function safeCallbackPath(raw: string): string {
  return /^\/(?!\/)[A-Za-z0-9/_?=&.-]*$/.test(raw) && !raw.includes("\\") ? raw : "/me";
}

/** The phrase a self-delete must carry (the server checks it again). */
export const SELF_DELETE_PHRASE = "DELETE MY ACCOUNT";

/** A published page address, as the server returns it: `/u/` and a 22-character slug. */
export function isUserPagePath(path: string): boolean {
  return /^\/u\/[A-Za-z0-9_-]{22}$/.test(path);
}
