import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "./mock-api";

// Foundation gate: the Base UI wrappers (Tabs, Menu, Popover) and NumberFlow run under the server's real CSP with no
// violation. The page (e2e/csp-gate) is a test-only Vite entry, built when ODW_E2E_GATE=1. NumberFlow puts one
// constant <style> in its shadow root; the policy allows exactly that text by hash, and this test proves the hash in
// the header is the hash of the text the library injects.

const GATE_PATH = "/e2e/csp-gate/index.html";

function serverCspHashes(): string[] {
  const source = readFileSync(resolve(import.meta.dirname, "../../server/src/http/security.ts"), "utf8");
  return [...source.matchAll(/'sha256-([A-Za-z0-9+/=]+)'/g)].map((m) => m[1] ?? "");
}

test("Base UI parts and NumberFlow run under the server CSP with no violation", async ({ page, mock }) => {
  const response = await page.goto(GATE_PATH);
  const csp = response?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("style-src 'self' 'sha256-");
  await expect(page.getByRole("heading", { level: 1, name: "CSP gate" })).toBeVisible();

  // Tabs: switch with the keyboard and the pointer.
  await page.getByRole("tab", { name: "Two" }).click();
  await expect(page.getByRole("tabpanel", { name: "Two" })).toContainText("Second panel");
  await expect(page.getByRole("tab", { name: "Two" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Two" }).press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "One" })).toBeFocused();

  // Menu: open, pick an item, closes.
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.getByRole("menuitem", { name: "Beta" }).click();
  await expect(page.locator("[data-picked]")).toHaveText("beta");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // Popover: open, Escape closes it and focus returns to the trigger.
  await page.getByRole("button", { name: "Open popover" }).click();
  await expect(page.getByRole("dialog", { name: "Gate popover" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Gate popover" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open popover" })).toBeFocused();

  // NumberFlow: its shadow style applied (the host would be display:inline otherwise) and its text is allowed by hash.
  await page.getByRole("button", { name: "Bump" }).click();
  const flow = page.locator("number-flow-react");
  await expect(flow).toHaveCSS("display", "inline-block");
  const styles = await flow.evaluate((el) => [...(el.shadowRoot?.querySelectorAll("style") ?? [])].map((s) => s.textContent ?? ""));
  expect(styles.length).toBeGreaterThan(0);
  const allowed = new Set(serverCspHashes());
  for (const text of styles) {
    const hash = createHash("sha256").update(text, "utf8").digest("base64");
    expect(allowed.has(hash), `NumberFlow style hash ${hash} is in the CSP`).toBe(true);
    expect(csp).toContain(`'sha256-${hash}'`);
  }

  // Let any late violation report land before the fixture checks consoleProblems.
  await page.waitForTimeout(100);
  expect(mock.consoleProblems).toEqual([]);
});
