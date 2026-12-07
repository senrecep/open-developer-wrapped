import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import type { ShareOptions } from "@odw/reports/share";
import type { PublicationView } from "../src/api-client/public";
import { DEFAULT_OPTIONS, PUBLIC_SLUG, publicationView } from "./fixtures/public-page";
import { SHARE_REPORT_ID } from "./fixtures/share-wrapped";
import { expect, type MockApi, test } from "./mock-api";

// Publishing a public page from the Share screen (§11.7): the confirm dialog lists exactly what becomes public (the
// composer's checklist for the options in force), the live panel offers the URL and embed code, a changed option set
// offers an update, revoking asks first and says the link stops working now, and a stale page says so.

const SHARE_PATH = `/wrapped/${SHARE_REPORT_ID}/share`;
const PUB_PATH = `/api/publications/${SHARE_REPORT_ID}`;
const PAGE_URL = publicationView().url;

/** A tiny in-memory publication store behind the mock, like the server's one-live-page-per-report rule. */
function publications(mock: MockApi, initial: PublicationView | null = null) {
  const state = { current: initial };
  mock.on("GET", PUB_PATH, () => ({ json: { publication: state.current } }));
  mock.on("PUT", PUB_PATH, (req) => {
    const options = (req.body as { options: ShareOptions }).options;
    const created = state.current === null;
    state.current = publicationView(options);
    return { status: created ? 201 : 200, json: { publication: state.current } };
  });
  mock.on("DELETE", PUB_PATH, () => {
    state.current = null;
    return { status: 204, json: null };
  });
  return state;
}

const panel = (page: Page): Locator => page.getByRole("region", { name: "Public page" });

async function openShare(page: Page): Promise<void> {
  await page.goto(SHARE_PATH);
  await expect(page.getByRole("heading", { level: 1, name: "Share 2025" })).toBeVisible();
  await expect(panel(page)).toBeVisible();
}

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const summary = result.violations.map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.join(" ")) }));
  expect(summary).toEqual([]);
}

test("publish, copy, embed tabs by keyboard, update to new options, revoke", async ({ page, context, mock }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  publications(mock);
  await openShare(page);

  // Mounting the panel reads the publication only; the share projection waits for the dialog.
  await expect(panel(page).getByRole("button", { name: "Publish public page" })).toBeVisible();
  expect(mock.callsTo("GET", PUB_PATH)).toHaveLength(1);

  // The dialog lists what will be public; Cancel publishes nothing.
  await panel(page).getByRole("button", { name: "Publish public page" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish a public page?" });
  await expect(dialog).toBeVisible();
  const list = dialog.getByRole("list", { name: "What will be public" });
  await expect(list).toContainText("Private repository names: hidden (2)");
  await expect(list).toContainText("Counts: exact");
  await expect(list).toContainText("Never included: emails, commit messages, pull request titles");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(mock.callsTo("PUT", PUB_PATH)).toHaveLength(0);

  await panel(page).getByRole("button", { name: "Publish public page" }).click();
  await expect(dialog.getByRole("list", { name: "What will be public" })).toBeVisible();
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(mock.callsTo("PUT", PUB_PATH).map((c) => c.body)).toEqual([{ options: DEFAULT_OPTIONS }]);

  // Live: the URL, an Open link, copy to the clipboard.
  const url = panel(page).getByLabel("Public page URL");
  await expect(url).toHaveValue(PAGE_URL);
  await expect(panel(page).getByRole("link", { name: /Open/ })).toHaveAttribute("href", PAGE_URL);
  await panel(page).locator(".copy-field").getByRole("button", { name: "Copy" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(PAGE_URL);
  await expect(panel(page).getByRole("status").filter({ hasText: "Published" })).toBeVisible();

  // Embed tabs from the keyboard.
  await panel(page).getByRole("tab", { name: "README markdown" }).focus();
  await expect(panel(page).getByRole("tabpanel", { name: "README markdown" })).toContainText(`](${PAGE_URL})`);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(panel(page).getByRole("tab", { name: "HTML" })).toHaveAttribute("aria-selected", "true");
  await expect(panel(page).getByRole("tabpanel", { name: "HTML" })).toContainText(`<a href="${PAGE_URL}">`);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(panel(page).getByRole("tabpanel", { name: "Image URL" })).toContainText(`/embed/${PUBLIC_SLUG}/card.png?size=landscape`);
  await panel(page).getByRole("tabpanel", { name: "Image URL" }).getByRole("button", { name: "Copy Image URL" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`/embed/${PUBLIC_SLUG}/card.png`);

  // Same options: no update offered. A changed option: update, with the list for the new options.
  await expect(panel(page).getByRole("button", { name: "Update to current options" })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Round counts" }).check();
  await panel(page).getByRole("button", { name: "Update to current options" }).click();
  const update = page.getByRole("dialog", { name: "Update the public page?" });
  await expect(update.getByRole("list", { name: "What will be public" })).toContainText("Counts: rounded");
  await update.getByRole("button", { name: "Update", exact: true }).click();
  await expect(update).toBeHidden();
  expect(mock.callsTo("PUT", PUB_PATH).at(-1)?.body).toEqual({ options: { ...DEFAULT_OPTIONS, roundCounts: true } });
  await expect(panel(page).getByRole("button", { name: "Update to current options" })).toHaveCount(0);

  // Revoke asks first and says what happens.
  await panel(page).getByRole("button", { name: "Revoke" }).click();
  const revoke = page.getByRole("dialog", { name: "Revoke the public page?" });
  await expect(revoke).toContainText("The link stops working now.");
  await expect(revoke).toContainText("up to 5 minutes");
  await revoke.getByRole("button", { name: "Cancel" }).click();
  expect(mock.callsTo("DELETE", PUB_PATH)).toHaveLength(0);
  await panel(page).getByRole("button", { name: "Revoke" }).click();
  await revoke.getByRole("button", { name: "Revoke" }).click();
  await expect(revoke).toBeHidden();
  expect(mock.callsTo("DELETE", PUB_PATH)).toHaveLength(1);
  await expect(panel(page).getByRole("button", { name: "Publish public page" })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Publish public page" })).toBeFocused();
  await expect(panel(page).getByLabel("Public page URL")).toHaveCount(0);
});

test("a stale publication says so and offers the update", async ({ page, mock }) => {
  publications(mock, publicationView(DEFAULT_OPTIONS, "stale"));
  await openShare(page);
  await expect(panel(page).getByText("This public page is out of date")).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Update to current options" })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Revoke" })).toBeVisible();
});

test("a failed publish shows the error and keeps the page unpublished", async ({ page, mock }) => {
  mock.on("PUT", PUB_PATH, () => ({ status: 409, json: { error: "snapshot_stale" } }));
  await openShare(page);
  await panel(page).getByRole("button", { name: "Publish public page" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish a public page?" });
  await expect(dialog.getByRole("list", { name: "What will be public" })).toBeVisible();
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(panel(page).getByRole("alert")).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Publish public page" })).toBeVisible();
});

for (const scheme of ["light", "dark"] as const) {
  test(`the public page panel passes axe in the ${scheme} scheme`, async ({ page, mock }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    publications(mock, publicationView(DEFAULT_OPTIONS, "stale"));
    await openShare(page);
    await expect(panel(page).getByLabel("Public page URL")).toBeVisible();
    await audit(page);
    await panel(page).getByRole("button", { name: "Revoke" }).click();
    await expect(page.getByRole("dialog", { name: "Revoke the public page?" })).toBeVisible();
    await audit(page);
  });
}
