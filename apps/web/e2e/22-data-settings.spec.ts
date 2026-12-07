import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { admin } from "./helpers";
import { DELETE_PHRASE, expect, test } from "./mock-api";

// /settings/data (§12): export everything as one JSON file, or delete everything. Both ask for the password again;
// a wrong password, the rate limit (429 with Retry-After) and a running job each explain themselves. Every account
// call is answered by the mock: nothing is exported or deleted on the real server.

const BACKUPS_REMAIN = "All data was deleted. Backups in your backup directory still contain it; delete them too.";

async function openDataSettings(page: Page): Promise<void> {
  await page.goto("/settings/data");
  await expect(page.getByRole("heading", { level: 1, name: "Data settings" })).toBeVisible();
}

const exportSection = (page: Page) => page.locator("[data-export-data]");
const deleteSection = (page: Page) => page.locator("[data-delete-everything]");

/** After a delete the server has no admin: /setup must start over instead of bouncing to the dashboard. */
async function serveEmptyInstance(page: Page): Promise<void> {
  await page.route("**/api/setup/status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ adminExists: false, setupComplete: false, keyBackupConfirmed: false }) }),
  );
}

test("the nav links to data settings and the screen has no WCAG 2.1 AA violations", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Data", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/data$/);
  await expect(page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Data", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(exportSection(page).getByRole("heading", { level: 2, name: "Export my data" })).toBeVisible();
  await expect(deleteSection(page).getByRole("heading", { level: 2, name: "Delete everything" })).toBeVisible();
  await expect(exportSection(page)).toContainText("never contains passwords, sign-in sessions, passkeys or provider tokens");
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
});

test("Export downloads the JSON file under the server's file name and forgets the password", async ({ page, mock }) => {
  await openDataSettings(page);
  const section = exportSection(page);
  const button = section.getByRole("button", { name: "Export my data" });
  await expect(button).toBeDisabled();
  await section.getByLabel("Password").fill(admin.password);
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(download.suggestedFilename()).toBe("odw-export-2026-01-02.json");
  expect(JSON.parse(readFileSync(await download.path(), "utf8"))).toEqual(mock.exportDocument);
  await expect(section.getByRole("status")).toHaveText("Your export was saved as odw-export-2026-01-02.json.");
  await expect(section.getByLabel("Password")).toHaveValue("");
  expect(mock.callsTo("POST", "/api/account/export").map((c) => c.body)).toEqual([{ password: admin.password }]);
});

test("Export without a Content-Disposition file name falls back to odw-export-<date>.json", async ({ page, mock }) => {
  mock.on("POST", "/api/account/export", () => ({ json: null, raw: { contentType: "application/json", body: "{}" } }));
  await openDataSettings(page);
  await exportSection(page).getByLabel("Password").fill(admin.password);
  const [download] = await Promise.all([page.waitForEvent("download"), exportSection(page).getByRole("button", { name: "Export my data" }).click()]);
  expect(download.suggestedFilename()).toMatch(/^odw-export-\d{4}-\d{2}-\d{2}\.json$/);
});

test("a wrong password shows an error and downloads nothing", async ({ page, mock }) => {
  await openDataSettings(page);
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  await exportSection(page).getByLabel("Password").fill("not-the-password");
  await exportSection(page).getByRole("button", { name: "Export my data" }).click();
  await expect(exportSection(page).getByRole("alert")).toHaveText("The password is not correct.");
  await expect(exportSection(page).getByLabel("Password")).toHaveValue("");
  await expect(page).toHaveURL(/\/settings\/data$/);
  expect(downloads).toBe(0);
  expect(mock.callsTo("POST", "/api/account/export")).toHaveLength(1);
});

test("429 shows when to try again, for export and for delete", async ({ page, mock }) => {
  const limited = () => ({ status: 429, json: { error: "too_many_attempts" }, headers: { "retry-after": "120" } });
  mock.on("POST", "/api/account/export", limited);
  mock.on("POST", "/api/account/delete-everything", () => ({ ...limited(), headers: { "retry-after": "45" } }));
  await openDataSettings(page);

  await exportSection(page).getByLabel("Password").fill(admin.password);
  await exportSection(page).getByRole("button", { name: "Export my data" }).click();
  await expect(exportSection(page).getByRole("alert")).toHaveText("Too many password attempts. Try again in 2 minutes.");

  await deleteSection(page).getByLabel("Password").fill(admin.password);
  await deleteSection(page).getByLabel(`Type ${DELETE_PHRASE} to confirm`).fill(DELETE_PHRASE);
  await deleteSection(page).getByRole("button", { name: "Delete everything" }).click();
  await expect(deleteSection(page).getByRole("alert")).toHaveText("Too many password attempts. Try again in 45 seconds.");
  await expect(page).toHaveURL(/\/settings\/data$/);
});

