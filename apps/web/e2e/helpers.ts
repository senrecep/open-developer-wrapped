import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";

export const admin = { name: "Test Admin", email: "admin@example.com", password: "correct-horse-battery-staple" };

function e2eDir(): string {
  const dir = process.env["ODW_E2E_DIR"];
  if (!dir) throw new Error("ODW_E2E_DIR is not set");
  return dir;
}

export function readSetupToken(): string {
  return readFileSync(join(e2eDir(), "data", "setup-token"), "utf8").trim();
}

/** Signed-in browser state shared by the mocked P2 specs; lives in this run's temp dir, never in the repository. */
export function authStatePath(): string {
  return join(e2eDir(), "auth-state.json");
}

/**
 * Runs the first-run wizard (setup token, admin account, key backup, timezone) and lands on the dashboard signed in.
 * Used when a spec runs on its own against a fresh data directory.
 */
export async function completeSetupWizard(page: Page): Promise<void> {
  await page.goto("/setup");
  await page.getByLabel("Setup token").fill(readSetupToken());
  await page.getByLabel("Name").fill(admin.name);
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Create admin" }).click();
  await page.getByLabel("I have backed up the encryption key").check();
  await page.getByRole("button", { name: "Confirm backup" }).click();
  await expect(page.getByLabel("Timezone")).toBeVisible();
  await page.getByRole("button", { name: "Finish setup" }).click();
  await page.getByRole("link", { name: "Go to dashboard" }).click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
}
