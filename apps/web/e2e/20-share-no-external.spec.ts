import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { SHARE_REPORT_ID } from "./fixtures/share-wrapped";
import { expect, test } from "./mock-api";

// Privacy (§11.5, §13.8): the composer and the data settings screen load nothing from another origin, use no inline
// style, no web font, and are served under the server's CSP. The exported static page is self-contained: opened in
// a fresh browser context it makes no request at all.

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
  await expect(page.locator("[data-share-preview] svg[data-share-card]")).toBeVisible();
  await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
  return response?.headers()["content-security-policy"] ?? null;
}

test("the composer only talks to its own origin, has no inline style or web font, and runs under the server CSP", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  const origin = new URL(baseURL).origin;
  const csp = serverCsp();
  expect(csp).toBe(
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );

  expect(await openComposer(page)).toBe(csp);
  // Every size, every option and both exports: still nothing foreign, no style attribute anywhere under the root.
  for (const radio of ["Landscape 1200×630", "Square 1080×1080", "Story 1080×1920"]) {
    await page.getByRole("radio", { name: radio }).check();
    expect(await page.locator("[data-share-root] [style]").count()).toBe(0);
  }
  await page.getByRole("radio", { name: "Show", exact: true }).check();
  await expect(page.locator("[data-share-checklist]")).toContainText("Activity pattern: shown");
  await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
  expect(await page.locator("[data-share-root] [style]").count()).toBe(0);
  const [png] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download PNG" }).click()]);
  expect(png.suggestedFilename()).toMatch(/\.png$/);
  const [html] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export static share page" }).click()]);
  expect(html.suggestedFilename()).toMatch(/\.html$/);
  expect(await page.locator("[data-share-root] [style]").count()).toBe(0);

  // Same-origin only; the PNG export's blob: URL never leaves the browser.
  const origins = [...new Set(mock.seen.map((r) => r.url).filter((u) => !/^(blob|data):/.test(u)).map((u) => new URL(u).origin))];
  expect(origins).toEqual([origin]);
  expect(mock.foreign).toEqual([]);
  expect(mock.consoleProblems).toEqual([]);
  expect(await page.evaluate(() => [...document.fonts].length)).toBe(0);
});

test("the data settings screen is served under the same CSP with no inline style", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  const response = await page.goto("/settings/data");
  await expect(page.getByRole("heading", { level: 1, name: "Data settings" })).toBeVisible();
  expect(response?.headers()["content-security-policy"]).toBe(serverCsp());
  expect(await page.locator("[data-data-settings] [style]").count()).toBe(0);
  expect([...new Set(mock.seen.map((r) => new URL(r.url).origin))]).toEqual([new URL(baseURL).origin]);
  expect(await page.evaluate(() => [...document.fonts].length)).toBe(0);
});

test("the exported static page makes no request when opened on its own", async ({ page, browser }) => {
  await openComposer(page);
  // Activity shown makes the richest card: the heatmap and the hour bars on top of everything else.
  await page.getByRole("radio", { name: "Show", exact: true }).check();
  await expect(page.locator("[data-share-checklist]")).toContainText("Activity pattern: shown");
  await expect(page.locator("[data-share-preview]")).toHaveAttribute("aria-busy", "false");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export static share page" }).click()]);
  const html = readFileSync(await download.path(), "utf8");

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
      if (!requests.includes(r.url())) requests.push(r.url());
    });
    await viewer.setContent(html, { waitUntil: "load" });
    await expect(viewer.locator("main svg")).toBeVisible();
    // The card is drawn: its bounding box is not empty.
    const box = await viewer.locator("main svg").boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(100);
    expect(box?.height ?? 0).toBeGreaterThan(100);
    expect(await viewer.locator("script").count()).toBe(0);
    expect(await viewer.evaluate(() => [...document.fonts].length)).toBe(0);
    expect(requests).toEqual([]);
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
});
