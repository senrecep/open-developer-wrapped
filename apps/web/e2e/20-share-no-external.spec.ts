import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { SHARE_REPORT_ID } from "./fixtures/share-wrapped";
import { documentFontFamilies, expect, SELF_HOSTED_FONT_FAMILIES, test } from "./mock-api";

// Privacy (§11.5, §13.8): the composer and the data settings screen load nothing from another origin, use no inline
// style, no third-party web font (only the self-hosted families), and are served under the server's CSP. The exported
// static page is self-contained: opened in a fresh browser context it makes no request at all.

const SHARE_PATH = `/wrapped/${SHARE_REPORT_ID}/share`;

/** The CSP the server sends, read from apps/server/src/http/security.ts (the directives joined with "; "). */
function serverCsp(): string {
  const source = readFileSync(resolve(import.meta.dirname, "../../server/src/http/security.ts"), "utf8");
  const block = /export const CONTENT_SECURITY_POLICY = \[([\s\S]*?)\]\.join\('; '\);/.exec(source)?.[1];
  if (!block) throw new Error("CONTENT_SECURITY_POLICY not found in security.ts");
  const directives = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
  expect(directives.length).toBeGreaterThan(5);
  return directives.join("; ");
}

async function openComposer(page: Page): Promise<string | null> {
  const response = await page.goto(SHARE_PATH);
  await expect(page.locator("[data-share-preview] img[data-share-card]")).toBeVisible();
  await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
  return response?.headers()["content-security-policy"] ?? null;
}

test("the composer only talks to its own origin, has no inline style or web font, and runs under the server CSP", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  const origin = new URL(baseURL).origin;
  const csp = serverCsp();
  expect(csp).toBe(
    "default-src 'self'; script-src 'self'; style-src 'self' 'sha256-HR6/MuuYfB8aijiNP5MPm3YOR8WqVmL7UkE3Q8OslTs='; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );

  expect(await openComposer(page)).toBe(csp);
  // Every size, every theme, an option and every download: still nothing foreign, no style attribute under the root.
  for (const tab of ["Wide", "Square", "Story"]) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    for (const theme of ["Night", "Survey", "Paper"]) {
      await page.getByRole("radio", { name: theme, exact: true }).check();
      await expect(page.locator("[data-share-preview] img[data-share-card]")).toBeVisible();
      expect(await page.locator("[data-share-root] [style]").count()).toBe(0);
    }
  }
  await page.getByRole("radio", { name: "Show", exact: true }).check();
  await expect(page.locator("[data-share-checklist]")).toContainText("Activity pattern: shown");
  await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
  expect(await page.locator("[data-share-root] [style]").count()).toBe(0);
  for (const [button, ext] of [["Download PNG", /\.png$/], ["Download SVG", /\.svg$/], ["Download HTML", /\.html$/]] as const) {
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: button, exact: true }).click()]);
    expect(download.suggestedFilename()).toMatch(ext);
  }
  expect(await page.locator("[data-share-root] [style]").count()).toBe(0);

  // Same-origin only: the PNG comes from this server; the preview data: URI and download blob: URLs never leave the browser.
  const origins = [...new Set(mock.seen.map((r) => r.url).filter((u) => !/^(blob|data):/.test(u)).map((u) => new URL(u).origin))];
  expect(origins).toEqual([origin]);
  expect(mock.seen.filter((r) => r.url.includes("/card.png")).every((r) => new URL(r.url).origin === origin)).toBe(true);
  expect(mock.foreign).toEqual([]);
  expect(mock.consoleProblems).toEqual([]);
  expect(await documentFontFamilies(page)).toEqual([...SELF_HOSTED_FONT_FAMILIES]);
});

test("the data settings screen is served under the same CSP with no inline style", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  const response = await page.goto("/settings/data");
  await expect(page.getByRole("heading", { level: 1, name: "Data settings" })).toBeVisible();
  expect(response?.headers()["content-security-policy"]).toBe(serverCsp());
  expect(await page.locator("[data-data-settings] [style]").count()).toBe(0);
  expect([...new Set(mock.seen.map((r) => new URL(r.url).origin))]).toEqual([new URL(baseURL).origin]);
  expect(await documentFontFamilies(page)).toEqual([...SELF_HOSTED_FONT_FAMILIES]);
});

for (const file of ["HTML", "SVG"] as const) {
  test(`the downloaded ${file} makes no request when opened on its own`, async ({ page, browser }) => {
    await openComposer(page);
    // Activity shown makes the richest card: the activity strip on top of everything else.
    await page.getByRole("radio", { name: "Show", exact: true }).check();
    await expect(page.locator("[data-share-checklist]")).toContainText("Activity pattern: shown");
    await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: `Download ${file}`, exact: true }).click()]);
    const body = readFileSync(await download.path(), "utf8");

    const context = await browser.newContext();
    try {
      const requests: string[] = [];
      await context.route("**/*", (route) => {
        requests.push(route.request().url());
        return route.abort("blockedbyclient");
      });
      const viewer = await context.newPage();
      const problems: string[] = [];
      viewer.on("console", (m) => {
        if (m.type() === "error") problems.push(m.text());
      });
      viewer.on("pageerror", (e) => problems.push(e.message));
      viewer.on("request", (r) => {
        if (!/^data:/.test(r.url()) && !requests.includes(r.url())) requests.push(r.url());
      });
      await viewer.setContent(body, { waitUntil: "load" });
      const shown = viewer.locator(file === "HTML" ? "main img" : "svg").first();
      await expect(shown).toBeVisible();
      // The card is drawn: its bounding box is not empty, and an <img> decoded its PNG.
      const box = await shown.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThan(file === "HTML" ? 0 : 100);
      expect(box?.height ?? 0).toBeGreaterThan(file === "HTML" ? 0 : 100);
      if (file === "HTML") {
        expect(await shown.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
        await expect(viewer.locator("main dl dt").first()).toHaveText("Commits");
      }
      expect(await viewer.locator("script").count()).toBe(0);
      // The HTML page uses system fonts. The SVG carries the card's own faces as data: URIs (no request below), and
      // only those families.
      const families = await viewer.evaluate(() => [...new Set([...document.fonts].map((f) => f.family.replace(/^["']|["']$/g, "")))].sort());
      expect(families).toEqual(file === "HTML" ? [] : ["Fraunces", "IBM Plex Mono", "IBM Plex Sans"]);
      expect(requests).toEqual([]);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
