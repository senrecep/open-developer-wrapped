import AxeBuilder from "@axe-core/playwright";
import type { Page, Request, Route } from "@playwright/test";
import { LOOKUP_REPORT, LOOKUP_YEAR } from "./fixtures/lookup";
import { routeEmbeds } from "./fixtures/public-page";
import { expect, test } from "./mock-api";

// Sign-in for public users and their claimed report (P2) as a browser sees them. The e2e server runs with OAuth
// sign-in and the public lookup off, so each test adds the odw-sign-in marker the server would add and answers
// /api/auth/sign-in/social and /api/me/* itself: the OAuth round trip is mocked, no request reaches a provider.
// Without the marker (the self-host default) there are no provider buttons and no /me or /u pages.

test.use({ storageState: { cookies: [], origins: [] } });

const PROVIDER = { id: "acme", name: "Acme Git" };
const SLUG = "AbCdEfGhIjKlMnOpQrStUv";

/** A finished setup, whatever order the specs run in (sign-in pages redirect to /setup before it). */
async function routeSetupDone(page: Page): Promise<void> {
  await page.route("**/api/setup/status", (route) =>
    json(route, { body: { adminExists: true, setupComplete: true, keyBackupConfirmed: true, passkeyAvailable: false } }),
  );
}

const SECOND_PROVIDER = { id: "example-forge", name: "Example Forge" };

async function injectSignInMarker(page: Page, opts: { claims?: boolean; providers?: { id: string; name: string }[] } = {}): Promise<void> {
  await routeSetupDone(page);
  await page.route(
    (url) => url.pathname === "/" || url.pathname === "/login" || url.pathname === "/me" || url.pathname.startsWith("/me/") || url.pathname.startsWith("/u/"),
    async (route: Route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const res = await route.fetch();
      const providers = JSON.stringify(opts.providers ?? [PROVIDER]).replace(/"/g, "&quot;");
      const meta = `<meta name="odw-sign-in" content="on" data-providers="${providers}" data-claims="${opts.claims === false ? "off" : "on"}" />`;
      await route.fulfill({ response: res, body: (await res.text()).replace("</head>", `${meta}</head>`) });
    },
  );
}

type Json = { status?: number; body: unknown };
const json = (route: Route, a: Json) => route.fulfill({ status: a.status ?? 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(a.body) });

/** Answers one API path (exact) with `answers` in order (the last one repeats) and records each request. */
async function routeApi(page: Page, method: string, path: string, ...answers: Json[]): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(
    (url) => url.pathname === path,
    (route) => {
      if (route.request().method() !== method) return route.fallback();
      seen.push(route.request());
      return json(route, answers[Math.min(seen.length - 1, answers.length - 1)] as Json);
    },
  );
  return seen;
}

const YEARS = { min: 2008, max: LOOKUP_YEAR };
const UNCLAIMED = { linked: true, claim: null, reports: [], lookupBlock: null, years: YEARS };
const report = (publication: unknown) => ({ year: LOOKUP_YEAR, source: "lookup", fetchedAt: "2026-06-01T00:00:00.000Z", publication });
const CLAIMED = { linked: true, claim: { login: "octocat", createdAt: "2026-06-01T00:00:00.000Z" }, reports: [report(null)], lookupBlock: null, years: YEARS };
const PUBLISHED = { ...CLAIMED, reports: [report({ slug: SLUG, path: `/u/${SLUG}`, publishedAt: "2026-06-02T00:00:00.000Z" })] };

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

test("without the marker: no provider button, no /me page and no /me request", async ({ page }) => {
  await routeSetupDone(page);
  const claim = await routeApi(page, "GET", "/api/me/claim", { body: UNCLAIMED });
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Sign in with Acme/ })).toHaveCount(0);
  await expect(page.locator('meta[name="odw-sign-in"]')).toHaveCount(0);
  await page.goto("/me");
  await expect(page).not.toHaveURL(/\/me$/);
  await page.goto(`/u/${SLUG}`);
  await expect(page).not.toHaveURL(/\/u\//);
  expect(claim).toHaveLength(0);
});

