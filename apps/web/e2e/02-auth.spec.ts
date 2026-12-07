import { expect, test, type Page } from "@playwright/test";
import { admin } from "./helpers";

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No connections yet" })).toBeVisible();
}

test("unauthenticated visit redirects to login", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});

test("login wordmark is left-aligned with the card at phone and desktop widths", async ({ page }) => {
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
    const mark = await page.locator(".auth-head .wordmark-static").boundingBox();
    const card = await page.locator(".auth-sheet").boundingBox();
    expect(Math.abs(mark!.x - card!.x)).toBeLessThanOrEqual(1);
  }
});

test("login rejects a wrong password", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill("definitely-wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Invalid email or password");
});

test("login then logout", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});

test("session is cookie based, not in localStorage", async ({ page }) => {
  await login(page);
  expect(await page.evaluate(() => window.localStorage.length)).toBe(0);
  const cookies = await page.context().cookies();
  expect(cookies.some((c) => c.httpOnly)).toBe(true);
});

test("login shows the lockout message with the Retry-After wait on 429", async ({ page }) => {
  // Mocked so the real server's per-address lockout is never triggered for the rest of the suite.
  await page.route("**/api/auth/sign-in/email", (route) =>
    route.fulfill({
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "120" },
      body: JSON.stringify({ error: "too_many_attempts" }),
    }),
  );
  await page.goto("/login");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill("definitely-wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Too many sign-in attempts. Try again in 2 minutes.");
});

test("login reports an unreachable server and lets the user retry (WP-2)", async ({ page }) => {
  await page.route("**/api/auth/sign-in/email", (route) => route.abort("failed"));
  await page.goto("/login");
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  const button = page.getByRole("button", { name: "Sign in", exact: true });
  await button.click();
  await expect(page.getByRole("alert")).toContainText("Could not reach the server");
  await expect(button).toBeEnabled();
});
