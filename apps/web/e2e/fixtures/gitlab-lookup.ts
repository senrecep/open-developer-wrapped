import type { Page, Route } from "@playwright/test";
import type { LookupViewModel } from "@odw/reports";

// Synthetic GitLab lookup answers for spec 34 (P3). Everything here is made up (octocat / example-user). The e2e server
// runs with the public lookup and OAuth sign-in off, so the spec adds the page markers the server would add and answers
// /api/lookup and /api/auth itself: no request reaches a provider.

export const GL_PROVIDER = "gitlab";
export const GL_PROVIDER_NAME = "GitLab";
/** The lanes the server lists on the lookup marker when ODW_GITLAB_LOOKUP=on (the default lane first). */
export const GL_LANES = ["github", "gitlab"] as const;
export const GL_LOGIN = "example.user";
export const GL_YEAR = 2025;
export const GL_RETENTION = "GitLab event retention";

const months = [12, 30, 8, 0, 41, 17, 9, 22, 5, 14, 3, 19];

type Basis = NonNullable<LookupViewModel["basis"]>;

/** An events-basis report as the server serves it for a GitLab lookup; `basis` overrides the partial/coverage/noData flags. */
export function gitlabReport(over: { year?: number; basis?: { partial?: boolean; coverageStart?: string | null; noData?: boolean } } = {}): LookupViewModel {
  const year = over.year ?? GL_YEAR;
  const noData = over.basis?.noData === true;
  const byMonth = noData ? [] : months.map((count, i) => ({ month: `${year}-${String(i + 1).padStart(2, "0")}`, count }));
  return {
    version: 1,
    lane: "aggregate",
    account: { login: GL_LOGIN, profileUrl: "https://profiles.example.com/example.user" },
    providerName: GL_PROVIDER_NAME,
    year,
    period: { start: `${year}-01-01`, endExclusive: `${year + 1}-01-01`, complete: true } as LookupViewModel["period"],
    fetchedAt: "2026-06-01T10:00:00.000Z" as LookupViewModel["fetchedAt"],
    contributions: {
      total: byMonth.reduce((a, m) => a + m.count, 0),
      label: "Public events",
      caveat: "Counted from the public event feed (pushes, merge requests, issues, comments and more), not commits; approximate.",
      activeDays: noData ? 0 : 64,
      longestStreak: noData ? 0 : 4,
      busiestDay: noData ? null : ({ date: `${year}-05-14`, count: 9 } as NonNullable<LookupViewModel["contributions"]["busiestDay"]>),
      byMonth,
      daily: [],
    },
    providerCounts: noData
      ? { commits: { value: 0 }, pullRequests: { value: 0 }, reviews: { value: 0 }, issues: { value: 0 } }
      : { commits: { value: 96 }, pullRequests: { value: 11 }, reviews: { value: 0 }, issues: { value: 4 } },
    privateContributions: null,
    topRepositories: { items: [], lowerBound: false, repositoriesWithCommits: noData ? 0 : 5 },
    unavailable: ["commit_streaks", "lines_changed", "commit_times", "languages_by_size", "pull_request_lifetimes", "private_contributions", "top_repositories"],
    basis: {
      kind: "events",
      approximate: true,
      partial: over.basis?.partial ?? false,
      coverageStart: (over.basis?.coverageStart ?? null) as Basis["coverageStart"],
      noData,
      retentionLabel: GL_RETENTION,
      countLabels: {
        commits: ["pushed commit", "pushed commits"],
        pullRequests: ["merge request opened", "merge requests opened"],
        reviews: ["approval", "approvals"],
        issues: ["issue opened", "issues opened"],
      },
    },
  };
}

/**
 * Serves the app's HTML for /lookup paths with the lookup marker the server adds (no bot check), listing `lanes` in
 * `data-providers` when given, exactly as the server escapes it.
 */
export async function injectLanesMarker(page: Page, lanes?: readonly string[]): Promise<void> {
  await page.route(
    (url) => url.pathname === "/lookup" || url.pathname.startsWith("/lookup/"),
    async (route: Route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      // The e2e server runs with the lookup off, where a dotted login (example.user) looks like a missing file; with the
      // lookup on the server serves the page for it (spa-lookup-paths.test.ts), so fetch the page as /lookup.
      const res = await route.fetch({ url: new URL("/lookup", route.request().url()).toString() });
      const attr = lanes === undefined ? "" : ` data-providers="${JSON.stringify(lanes).replace(/"/g, "&quot;")}"`;
      const body = (await res.text()).replace("</head>", `<meta name="odw-lookup" content="on"${attr} />\n</head>`);
      await route.fulfill({ response: res, body, headers: { ...res.headers(), "x-robots-tag": "noindex" } });
    },
  );
}

/** The sign-in marker the server adds when GitLab sign-in is configured (id and display name from the provider registry). */
export async function injectGitlabSignInMarker(page: Page): Promise<void> {
  await page.route("**/api/setup/status", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ adminExists: true, setupComplete: true, keyBackupConfirmed: true, passkeyAvailable: false }),
    }),
  );
  await page.route(
    (url) => url.pathname === "/login" || url.pathname === "/me",
    async (route: Route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const res = await route.fetch();
      const providers = JSON.stringify([{ id: GL_PROVIDER, name: GL_PROVIDER_NAME }]).replace(/"/g, "&quot;");
      const meta = `<meta name="odw-sign-in" content="on" data-providers="${providers}" data-claims="on" />`;
      await route.fulfill({ response: res, body: (await res.text()).replace("</head>", `${meta}</head>`) });
    },
  );
}