test("sign-in: the provider button comes from the server marker and starts the mocked OAuth round trip", async ({ page }) => {
  await injectSignInMarker(page);
  const social = await routeApi(page, "POST", "/api/auth/sign-in/social", { body: { url: "/me", redirect: true } });
  await routeApi(page, "GET", "/api/me/claim", { body: UNCLAIMED });
  await page.goto("/login");
  const button = page.getByRole("button", { name: "Sign in with Acme Git" });
  await expect(button).toBeVisible();
  await expect(page.getByText(/never write to your account/)).toBeVisible();
  await audit(page);
  await button.click();
  await expect(page).toHaveURL(/\/me$/);
  expect(social).toHaveLength(1);
  expect(JSON.parse(social[0]?.postData() ?? "{}")).toEqual({ provider: PROVIDER.id, callbackURL: "/me", errorCallbackURL: "/login" });
  await expect(page.getByRole("heading", { name: "Your account", exact: true })).toBeVisible();
});

test("sign-in errors: each known code has an honest message; an unknown code is never echoed", async ({ page }) => {
  await injectSignInMarker(page);
  const cases: Array<[string, RegExp]> = [
    ["signup_disabled", /does not accept new accounts/],
    ["OWNER_SETUP_PENDING", /not set up yet/],
    ["access_denied", /cancelled at the provider/],
    ["state_mismatch", /Start it again from this page/],
  ];
  for (const [code, text] of cases) {
    await page.goto(`/login?error=${code}`);
    await expect(page.getByRole("alert")).toHaveText(text);
  }
  await page.goto(`/login?error=${encodeURIComponent("<b>pwned</b>")}`);
  await expect(page.getByRole("alert")).toHaveText(/Sign-in did not complete/);
  await expect(page.getByText("pwned")).toHaveCount(0);
});

test("sign-in start while setup is pending: the 403 OWNER_SETUP_PENDING shows the setup message", async ({ page }) => {
  await injectSignInMarker(page);
  const social = await routeApi(page, "POST", "/api/auth/sign-in/social", { status: 403, body: { code: "OWNER_SETUP_PENDING", message: "setup pending" } });
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign in with Acme Git" }).click();
  await expect(page.getByRole("alert")).toHaveText(/not set up yet/);
  await expect(page).toHaveURL(/\/login$/);
  expect(social).toHaveLength(1);
});

