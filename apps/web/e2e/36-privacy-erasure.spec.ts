import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { injectLookupMarker } from "./fixtures/lookup";
import { expect, test } from "./mock-api";

// /privacy/erasure: how a person takes their account out of a hosted instance. It exists only with the lookup marker
// (ODW_PUBLIC_LOOKUP=on; the e2e server runs with it off, so the spec adds the marker the server would add). The
// operator contact (ODW_OPERATOR_CONTACT) and privacy policy link (ODW_PRIVACY_URL) ride on the marker; without a
// contact the page shows a neutral text. Synthetic values only (example.org).

test.use({ storageState: { cookies: [], origins: [] } });

async function axe(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

test("without the lookup marker there is no erasure page (the self-host default)", async ({ page }) => {
  await page.goto("/privacy/erasure");
  await expect(page).not.toHaveURL(/\/privacy\/erasure/);
  await expect(page.getByRole("heading", { name: "Remove your data" })).toHaveCount(0);
});

test("with a contact email, sign-in and a privacy policy: self-service steps, a mailto link and the policy link; accessible", async ({ page }) => {
  await injectLookupMarker(page, { operatorContact: { kind: "email", value: "privacy@example.org" }, privacyUrl: "https://example.org/privacy", signIn: true });
  const requests: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/lookup/") || new URL(r.url()).pathname === "/_e") requests.push(r.url());
  });
  await page.goto("/privacy/erasure");
  await expect(page.getByRole("heading", { level: 1, name: "Remove your data" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Do it yourself" })).toBeVisible();
  await expect(page.getByRole("link", { name: "your account" })).toHaveAttribute("href", "/me");
  const contact = page.getByRole("link", { name: "privacy@example.org" });
  await expect(contact).toHaveAttribute("href", "mailto:privacy@example.org");
  await expect(page.getByRole("link", { name: "privacy policy" })).toHaveAttribute("href", "https://example.org/privacy");
  await axe(page);
  expect(requests).toEqual([]);
});

test("without a contact or sign-in: no self-service steps, a neutral text and no policy link; accessible", async ({ page }) => {
  await injectLookupMarker(page);
  await page.goto("/privacy/erasure");
  await expect(page.getByRole("heading", { level: 1, name: "Remove your data" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Do it yourself" })).toHaveCount(0);
  await expect(page.locator('[data-erasure-contact="none"]')).toContainText("has not published a contact address");
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "privacy policy" })).toHaveCount(0);
  await axe(page);
});

test("a contact URL is a page link; the lookup form links to the erasure page", async ({ page }) => {
  await injectLookupMarker(page, { operatorContact: { kind: "url", value: "https://example.org/contact" } });
  await page.goto("/lookup");
  await page.getByRole("link", { name: "Remove my data" }).click();
  await expect(page).toHaveURL(/\/privacy\/erasure$/);
  await expect(page.getByRole("link", { name: "https://example.org/contact" })).toHaveAttribute("href", "https://example.org/contact");
  await expect(page.locator('[data-erasure-contact="url"]')).toHaveCount(1);
});
