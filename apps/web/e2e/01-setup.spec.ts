import { expect, test } from "@playwright/test";
import { admin, readSetupToken } from "./helpers";

test("setup wizard end to end", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);

  await page.getByLabel("Setup token").fill(readSetupToken());
  await page.getByLabel("Name").fill(admin.name);
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Create admin" }).click();

  await expect(page.getByRole("heading", { name: "Back up your encryption key" })).toBeVisible();
  await expect(page.getByText("Key ID")).toBeVisible();
  const confirm = page.getByRole("button", { name: "Confirm backup" });
  await expect(confirm).toBeDisabled();
  await page.getByLabel("I have backed up the encryption key").check();
  await confirm.click();

  const tz = page.getByLabel("Timezone");
  await expect(tz).toBeVisible();
  const detected = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  await expect(tz).toHaveValue(detected);
  await page.getByRole("button", { name: "Finish setup" }).click();

  await expect(page.getByRole("heading", { name: "Setup complete" })).toBeVisible();
  await page.getByRole("link", { name: "Go to dashboard" }).click();
  await expect(page.getByRole("heading", { name: "No connections yet" })).toBeVisible();
});
