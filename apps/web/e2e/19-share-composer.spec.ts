import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import type { Download, Page } from "@playwright/test";
import { PRIVATE_MARKER, PRIVATE_ORG, SHARE_REPORT_ID } from "./fixtures/share-wrapped";
import { expect, test } from "./mock-api";

// The share composer (§11.5): private repository names reach the card only when the owner ticks them, the checklist
// says what the image holds, and every export (PNG in each size, static page) is built on this device from the same
// card. The private names exist only in the composer list until revealed.

const SHARE_PATH = `/wrapped/${SHARE_REPORT_ID}/share`;
const preview = (page: Page) => page.locator("[data-share-preview]");
const card = (page: Page) => page.locator("[data-share-preview] svg[data-share-card]");
const checklist = (page: Page) => page.locator("[data-share-checklist]");

async function openComposer(page: Page): Promise<void> {
  await page.goto(SHARE_PATH);
  await expect(page.getByRole("heading", { level: 1, name: "Share this Wrapped" })).toBeVisible();
  await expect(card(page)).toBeVisible();
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
}

async function downloadBytes(download: Download): Promise<Buffer> {
  const path = await download.path();
  return readFileSync(path);
}

/** Width and height from a PNG's IHDR chunk (bytes 16-19 and 20-23, big-endian), after checking the signature. */
function pngSize(bytes: Buffer): { width: number; height: number } {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(bytes.subarray(12, 16).toString("latin1")).toBe("IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

interface DrawSource {
  /** Every SVG document handed to URL.createObjectURL, by object URL. */
  svgs: { url: string; text: string }[];
  /** The src of every image drawn on a canvas. */
  drawn: string[];
}

/**
 * Records what the PNG export draws: the SVG documents turned into object URLs and the image sources drawn on a
 * canvas. Installed before the app loads, so the export cannot draw from anything the test does not see.
 */
async function recordDrawSource(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: DrawSource = { svgs: [], drawn: [] };
    (window as unknown as { __drawSource: DrawSource }).__drawSource = seen;
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource): string => {
      const url = create(obj);
      if (obj instanceof Blob && obj.type === "image/svg+xml") {
        const entry = { url, text: "" };
        seen.svgs.push(entry);
        void obj.text().then((t) => {
          entry.text = t;
        });
      }
      return url;
    };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      const img = args[0];
      seen.drawn.push(img instanceof HTMLImageElement ? img.src : String(img));
      return (draw as (...a: unknown[]) => void).apply(this, args);
    } as typeof draw;
  });
}

async function drawSource(page: Page): Promise<DrawSource> {
  return page.evaluate(() => (window as unknown as { __drawSource: DrawSource }).__drawSource);
}

/** The visible text of an SVG document, in document order, whitespace collapsed. */
async function svgText(page: Page, svg: string): Promise<string> {
  return page.evaluate((markup) => {
    const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
    return [...doc.querySelectorAll("text")].map((t) => (t.textContent ?? "").replace(/\s+/g, " ").trim()).join("|");
  }, svg);
}

async function previewText(page: Page): Promise<string> {
  return card(page).evaluate((el) => [...el.querySelectorAll("text")].map((t) => (t.textContent ?? "").replace(/\s+/g, " ").trim()).join("|"));
}

/** Clicks Download PNG and returns the PNG bytes and the SVG the PNG was drawn from. */
async function downloadPng(page: Page): Promise<{ filename: string; bytes: Buffer; svg: string }> {
  const start = await drawSource(page);
  const before = start.svgs.length;
  const drawnBefore = start.drawn.length;
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download PNG" }).click()]);
  const bytes = await downloadBytes(download);
  await expect.poll(async () => (await drawSource(page)).svgs.slice(before).map((x) => x.text.length > 0)).toEqual([true]);
  const seen = await drawSource(page);
  const source = seen.svgs[before];
  if (source === undefined) throw new Error("the PNG export made no SVG object URL");
  // The canvas drew exactly that SVG, and nothing else.
  expect(seen.drawn.slice(drawnBefore)).toEqual([source.url]);
  return { filename: download.suggestedFilename(), bytes, svg: source.text };
}