test("claim, publish and unpublish: private by default, the page link appears only once published", async ({ page }) => {
  await injectSignInMarker(page);
  const state = await routeApi(page, "GET", "/api/me/claim", { body: UNCLAIMED }, { body: CLAIMED }, { body: PUBLISHED }, { body: CLAIMED });
  const claim = await routeApi(page, "POST", "/api/me/claim", { body: { claimed: true, copied: 1 } });
  const publish = await routeApi(page, "POST", `/api/me/report/${LOOKUP_YEAR}/publish`, { body: { slug: SLUG, path: `/u/${SLUG}` } });
  const unpublish = await routeApi(page, "POST", `/api/me/report/${LOOKUP_YEAR}/unpublish`, { body: { unpublished: true } });
  await page.goto("/me");
  await page.getByRole("button", { name: "Claim my report" }).click();
  await expect(page.getByRole("status").filter({ hasText: /private until you publish/ })).toBeVisible();
  expect(JSON.parse(claim[0]?.postData() ?? "null")).toEqual({});
  const item = page.locator(`[data-year="${LOOKUP_YEAR}"]`);
  await expect(item).toHaveAttribute("data-published", "false");
  await expect(item).toContainText("Private: only you can see it.");
  await expect(item.getByRole("link", { name: /\/u\// })).toHaveCount(0);
  await audit(page);

  await item.getByRole("button", { name: "Publish" }).click();
  await expect(item).toHaveAttribute("data-published", "true");
  await expect(item.getByRole("link", { name: new RegExp(`/u/${SLUG}$`) })).toBeVisible();
  expect(publish).toHaveLength(1);

  await item.getByRole("button", { name: "Unpublish" }).click();
  await expect(page.getByRole("status").filter({ hasText: /The page is gone now/ })).toBeVisible();
  await expect(item).toHaveAttribute("data-published", "false");
  expect(unpublish).toHaveLength(1);
  expect(state.length).toBeGreaterThanOrEqual(4);
});

test("a copy refreshed with the own sign-in offers no Publish and says why", async ({ page }) => {
  await injectSignInMarker(page);
  const own = { ...report(null), source: "own_token" };
  await routeApi(page, "GET", "/api/me/claim", { body: { ...CLAIMED, reports: [own] } });
  const publish = await routeApi(page, "POST", `/api/me/report/${LOOKUP_YEAR}/publish`, { status: 409, body: { error: "own_token_report" } });
  await page.goto("/me");
  const item = page.locator(`[data-year="${LOOKUP_YEAR}"]`);
  await expect(item).toContainText("Refreshed with your own sign-in");
  await expect(item).toContainText("cannot be published");
  await expect(item.getByRole("button", { name: "Publish" })).toHaveCount(0);
  await expect(item.getByRole("button", { name: "Refresh" })).toBeVisible();
  await audit(page);
  expect(publish).toHaveLength(0);
});

test("a signed-in public user's home is /me, and View opens their own stored report", async ({ page }) => {
  await injectSignInMarker(page);
  await routeApi(page, "GET", "/api/me", { status: 403, body: { error: "forbidden" } });
  await routeApi(page, "GET", "/api/me/claim", { body: CLAIMED });
  const own = await routeApi(page, "GET", `/api/me/report/${LOOKUP_YEAR}`, { body: { ...report(null), report: LOOKUP_REPORT } });
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  const item = page.locator(`[data-year="${LOOKUP_YEAR}"]`);
  await item.getByRole("link", { name: "View" }).click();
  await expect(page).toHaveURL(new RegExp(`/me/report/${LOOKUP_YEAR}$`));
  await expect(page.getByRole("heading", { level: 1, name: "octocat" })).toBeVisible();
  expect(own).toHaveLength(1);
  await audit(page);
});

test("a published page shows the allow-listed report without a cookie; an unpublished one is not found", async ({ page }) => {
  await injectSignInMarker(page);
  const pageApi = await routeApi(page, "GET", `/api/u/${SLUG}`, { body: LOOKUP_REPORT }, { status: 404, body: { error: "not_found" } });
  const embeds = await routeEmbeds(page);
  await page.goto(`/u/${SLUG}`);
  await expect(page.getByRole("heading", { level: 1, name: "octocat" })).toBeVisible();
  expect(pageApi[0]?.headers()["cookie"]).toBeUndefined();
  // The share card: an SVG preview and a PNG download by relative path, and embed code with absolute URLs.
  const card = page.locator("[data-user-card] .public-card-link");
  await expect(card).toHaveAttribute("href", `/embed/u/${SLUG}/card.png`);
  await expect(card.locator("img")).toHaveAttribute("src", `/embed/u/${SLUG}/card.svg`);
  await expect(card.locator("img")).toHaveAttribute("alt", /^Developer Wrapped card for @octocat, /);
  await card.scrollIntoViewIfNeeded();
  await expect.poll(() => embeds.filter((e) => e === `/embed/u/${SLUG}/card.svg`).length).toBeGreaterThan(0);
  const origin = new URL(page.url()).origin;
  await page.getByRole("tab", { name: "Image URL" }).click();
  await expect(page.getByRole("tabpanel", { name: "Image URL" })).toContainText(`${origin}/embed/u/${SLUG}/card.png`);
  await audit(page);
  await page.reload();
  await expect(page.getByText("This page is not published")).toBeVisible();
  await expect(page.locator("[data-user-card]")).toHaveCount(0);
});

test("self opt-out from the public lookup, and an operator block is shown but not liftable", async ({ page }) => {
  await injectSignInMarker(page);
  await routeApi(page, "GET", "/api/me/claim", { body: CLAIMED }, { body: { ...CLAIMED, lookupBlock: "self" } }, { body: { ...CLAIMED, lookupBlock: "other" } });
  const block = await routeApi(page, "POST", "/api/me/lookup-block", { body: { lookupBlock: "self" } });
  await page.goto("/me");
  await page.getByRole("button", { name: "Remove me from the public lookup" }).click();
  await expect(page.getByText(/stays in place even if you delete your account/)).toBeVisible();
  expect(block).toHaveLength(1);
  await page.reload();
  await expect(page.getByText("Your account is not available in the public lookup on this instance.")).toBeVisible();
  await expect(page.getByRole("button", { name: /public lookup again/ })).toHaveCount(0);
});

test("settings: export downloads, delete needs the phrase, an old session signs in again and nothing runs on its own", async ({ page }) => {
  await injectSignInMarker(page);
  await routeApi(page, "POST", "/api/me/export", { body: { exportedAt: "2026-06-01T00:00:00.000Z", user: { id: "u1" } } });
  const del = await routeApi(page, "POST", "/api/me/delete", { status: 401, body: { error: "fresh_sign_in_required" } });
  const social = await routeApi(page, "POST", "/api/auth/sign-in/social", { body: { url: "/me/settings?reauth=1", redirect: true } });
  await page.goto("/me/settings");
  await expect(page.getByRole("heading", { name: "What this instance stores about you" })).toBeVisible();
  await audit(page);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download my data (JSON)" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.json$/);

  const deleteButton = page.getByRole("button", { name: "Delete my account" });
  await expect(deleteButton).toBeDisabled();
  await page.getByLabel("Type DELETE MY ACCOUNT to confirm").fill("DELETE MY ACCOUNT");
  await deleteButton.click();
  await expect(page.getByRole("alert")).toHaveText(/sign in again before this step/);
  expect(JSON.parse(del[0]?.postData() ?? "{}")).toEqual({ confirm: "DELETE MY ACCOUNT" });

  await page.getByRole("button", { name: "Sign in again with Acme Git" }).click();
  await expect(page).toHaveURL(/\/me\/settings\?reauth=1$/);
  expect(JSON.parse(social[0]?.postData() ?? "{}")).toMatchObject({ provider: PROVIDER.id, callbackURL: "/me/settings?reauth=1" });
  await expect(page.getByRole("status").filter({ hasText: /Repeat the step you started/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete my account" })).toBeDisabled();
  expect(del).toHaveLength(1);
});

test("with two providers, signing in again offers each one and uses the one chosen", async ({ page }) => {
  await injectSignInMarker(page, { providers: [PROVIDER, SECOND_PROVIDER] });
  await routeApi(page, "POST", "/api/me/delete", { status: 401, body: { error: "fresh_sign_in_required" } });
  const social = await routeApi(page, "POST", "/api/auth/sign-in/social", { body: { url: "/me/settings?reauth=1", redirect: true } });
  await page.goto("/me/settings");
  await page.getByLabel("Type DELETE MY ACCOUNT to confirm").fill("DELETE MY ACCOUNT");
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByText(/Use the provider you signed in with/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in again with Acme Git" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in again with Example Forge" }).click();
  await expect(page).toHaveURL(/\/me\/settings\?reauth=1$/);
  expect(JSON.parse(social[0]?.postData() ?? "{}")).toEqual({ provider: SECOND_PROVIDER.id, callbackURL: "/me/settings?reauth=1", errorCallbackURL: "/login" });
});