test("Delete needs the password and the exact phrase, then starts setup again with the backups reminder", async ({ page, mock }) => {
  await openDataSettings(page);
  const section = deleteSection(page);
  const button = section.getByRole("button", { name: "Delete everything" });
  const phrase = section.getByLabel(`Type ${DELETE_PHRASE} to confirm`);
  await expect(button).toBeDisabled();
  await section.getByLabel("Password").fill(admin.password);
  await expect(button).toBeDisabled();
  for (const almost of ["delete everything", "DELETE", "DELETE EVERYTHING ", " DELETE EVERYTHING"]) {
    await phrase.fill(almost);
    await expect(button).toBeDisabled();
  }
  await phrase.fill(DELETE_PHRASE);
  await expect(button).toBeEnabled();
  expect(mock.callsTo("POST", "/api/account/delete-everything")).toHaveLength(0);

  await serveEmptyInstance(page);
  await button.click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.locator("[data-setup-notice]")).toHaveText(BACKUPS_REMAIN);
  await expect(page.getByLabel("Setup token")).toBeVisible();
  expect(mock.callsTo("POST", "/api/account/delete-everything").map((c) => c.body)).toEqual([{ password: admin.password, confirm: DELETE_PHRASE }]);
});

test("without backups left, setup shows the plain deleted notice", async ({ page, mock }) => {
  mock.backupsRemain = false;
  await openDataSettings(page);
  await deleteSection(page).getByLabel("Password").fill(admin.password);
  await deleteSection(page).getByLabel(`Type ${DELETE_PHRASE} to confirm`).fill(DELETE_PHRASE);
  await serveEmptyInstance(page);
  await deleteSection(page).getByRole("button", { name: "Delete everything" }).click();
  await expect(page.locator("[data-setup-notice]")).toHaveText("All data was deleted.");
});

test("Delete with a wrong password or during a running job stays on the page with the reason", async ({ page, mock }) => {
  await openDataSettings(page);
  const section = deleteSection(page);
  await section.getByLabel("Password").fill("not-the-password");
  await section.getByLabel(`Type ${DELETE_PHRASE} to confirm`).fill(DELETE_PHRASE);
  await section.getByRole("button", { name: "Delete everything" }).click();
  await expect(section.getByRole("alert")).toHaveText("The password is not correct.");
  await expect(section.getByLabel("Password")).toHaveValue("");
  await expect(page).toHaveURL(/\/settings\/data$/);

  const reasons = [
    { code: "sync_running", text: "A sync is running. Wait for it to finish, or cancel it on the Sync screen, then try again." },
    { code: "maintenance_running", text: "A backup or maintenance task is running. Try again in a few minutes." },
    { code: "export_running", text: "An export is still downloading. Wait for it to finish, or cancel the download, then try again." },
  ];
  for (const reason of reasons) {
    mock.on("POST", "/api/account/delete-everything", () => ({ status: 409, json: { error: reason.code } }));
    await section.getByLabel("Password").fill(admin.password);
    await section.getByRole("button", { name: "Delete everything" }).click();
    await expect(section.getByRole("alert")).toHaveText(reason.text);
    await expect(page).toHaveURL(/\/settings\/data$/);
  }
  expect(mock.callsTo("POST", "/api/account/delete-everything")).toHaveLength(4);
});

test("an unfinished erase goes to setup and says the server must be restarted, never that it is done", async ({ page, mock }) => {
  await openDataSettings(page);
  await deleteSection(page).getByLabel("Password").fill(admin.password);
  await deleteSection(page).getByLabel(`Type ${DELETE_PHRASE} to confirm`).fill(DELETE_PHRASE);
  mock.on("POST", "/api/account/delete-everything", () => ({ status: 500, json: { error: "wipe_incomplete", backupsRemain: false } }));
  await serveEmptyInstance(page);
  await deleteSection(page).getByRole("button", { name: "Delete everything" }).click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.locator("[data-setup-notice]")).toHaveText(
    "All data was deleted, but another process still had the database open, so the file could not be fully rewritten. Restart the server to finish erasing. Backups in your backup directory are not touched; delete them too.",
  );
});