test("the default preview holds no private name; the names appear only in the reveal list", async ({ page, mock }) => {
  await openComposer(page);
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).map((c) => c.search.toString())).toEqual([""]);

  const html = await preview(page).innerHTML();
  expect(html).not.toContain(PRIVATE_MARKER);
  expect(html).not.toContain(PRIVATE_ORG);
  await expect(card(page)).not.toHaveAttribute("aria-label", new RegExp(PRIVATE_MARKER));
  await expect(card(page)).not.toHaveAttribute("aria-label", new RegExp(PRIVATE_ORG));
  await expect(card(page)).toHaveAttribute("aria-label", /Private repo #1/);
  await expect(card(page)).toHaveAttribute("aria-label", /Private repo #2/);
  await expect(checklist(page)).not.toContainText(PRIVATE_MARKER);
  await expect(checklist(page)).not.toContainText(PRIVATE_ORG);
  await expect(checklist(page)).toContainText("Private repository owners: hidden");
  await expect(checklist(page)).toContainText("Private repository names: hidden (2)");
  await expect(checklist(page)).toContainText("Activity pattern: hidden because private repositories contributed");

  // Outside the reveal list, nothing on the page carries a private name.
  const reveal = page.locator("[data-share-reveal]");
  await expect(reveal).toContainText(`${PRIVATE_MARKER}-1`);
  await expect(reveal).toContainText(`${PRIVATE_MARKER}-2`);
  await expect(reveal).toContainText(PRIVATE_ORG);
  const outside = await page.evaluate((secrets) => {
    const root = document.querySelector("[data-share-root]");
    if (!root) return ["no share root"];
    const copy = root.cloneNode(true) as Element;
    copy.querySelector("[data-share-reveal]")?.remove();
    return secrets.filter((x) => copy.outerHTML.includes(x));
  }, [PRIVATE_MARKER, PRIVATE_ORG]);
  expect(outside).toEqual([]);
});

test("revealing #1 shows only that name and the checklist follows", async ({ page, mock }) => {
  await openComposer(page);
  await page.getByRole("checkbox", { name: `Show name of Private repo #1 (${PRIVATE_MARKER}-1)` }).check();
  await expect(checklist(page)).toContainText("Private repository names: 1 of 2 shown");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).map((c) => c.search.toString())).toEqual(["", "reveal=1"]);

  const html = await preview(page).innerHTML();
  expect(html).toContain(`${PRIVATE_MARKER}-1`);
  expect(html).not.toContain(`${PRIVATE_MARKER}-2`);
  expect(html).toContain("Private repo #2");
  expect(html).not.toContain("Private repo #1");
  expect(html).not.toContain(PRIVATE_ORG);
  await expect(checklist(page)).not.toContainText(PRIVATE_MARKER);

  // Unticking goes back to the default query and the name leaves the card again.
  await page.getByRole("checkbox", { name: `Show name of Private repo #1 (${PRIVATE_MARKER}-1)` }).uncheck();
  await expect(checklist(page)).toContainText("Private repository names: hidden (2)");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  expect(await preview(page).innerHTML()).not.toContain(PRIVATE_MARKER);
});

test("each option sends only its own query parameter and the checklist reflects it", async ({ page, mock }) => {
  await openComposer(page);
  const steps: { label: string; query: string; line: string }[] = [
    { label: "Hide public repository names", query: "hidePublic=1", line: "Public repository names: hidden" },
    { label: "Show organisation of private repositories", query: "revealOrgs=1", line: "Private repository owners: shown as organisation labels" },
    { label: "Round counts", query: "round=1", line: "Counts: rounded" },
    { label: "Use initials instead of name", query: "initials=1", line: "Name: initials only" },
    { label: "Hide provider split", query: "hideProviders=1", line: "Provider split: hidden" },
  ];
  for (const step of steps) {
    const box = page.getByRole("checkbox", { name: step.label, exact: true });
    await box.check();
    await expect(checklist(page)).toContainText(step.line);
    await expect(preview(page)).toHaveAttribute("aria-busy", "false");
    expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).at(-1)?.search.toString()).toBe(step.query);
    // Positive control for the owner checks elsewhere: with this option the card does render the private owner.
    if (step.query === "revealOrgs=1") expect(await preview(page).innerHTML()).toContain(PRIVATE_ORG);
    await box.uncheck();
    await expect(checklist(page)).not.toContainText(step.line);
    await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  }
  await page.getByRole("radio", { name: "Show", exact: true }).check();
  await expect(checklist(page)).toContainText("Activity pattern: shown");
  await expect(card(page)).toHaveAttribute("aria-label", /Activity/);
  await page.getByRole("radio", { name: "Hide", exact: true }).check();
  await expect(checklist(page)).toContainText("Activity pattern: hidden");
  await expect(checklist(page)).not.toContainText("Activity pattern: shown");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).slice(-2).map((c) => c.search.toString())).toEqual(["activity=show", "activity=hide"]);
  // Nothing on the card ever came from an option the test did not set up (unmatched queries fail the run).
  expect(await preview(page).innerHTML()).not.toContain(PRIVATE_MARKER);
});

