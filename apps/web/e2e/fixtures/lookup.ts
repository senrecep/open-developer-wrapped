import type { Page, Route } from "@playwright/test";
import type { LookupViewModel } from "@odw/reports";

// Synthetic public lookup answers for spec 32. Everything here is made up (octocat / example-org). The e2e server runs
// with ODW_PUBLIC_LOOKUP off, so the spec adds the page marker the server would add and answers /api/lookup itself.

export const LOOKUP_PROVIDER = "github";
export const LOOKUP_LOGIN = "octocat";
export const LOOKUP_YEAR = 2025;
export const LOOKUP_SITE_KEY = "1x00000000000000000000AA";
export const DUMMY_TURNSTILE_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

const months = [12, 30, 8, 0, 41, 17, 9, 22, 5, 14, 3, 19];

export const LOOKUP_REPORT: LookupViewModel = {
  version: 1,
  lane: "aggregate",
  account: { login: LOOKUP_LOGIN, profileUrl: "https://profiles.example.com/octocat" },
  providerName: "GitHub",
  year: LOOKUP_YEAR,
  period: { start: "2025-01-01", endExclusive: "2026-01-01", complete: true } as LookupViewModel["period"],
  fetchedAt: "2026-06-01T10:00:00.000Z" as LookupViewModel["fetchedAt"],
  contributions: {
    total: months.reduce((a, b) => a + b, 0),
    label: "Contributions",
    caveat: "Contributions are the provider's public calendar count, not commits.",
    activeDays: 87,
    longestStreak: 6,
    busiestDay: { date: "2025-05-14", count: 11 } as NonNullable<LookupViewModel["contributions"]["busiestDay"]>,
    byMonth: months.map((count, i) => ({ month: `2025-${String(i + 1).padStart(2, "0")}`, count })),
    daily: [],
  },
  providerCounts: { commits: { value: 132 }, pullRequests: { value: 14 }, reviews: { value: 0 }, issues: { value: 3 } },
  privateContributions: 25,
  topRepositories: {
    items: [
      { name: "octocat/hello-world", commits: 61, language: "TypeScript" },
      { name: "example-org/sample-app", commits: 40, language: null },
    ],
    lowerBound: true,
    repositoriesWithCommits: 7,
  },
  unavailable: ["commit_streaks", "lines_changed", "commit_times", "languages_by_size", "pull_request_lifetimes"],
};

const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/**
 * Serves the app's HTML for /lookup paths with the marker the server adds when ODW_PUBLIC_LOOKUP is on (and, with a
 * site key, the Content-Security-Policy that allows the Turnstile origin), plus the analytics marker when asked.
 */
export async function injectLookupMarker(
  page: Page,
  opts: {
    siteKey?: string;
    analytics?: boolean;
    /** ODW_OPERATOR_CONTACT as the server puts it on the marker (erasure page). */
    operatorContact?: { kind: "email" | "url"; value: string };
    /** ODW_PRIVACY_URL. */
    privacyUrl?: string;
    /** Adds the sign-in marker (GitHub sign-in, claims on) too. */
    signIn?: boolean;
  } = {},
): Promise<void> {
  await page.route(
    (url) => url.pathname === "/" || url.pathname === "/lookup" || url.pathname.startsWith("/lookup/") || url.pathname === "/privacy/erasure",
    async (route: Route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const res = await route.fetch();
      const key = opts.siteKey === undefined ? "" : ` data-turnstile-sitekey="${opts.siteKey}"`;
      const analytics = opts.analytics === true ? '<meta name="odw-analytics" content="on" />' : "";
      const attr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      const contact = opts.operatorContact === undefined ? "" : ` data-operator-contact="${attr(JSON.stringify(opts.operatorContact))}"`;
      const policy = opts.privacyUrl === undefined ? "" : ` data-privacy-url="${attr(opts.privacyUrl)}"`;
      const signIn =
        opts.signIn === true ? `<meta name="odw-sign-in" content="on" data-providers="${attr(JSON.stringify([{ id: "github", name: "GitHub" }]))}" data-claims="on" />` : "";
      const body = (await res.text()).replace("</head>", `<meta name="odw-lookup" content="on"${key}${contact}${policy} />${analytics}${signIn}</head>`);
      const headers: Record<string, string> = { ...res.headers(), "x-robots-tag": "noindex" };
      const csp = headers["content-security-policy"];
      if (opts.siteKey !== undefined && csp !== undefined) {
        headers["content-security-policy"] = csp
          .replace("script-src 'self'", `script-src 'self' ${TURNSTILE_ORIGIN}`)
          .replace("object-src 'none'", `frame-src ${TURNSTILE_ORIGIN}; object-src 'none'`);
      }
      await route.fulfill({ response: res, body, headers });
    },
  );
}

/** A stand-in for the Turnstile script: renders a label and hands out the dummy token. Nothing leaves the machine. */
export async function fakeTurnstile(page: Page): Promise<{ renders: () => number }> {
  let served = 0;
  await page.route(`${TURNSTILE_ORIGIN}/**`, (route) => {
    served += 1;
    return route.fulfill({
      contentType: "text/javascript",
      body: `window.turnstile = {
        render(el, o) { el.textContent = "Bot check (test)"; setTimeout(() => o.callback(${JSON.stringify(DUMMY_TURNSTILE_TOKEN)}), 50); return "w1"; },
        reset(id) {},
        remove(id) {},
      };`,
    });
  });
  return { renders: () => served };
}
