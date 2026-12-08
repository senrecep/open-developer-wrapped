// First-party product analytics (plan §14). The server marks the page with `<meta name="odw-analytics" content="on">`
// only when ODW_ANALYTICS_SINK is not off; without the marker (the self-host default) `track` does nothing at all: no
// request, no timer, no storage. With it, one fixed event name (and, for outbound clicks, a coarse target) is posted
// to this server's `/_e`, which forwards it to the configured sink without the visitor's address or browser string.
// Browsers that send Do Not Track or Global Privacy Control send nothing.
//
// Wired today: login_start / login_done (LoginScreen), report_view (a Wrapped report) and share_click (image
// downloads on the share screen). Not yet built, so not yet sent: landing_view (the hosted landing page),
// lookup_submit (the public lookup form, ODW_PUBLIC_LOOKUP) and outbound_click (links to a provider, the docs or the
// repository). Those screens call `track("landing_view")`, `track("lookup_submit")` and
// `track("outbound_click", "docs" | "provider" | "repo")` when they land; the server already accepts them.

export type AnalyticsEventName = "landing_view" | "lookup_submit" | "report_view" | "share_click" | "login_start" | "login_done" | "outbound_click";
export type OutboundTarget = "provider" | "docs" | "repo";

/** The pieces of the browser `track` uses; injectable so tests run without a DOM. */
export interface AnalyticsEnv {
  /** Content of `<meta name="odw-analytics">`, or null when the page has none. */
  marker(): string | null;
  doNotTrack(): boolean;
  sendBeacon?: (url: string, data: Blob) => boolean;
  fetch?: (url: string, init: RequestInit) => Promise<unknown>;
}

export const BEACON_PATH = "/_e";

function browserEnv(): AnalyticsEnv {
  const nav = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { globalPrivacyControl?: boolean; msDoNotTrack?: string });
  const env: AnalyticsEnv = {
    marker: () => (typeof document === "undefined" ? null : document.querySelector('meta[name="odw-analytics"]')?.getAttribute("content") ?? null),
    doNotTrack: () => {
      if (nav === undefined) return true;
      const w = typeof window === "undefined" ? undefined : (window as Window & { doNotTrack?: string });
      return nav.globalPrivacyControl === true || nav.doNotTrack === "1" || nav.doNotTrack === "yes" || nav.msDoNotTrack === "1" || w?.doNotTrack === "1";
    },
  };
  if (nav !== undefined && typeof nav.sendBeacon === "function") env.sendBeacon = (url, data) => nav.sendBeacon(url, data);
  if (typeof fetch === "function") env.fetch = (url, init) => fetch(url, init);
  return env;
}

/** Whether an event may be sent: the page carries the marker and the browser has not opted out. */
export function analyticsEnabled(env: AnalyticsEnv): boolean {
  return env.marker() === "on" && !env.doNotTrack();
}

/**
 * Sends one event, best effort and fire-and-forget: `navigator.sendBeacon` (survives navigation), falling back to a
 * `keepalive` fetch when the beacon is unavailable or refused. The body is `text/plain` so the browser sends it
 * without a preflight; it never carries a URL, user data or identifier. Never throws.
 */
export function track(name: AnalyticsEventName, target?: OutboundTarget, env: AnalyticsEnv = browserEnv()): void {
  try {
    if (!analyticsEnabled(env)) return;
    const body = JSON.stringify(name === "outbound_click" && target !== undefined ? { e: name, t: target } : { e: name });
    if (env.sendBeacon?.(BEACON_PATH, new Blob([body], { type: "text/plain;charset=UTF-8" })) === true) return;
    void env
      .fetch?.(BEACON_PATH, { method: "POST", body, keepalive: true, credentials: "omit", headers: { "content-type": "text/plain;charset=UTF-8" } })
      ?.catch(() => undefined);
  } catch {
    // Analytics never breaks the page.
  }
}