test("the PNG has the pixel size of each format, is drawn from the previewed card, and holds no private name", async ({ page }) => {
  await recordDrawSource(page);
  await openComposer(page);
  const sizes = [
    { radio: "Story 1080×1920", size: "story", width: 1080, height: 1920 },
    { radio: "Landscape 1200×630", size: "landscape", width: 1200, height: 630 },
    { radio: "Square 1080×1080", size: "square", width: 1080, height: 1080 },
  ] as const;
  for (const s of sizes) {
    await page.getByRole("radio", { name: s.radio }).check();
    await expect(card(page)).toHaveAttribute("data-share-card", s.size);
    await expect(card(page)).toHaveAttribute("viewBox", `0 0 ${s.width} ${s.height}`);
    const png = await downloadPng(page);
    expect(png.filename).toBe(`odw-wrapped-2025-${s.size}.png`);
    expect(pngSize(png.bytes)).toEqual({ width: s.width, height: s.height });
    // The SVG the canvas drew is the card in this format, with the same text as the preview and no private name.
    expect(png.svg).toContain(`viewBox="0 0 ${s.width} ${s.height}"`);
    const shown = await previewText(page);
    expect(shown).toContain("Private repo #1");
    expect(await svgText(page, png.svg)).toBe(shown);
    expect(png.svg).not.toContain(PRIVATE_MARKER);
    expect(png.svg).not.toContain(PRIVATE_ORG);
  }

  // Positive control: once #1 is revealed, the drawn SVG carries that name, and still not the other one or its owner.
  await page.getByRole("checkbox", { name: `Show name of Private repo #1 (${PRIVATE_MARKER}-1)` }).check();
  await expect(checklist(page)).toContainText("Private repository names: 1 of 2 shown");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  const revealed = await downloadPng(page);
  expect(revealed.svg).toContain(`${PRIVATE_MARKER}-1`);
  expect(revealed.svg).not.toContain(`${PRIVATE_MARKER}-2`);
  expect(revealed.svg).not.toContain(PRIVATE_ORG);
  expect(await svgText(page, revealed.svg)).toBe(await previewText(page));
  await expect(page.locator("[data-share-root] .error")).toHaveCount(0);
});

test("the static share page holds no private name and no script", async ({ page }) => {
  await openComposer(page);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export static share page" }).click()]);
  expect(download.suggestedFilename()).toBe("odw-wrapped-2025.html");
  const html = (await downloadBytes(download)).toString("utf8");
  expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
  expect(html).not.toContain(PRIVATE_MARKER);
  expect(html).not.toContain(PRIVATE_ORG);
  expect(html.toLowerCase()).not.toContain("<script");
  expect(html).toContain(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
  );
  expect(html).toContain("<svg");
  expect(html).toContain("Private repo #1");
});

test("the composer has no WCAG 2.1 AA violations, light and dark", async ({ page }) => {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await openComposer(page);
    const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(result.violations.map((v) => ({ scheme, id: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }))).toEqual([]);
  }
});

test("an unknown report, a stale snapshot and an unreadable one each explain what to do", async ({ page, mock }) => {
  await page.goto("/wrapped/wr-missing/share");
  await expect(page.getByRole("alert")).toContainText("This Wrapped was not found");
  await expect(page.getByRole("button", { name: "Download PNG" })).toBeDisabled();

  for (const code of ["snapshot_stale", "snapshot_unreadable"]) {
    mock.on("GET", `/api/share/${SHARE_REPORT_ID}`, () => ({ status: 409, json: { error: code } }));
    await page.goto(SHARE_PATH);
    const problem = page.locator("[data-share-stale]");
    await expect(problem).toBeVisible();
    await expect(problem.getByRole("link", { name: "Create a fresh Wrapped" })).toHaveAttribute("href", "/wrapped");
    await expect(page.locator("[data-share-preview] svg")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Export static share page" })).toBeDisabled();
  }
});

test("the Wrapped list links each snapshot to its composer, and the composer links back", async ({ page, mock }) => {
  mock.wrappedList = {
    ...mock.wrappedList,
    reports: [{ id: SHARE_REPORT_ID, kind: "wrapped", periodLabel: "2025", periodStart: "2025-01-01", periodEnd: "2025-12-31", createdAt: "2026-01-02T10:00:00.000Z" }],
  };
  await page.goto("/wrapped");
  const share = page.getByRole("link", { name: "Share Wrapped 2025", exact: true });
  await expect(share).toHaveAttribute("href", SHARE_PATH);
  await share.click();
  await expect(page).toHaveURL(new RegExp(`${SHARE_PATH}$`));
  await expect(card(page)).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to this Wrapped" })).toHaveAttribute("href", `/wrapped/${SHARE_REPORT_ID}`);
});
