import type { Page, Route } from "@playwright/test";
import type { LookupViewModel } from "@odw/reports";

// Synthetic Bitbucket own-token answers for spec 35 (P4). Everything here is made up (example-user / example-workspace).
// The e2e server runs with the public lookup and OAuth sign-in off, so the spec adds the page markers the server would
// add and answers /api/me and /api/auth itself: no request reaches a provider.

export const BB_PROVIDER = "bitbucket";
export const BB_PROVIDER_NAME = "Bitbucket";
export const BB_LOGIN = "example-user";
export const BB_YEAR = 2025;
/** The lanes the server lists on the lookup marker with Bitbucket on: never Bitbucket (it has no lookup by username). */
export const LOOKUP_LANES_WITH_BB_ON = ["github", "gitlab"] as const;

const months = [3, 9, 0, 12, 4, 7, 0, 2, 11, 5, 1, 6];

/** A repository-basis report as /api/me serves it for a Bitbucket own-token copy; `partial` cuts it at 20 of 25. */
export function bitbucketReport(over: { partial?: boolean } = {}): LookupViewModel {
  const partial = over.partial ?? false;
  const byMonth = months.map((count, i) => ({ month: `${BB_YEAR}-${String(i + 1).padStart(2, "0")}`, count }));
  const total = byMonth.reduce((a, m) => a + m.count, 0);
  return {
    version: 1,
    lane: "aggregate",
    account: { login: BB_LOGIN, profileUrl: "https://profiles.example.com/example-user" },
    providerName: BB_PROVIDER_NAME,
    year: BB_YEAR,
    period: { start: `${BB_YEAR}-01-01`, endExclusive: `${BB_YEAR + 1}-01-01`, complete: true } as LookupViewModel["period"],
    fetchedAt: "2026-06-01T10:00:00.000Z" as LookupViewModel["fetchedAt"],
    contributions: {
      total,
      label: "Commits",
      caveat: "Bitbucket has no contribution calendar; commits and pull requests are counted from your repositories.",
      activeDays: 31,
      longestStreak: 3,
      busiestDay: { date: `${BB_YEAR}-04-09`, count: 5 } as NonNullable<LookupViewModel["contributions"]["busiestDay"]>,
      byMonth,
      daily: [],
    },
    providerCounts: { commits: { value: total }, pullRequests: { value: 8 }, reviews: { value: 0 }, issues: { value: 0 } },
    privateContributions: null,
    topRepositories: {
      items: [
        { name: "example-workspace/alpha", commits: 40, language: null },
        { name: "example-workspace/beta", commits: 20, language: null },
      ],
      lowerBound: partial,
      repositoriesWithCommits: 2,
    },
    unavailable: ["commit_streaks", "lines_changed", "commit_times", "languages_by_size", "pull_request_lifetimes", "contribution_calendar", "reviews", "issues"],
    repoCoverage: {
      kind: "repos",
      partial,
      repositoriesRead: partial ? 20 : 2,
      repositoriesTotal: partial ? 25 : 2,
      commitsLowerBound: true,
      countLabels: { commits: ["commit", "commits"], pullRequests: ["pull request opened", "pull requests opened"] },
    },
  };
}

/** The sign-in marker the server adds with Bitbucket sign-in on (beside a GitHub button), claims on. */
export async function injectBitbucketSignInMarker(page: Page): Promise<void> {
  await page.route("**/api/setup/status", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ adminExists: true, setupComplete: true, keyBackupConfirmed: true, passkeyAvailable: false }),
    }),
  );
  await page.route(
    (url) => url.pathname === "/login" || url.pathname === "/me" || url.pathname.startsWith("/me/"),
    async (route: Route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const res = await route.fetch();
      const providers = JSON.stringify([
        { id: "github", name: "GitHub" },
        { id: BB_PROVIDER, name: BB_PROVIDER_NAME },
      ]).replace(/"/g, "&quot;");
      const meta = `<meta name="odw-sign-in" content="on" data-providers="${providers}" data-claims="on" />`;
      await route.fulfill({ response: res, body: (await res.text()).replace("</head>", `${meta}</head>`) });
    },
  );
}
