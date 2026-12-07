import { rmSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { admin, authStatePath, completeSetupWizard } from "./helpers";

// /settings/security against the real server (nothing mocked): passkeys, password change and "sign out other
// sessions", each confirmed with the password. A CDP virtual authenticator stands in for the device, so enrollment
// and passkey sign-in run the real WebAuthn ceremonies. The serial tests share one browser page (and so one
// authenticator). Wrong passwords stay at one: the sign-in throttle counts them per address for the whole suite.

const ROTATED_PASSWORD = "e2e-rotated-password-1234";
const PASSKEY_NAME = "E2E security key";

test.describe.configure({ mode: "serial" });

let context: BrowserContext;
let page: Page;

async function signInWithPassword(p: Page, password: string): Promise<void> {
  await p.goto("/login");
  await p.getByLabel("Email").fill(admin.email);
  await p.getByLabel("Password").fill(password);
  await p.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(p.getByRole("button", { name: "Log out" })).toBeVisible();
}

async function logOut(p: Page): Promise<void> {
  await p.getByRole("button", { name: "Log out" }).click();
  await expect(p).toHaveURL(/\/login$/);
}

async function openSecurity(p: Page): Promise<void> {
  await p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Security" }).click();
  await expect(p).toHaveURL(/\/settings\/security$/);
  await expect(p.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
  await expect(p.locator("[data-other-session-count]")).toBeVisible();
}

async function newSignedInContext(browser: Browser, baseURL: string, password: string): Promise<{ ctx: BrowserContext; p: Page }> {
  const ctx = await browser.newContext({ baseURL });
  const p = await ctx.newPage();
  await signInWithPassword(p, password);
  return { ctx, p };
}

async function expectNoAxeViolations(p: Page): Promise<void> {
  const result = await new AxeBuilder({ page: p }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
}

const passkeys = () => page.locator("[data-passkeys]");
const passwordSection = () => page.locator("[data-change-password]");
const sessions = () => page.locator("[data-other-sessions]");

test.beforeAll(async ({ browser, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  context = await browser.newContext({ baseURL });
  page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const status = (await (await page.request.get("/api/setup/status")).json()) as { setupComplete: boolean };
  if (!status.setupComplete) {
    await completeSetupWizard(page);
    await logOut(page);
  }
});

test.afterAll(async () => {
  await context?.close();
  // "Sign out other sessions" and the password change ended the session the mocked specs share: drop its cache so a
  // later spec in the same run signs in again instead of reusing a dead cookie.
  rmSync(authStatePath(), { force: true });
});

test("the sign-in page offers no passkey button while none is enrolled", async () => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { level: 1, name: "Log in" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);
  const status = (await (await page.request.get("/api/setup/status")).json()) as { passkeyAvailable: boolean };
  expect(status.passkeyAvailable).toBe(false);
});

test("the security screen has no WCAG 2.1 AA violations", async () => {
  await signInWithPassword(page, admin.password);
  await openSecurity(page);
  await expect(page.getByRole("link", { name: "Security" })).toHaveAttribute("aria-current", "page");
  await expect(passkeys().getByText("No passkeys yet.")).toBeVisible();
  await expectNoAxeViolations(page);
});

test("adding a passkey asks for the password, then the passkey signs in", async () => {
  const section = passkeys();
  const button = section.getByRole("button", { name: "Add a passkey" });
  await expect(button).toBeDisabled();
  await section.getByLabel("Passkey name (optional)").fill(PASSKEY_NAME);
  await section.getByLabel("Current password").fill(admin.password);
  await button.click();
  await expect(section.getByRole("status")).toHaveText(`Passkey "${PASSKEY_NAME}" was added. You can now sign in with it.`);
  await expect(section.getByRole("list", { name: "Your passkeys" }).getByRole("listitem")).toHaveCount(1);
  await expect(section.getByRole("listitem")).toContainText(PASSKEY_NAME);
  await expect(section.getByLabel("Current password")).toHaveValue("");
  await expectNoAxeViolations(page);

  await logOut(page);
  const passkeyButton = page.getByRole("button", { name: "Sign in with a passkey" });
  await expect(passkeyButton).toBeVisible();
  await passkeyButton.click();
  await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
  await expect(page).not.toHaveURL(/\/login$/);
});

test("a wrong password is refused with an announced error and nothing changes", async () => {
  await openSecurity(page);
  await sessions().getByLabel("Current password").fill("not-the-password-at-all");
  await sessions().getByRole("button", { name: "Sign out other sessions" }).click();
  await expect(sessions().getByRole("alert")).toHaveText("The password is not correct.");
  await expect(sessions().getByLabel("Current password")).toHaveValue("");
  await expect(page).toHaveURL(/\/settings\/security$/);
  await expectNoAxeViolations(page);
});

test("signing out other sessions ends another browser's session and keeps this one", async ({ browser, baseURL }) => {
  const other = await newSignedInContext(browser, baseURL as string, admin.password);
  try {
    await page.reload();
    await expect(page.locator("[data-other-session-count]")).toHaveText(/^\d+ other sessions? (is|are) signed in besides this browser\.$/);
    await sessions().getByLabel("Current password").fill(admin.password);
    await sessions().getByRole("button", { name: "Sign out other sessions" }).click();
    await expect(sessions().getByRole("status")).toHaveText(/^Signed out \d+ other sessions?\.$/);
    await expect(page.locator("[data-other-session-count]")).toHaveText("Only this browser is signed in.");
    await other.p.goto("/");
    await expect(other.p).toHaveURL(/\/login$/);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
  } finally {
    await other.ctx.close();
  }
});

test("changing the password signs out the other sessions and the new password signs in", async ({ browser, baseURL }) => {
  // A copy of this browser's current session, as another device holding the same cookie would.
  const copy = await browser.newContext({ baseURL: baseURL as string, storageState: await context.storageState() });
  try {
    const section = passwordSection();
    await section.getByLabel("Current password").fill(admin.password);
    await section.getByLabel("New password", { exact: true }).fill("too-short");
    await section.getByLabel("Confirm new password").fill("too-short");
    await section.getByRole("button", { name: "Change password" }).click();
    await expect(section.getByRole("alert")).toHaveText("The new password must be 12 to 128 characters.");

    await section.getByLabel("New password", { exact: true }).fill(ROTATED_PASSWORD);
    await section.getByLabel("Confirm new password").fill(ROTATED_PASSWORD);
    await section.getByRole("button", { name: "Change password" }).click();
    await expect(section.getByRole("status")).toHaveText("Your password was changed. Every other session was signed out.");
    await expect(section.getByLabel("Current password")).toHaveValue("");
    await expect(section.getByLabel("New password", { exact: true })).toHaveValue("");

    // This browser got a fresh session; the old cookie (the copy) no longer works.
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
    const copyPage = await copy.newPage();
    await copyPage.goto("/");
    await expect(copyPage).toHaveURL(/\/login$/);

    await logOut(page);
    await signInWithPassword(page, ROTATED_PASSWORD);
    await openSecurity(page);
    // Restore the suite's password for later specs.
    await section.getByLabel("Current password").fill(ROTATED_PASSWORD);
    await section.getByLabel("New password", { exact: true }).fill(admin.password);
    await section.getByLabel("Confirm new password").fill(admin.password);
    await section.getByRole("button", { name: "Change password" }).click();
    await expect(section.getByRole("status")).toHaveText("Your password was changed. Every other session was signed out.");
  } finally {
    await copy.close();
  }
});

test("removing the passkey asks for the password and hides passkey sign-in again", async () => {
  const section = passkeys();
  const removeButton = section.getByRole("button", { name: `Remove passkey ${PASSKEY_NAME}` });
  const form = section.locator("[data-remove-passkey]");
  // Cancelling from the keyboard returns focus to the passkey's Remove button instead of dropping it to the page.
  await removeButton.click();
  await form.getByRole("button", { name: "Cancel" }).focus();
  await page.keyboard.press("Enter");
  await expect(form).toHaveCount(0);
  await expect(removeButton).toBeFocused();

  await removeButton.click();
  await expect(form.getByRole("heading", { name: `Remove passkey "${PASSKEY_NAME}"` })).toBeVisible();
  await expectNoAxeViolations(page);
  await form.getByLabel("Current password").fill(admin.password);
  await form.getByLabel("Current password").press("Enter");
  await expect(section.getByRole("status")).toHaveText(`Passkey "${PASSKEY_NAME}" was removed.`);
  await expect(section.getByText("No passkeys yet.")).toBeVisible();
  // The passkey's row and the form are gone: focus moves to the section heading.
  await expect(section.getByRole("heading", { name: "Passkeys", exact: true })).toBeFocused();

  await logOut(page);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);
});
