import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { injectLookupMarker, LOOKUP_REPORT } from "./fixtures/lookup";
import { expect, test } from "./mock-api";

// The hosted landing page: `/` for a signed-out visitor when the public lookup is on. Without the marker (the self-host
// default) `/` keeps sending a signed-out visitor to /login. The API is answered here; nothing reaches a provider.

test.use({ storageState: { cookies: [], origins: [] } });

async function signedOut(page: Page): Promise<void> {
  await page.route("**/api/setup/status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ adminExists: true, setupComplete: true, keyBackupConfirmed: true, passkeyAvailable: false }) }),
  );
  await page.route("**/api/me", (route) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "unauthorized" }) }));
}

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

test("without the lookup marker a signed-out visitor of / goes to /login", async ({ page }) => {
  await signedOut(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator("[data-landing]")).toHaveCount(0);
});

test("with the lookup on, / is the landing page: the lookup line opens a report, the footer links the operator's pages", async ({ page }) => {
  await signedOut(page);
  await injectLookupMarker(page, { operatorContact: { kind: "email", value: "privacy@example.org" }, privacyUrl: "https://example.org/privacy" });
  await page.route((url) => url.pathname.startsWith("/api/lookup/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify({ stale: false, report: LOOKUP_REPORT }) }),
  );
  await page.goto("/");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { level: 1, name: "Read the public record of a developer's year." })).toBeVisible();
  await expect(page.getByText("A generated year, not a real account.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Privacy policy" })).toHaveAttribute("href", "https://example.org/privacy");
  await expect(page.getByRole("link", { name: "Contact" })).toHaveAttribute("href", "mailto:privacy@example.org");
  await expect(page.getByRole("link", { name: "Owner sign-in" })).toHaveAttribute("href", "/login");
  await expect(page.getByRole("heading", { name: "Your own year" })).toHaveCount(0);
  await audit(page);

  await page.getByLabel("GitHub username").fill("-bad-");
  await page.getByRole("button", { name: "Read the year" }).click();
  await expect(page.getByRole("alert")).toContainText("Enter a username");
  await expect(page).toHaveURL(/\/$/);

  await page.getByLabel("GitHub username").fill("@Octocat");
  await page.getByRole("button", { name: "Read the year" }).click();
  await expect(page).toHaveURL(/\/lookup\/github\/octocat$/);
});

test("with sign-in on, the landing page offers it", async ({ page }) => {
  await signedOut(page);
  await injectLookupMarker(page, { signIn: true });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your own year" })).toBeVisible();
  await expect(page.getByText("Sign in with GitHub to keep your report")).toBeVisible();
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
});
