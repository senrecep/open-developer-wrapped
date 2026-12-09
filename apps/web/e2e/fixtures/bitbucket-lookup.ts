import type { Page, Route } from "@playwright/test";
import type { LookupViewModel } from "@odw/reports";
import { readFixture } from "../mock-api";

// Synthetic Bitbucket own-token answers for spec 35 (P4). Everything here is made up (example-user / example-workspace).
// The e2e server runs with the public lookup and OAuth sign-in off, so the spec adds the page markers the server would
// add and answers /api/me and /api/auth itself: no request reaches a provider.

export const BB_PROVIDER = "bitbucket";
export const BB_PROVIDER_NAME = "Bitbucket";
export const BB_LOGIN = "example-user";
export const BB_YEAR = 2025;
/** The lanes the server lists on the lookup marker with Bitbucket on: never Bitbucket (it has no lookup by username). */
export const LOOKUP_LANES_WITH_BB_ON = ["github", "gitlab"] as const;

/**
 * A repository-basis report as /api/me serves it for a Bitbucket own-token copy: the server's own job answer for
 * synthetic activity, stored as JSON by apps/server/src/connections/claims-bitbucket.test.ts (which checks it is still
 * what the server answers). `partial` reads 20 of 25 repositories, else 2 of 2.
 */
export function bitbucketReport(over: { partial?: boolean } = {}): LookupViewModel {
  return readFixture<LookupViewModel>(over.partial === true ? "bitbucket-report-partial" : "bitbucket-report-complete");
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
