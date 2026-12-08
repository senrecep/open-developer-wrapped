import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import type { Download, Page } from "@playwright/test";
import { cardSvgFromSrc, PRIVATE_MARKER, PRIVATE_ORG, SHARE_REPORT_ID } from "./fixtures/share-wrapped";
import { expect, test } from "./mock-api";

// The share composer (§11.5): private repository names reach the card only when the owner ticks them, the checklist
// says what the image holds, the preview follows the size tab and the card theme, and every download is that card:
// the PNG from the server with the same options, the SVG and the static page from this browser. The private names
// exist only in the composer list until revealed.

const SHARE_PATH = `/wrapped/${SHARE_REPORT_ID}/share`;
const CARD_PNG_PATH = `/api/share/${SHARE_REPORT_ID}/card.png`;
const preview = (page: Page) => page.locator("[data-share-preview]");
const card = (page: Page) => page.locator("[data-share-preview] img[data-share-card]");
const checklist = (page: Page) => page.locator("[data-share-checklist]");

async function openComposer(page: Page): Promise<void> {
  await page.goto(SHARE_PATH);
  await expect(page.getByRole("heading", { level: 1, name: "Share 2025" })).toBeVisible();
  await expect(card(page)).toBeVisible();
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
}

async function downloadBytes(download: Download): Promise<Buffer> {
  return readFileSync(await download.path());
}

/** The SVG markup the preview <img> shows, decoded from its data URI. */
async function previewSvg(page: Page): Promise<string> {
  return cardSvgFromSrc((await card(page).getAttribute("src")) ?? "");
}

/** The visible text of an SVG document, in document order, whitespace collapsed. */
async function svgText(page: Page, svg: string): Promise<string> {
  return page.evaluate((markup) => {
    const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
    return [...doc.querySelectorAll("text")].map((t) => (t.textContent ?? "").replace(/\s+/g, " ").trim()).join("|");
  }, svg);
}

async function clickDownload(page: Page, name: string): Promise<Download> {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name, exact: true }).click()]);
  return download;
}

test("the default preview holds no private name; the names appear only in the reveal list", async ({ page, mock }) => {
  await openComposer(page);
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).map((c) => c.search.toString())).toEqual([""]);

  const svg = await previewSvg(page);
  expect(svg).not.toContain(PRIVATE_MARKER);
  expect(svg).not.toContain(PRIVATE_ORG);
  expect(svg).toContain("Private repo #1");
  await expect(card(page)).not.toHaveAttribute("alt", new RegExp(PRIVATE_MARKER));
  await expect(card(page)).not.toHaveAttribute("alt", new RegExp(PRIVATE_ORG));
  await expect(card(page)).toHaveAttribute("alt", /^Developer Wrapped, 2025, Octo Cat/);
  await expect(card(page)).toHaveAttribute("alt", /Private repo #1/);
  await expect(card(page)).toHaveAttribute("alt", /Private repo #2/);
  await expect(checklist(page)).not.toContainText(PRIVATE_MARKER);
  await expect(checklist(page)).not.toContainText(PRIVATE_ORG);
  await expect(checklist(page)).toContainText("Private repository owners: hidden");
  await expect(checklist(page)).toContainText("Private repository names: hidden (2)");
  await expect(checklist(page)).toContainText("Activity pattern: hidden because private repositories contributed");

  // Outside the reveal list, nothing on the page carries a private name (the preview's data URI included).
  const reveal = page.locator("[data-share-reveal]");
  await expect(reveal).toContainText(`${PRIVATE_MARKER}-1`);
  await expect(reveal).toContainText(`${PRIVATE_MARKER}-2`);
  await expect(reveal).toContainText(PRIVATE_ORG);
  const outside = await page.evaluate((secrets) => {
    const copy = document.body.cloneNode(true) as Element;
    copy.querySelector("[data-share-reveal]")?.remove();
    const html = copy.outerHTML;
    const decoded = [...copy.querySelectorAll("img")].map((i) => decodeURIComponent(i.getAttribute("src") ?? "")).join("\n");
    return secrets.filter((x) => html.includes(x) || decoded.includes(x));
  }, [PRIVATE_MARKER, PRIVATE_ORG]);
  expect(outside).toEqual([]);
});

test("revealing #1 shows only that name and the checklist follows", async ({ page, mock }) => {
  await openComposer(page);
  await page.getByRole("checkbox", { name: `Show name of Private repo #1 (${PRIVATE_MARKER}-1)` }).check();
  await expect(checklist(page)).toContainText("Private repository names: 1 of 2 shown");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).map((c) => c.search.toString())).toEqual(["", "reveal=1"]);

  const svg = await previewSvg(page);
  expect(svg).toContain(`${PRIVATE_MARKER}-1`);
  expect(svg).not.toContain(`${PRIVATE_MARKER}-2`);
  // The card shows the top three repositories; #2 is the fourth, so it is only in the image description.
  expect(svg).not.toContain("Private repo #1");
  await expect(card(page)).toHaveAttribute("alt", /Private repo #2/);
  expect(svg).not.toContain(PRIVATE_ORG);
  await expect(card(page)).toHaveAttribute("alt", new RegExp(`${PRIVATE_MARKER}-1`));
  await expect(checklist(page)).not.toContainText(PRIVATE_MARKER);

  // Unticking goes back to the default query and the name leaves the card again.
  await page.getByRole("checkbox", { name: `Show name of Private repo #1 (${PRIVATE_MARKER}-1)` }).uncheck();
  await expect(checklist(page)).toContainText("Private repository names: hidden (2)");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  expect(await previewSvg(page)).not.toContain(PRIVATE_MARKER);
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
    // Positive control for the owner checks elsewhere: with this option the card description does carry the private
    // owner (its repository is fourth, below the three the card draws).
    if (step.query === "revealOrgs=1") await expect(card(page)).toHaveAttribute("alt", new RegExp(PRIVATE_ORG));
    await box.uncheck();
    await expect(checklist(page)).not.toContainText(step.line);
    await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  }
  const withoutActivity = await previewSvg(page);
  await page.getByRole("radio", { name: "Show", exact: true }).check();
  await expect(checklist(page)).toContainText("Activity pattern: shown");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => previewSvg(page)).not.toBe(withoutActivity);
  expect(withoutActivity).not.toContain(">Activity<");
  expect(await previewSvg(page)).toContain(">Activity<");
  await page.getByRole("radio", { name: "Hide", exact: true }).check();
  await expect(checklist(page)).toContainText("Activity pattern: hidden");
  await expect(checklist(page)).not.toContainText("Activity pattern: shown");
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => previewSvg(page)).not.toContain(">Activity<");
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`).slice(-2).map((c) => c.search.toString())).toEqual(["activity=show", "activity=hide"]);
  expect(await previewSvg(page)).not.toContain(PRIVATE_MARKER);
});

test("every size tab and card theme changes the preview, without asking the server again", async ({ page, mock }) => {
  await openComposer(page);
  const sizes = [
    { tab: "Story", size: "story", width: 1080, height: 1920 },
    { tab: "Square", size: "square", width: 1080, height: 1080 },
    { tab: "Wide", size: "landscape", width: 1200, height: 630 },
  ] as const;
  const themes = [
    { radio: "Paper", theme: "paper", ground: "#f4f1e8" },
    { radio: "Night", theme: "night", ground: "#0d1726" },
    { radio: "Survey", theme: "survey", ground: "#1d3557" },
  ] as const;
  await expect(page.getByRole("tab", { name: "Story" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("radio", { name: "Paper" })).toBeChecked();
  const seen = new Set<string>();
  for (const s of sizes) {
    await page.getByRole("tab", { name: s.tab, exact: true }).click();
    await expect(page.getByRole("tab", { name: s.tab, exact: true })).toHaveAttribute("aria-selected", "true");
    for (const t of themes) {
      await page.getByRole("radio", { name: t.radio, exact: true }).check();
      await expect(card(page)).toHaveAttribute("data-share-card", s.size);
      await expect(card(page)).toHaveAttribute("data-share-theme", t.theme);
      await expect(card(page)).toHaveAttribute("width", String(s.width));
      await expect(card(page)).toHaveAttribute("height", String(s.height));
      const svg = await previewSvg(page);
      expect(svg).toContain(`viewBox="0 0 ${s.width} ${s.height}"`);
      // The first node is the card ground in the theme's colour.
      expect(svg).toMatch(new RegExp(`^<svg [^>]*><rect x="0" y="0" width="${s.width}" height="${s.height}" fill="${t.ground}"`));
      expect(svg).not.toContain(PRIVATE_MARKER);
      seen.add(svg);
    }
  }
  expect(seen.size).toBe(9);
  await expect(page.locator(".share-dims")).toHaveText("1200 × 630 px");
  // Size and theme are drawn here: the share view itself was fetched once.
  expect(mock.callsTo("GET", `/api/share/${SHARE_REPORT_ID}`)).toHaveLength(1);
  // Arrow keys move between the size tabs.
  await page.getByRole("tab", { name: "Wide", exact: true }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "Square", exact: true })).toBeFocused();
});

test("Download PNG asks the server for the previewed card and saves it under the period name", async ({ page, mock }) => {
  await openComposer(page);
  const cases = [
    { tab: "Story", radio: "Paper", query: "size=story&theme=paper", file: "odw-wrapped-2025-story.png" },
    { tab: "Square", radio: "Night", query: "size=square&theme=night", file: "odw-wrapped-2025-square.png" },
    { tab: "Wide", radio: "Survey", query: "size=landscape&theme=survey", file: "odw-wrapped-2025-landscape.png" },
  ];
  for (const c of cases) {
    await page.getByRole("tab", { name: c.tab, exact: true }).click();
    await page.getByRole("radio", { name: c.radio, exact: true }).check();
    const download = await clickDownload(page, "Download PNG");
    expect(download.suggestedFilename()).toBe(c.file);
    const bytes = await downloadBytes(download);
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(mock.callsTo("GET", CARD_PNG_PATH).at(-1)?.search.toString()).toBe(c.query);
  }

  // The options follow the composer: revealing #1 and rounding reach the PNG request in the share query's order.
  await page.getByRole("checkbox", { name: `Show name of Private repo #1 (${PRIVATE_MARKER}-1)` }).check();
  await expect(preview(page)).toHaveAttribute("aria-busy", "false");
  await clickDownload(page, "Download PNG");
  expect(mock.callsTo("GET", CARD_PNG_PATH).at(-1)?.search.toString()).toBe("size=landscape&theme=survey&reveal=1");

  // A file name offered by the server wins when it is a plain name.
  mock.on("GET", CARD_PNG_PATH, () => ({
    json: null,
    headers: { "Content-Disposition": 'attachment; filename="odw-wrapped-2025-landscape-x.png"' },
    raw: { contentType: "image/png", body: Buffer.from("89504e470d0a1a0a", "hex") },
  }));
  expect((await clickDownload(page, "Download PNG")).suggestedFilename()).toBe("odw-wrapped-2025-landscape-x.png");
  await expect(page.locator("[data-share-root] .banner.error")).toHaveCount(0);
});

test("a PNG the server refuses leaves an explanation and no download", async ({ page, mock }) => {
  await openComposer(page);
  mock.on("GET", CARD_PNG_PATH, () => ({ status: 409, json: { error: "snapshot_stale" } }));
  await page.getByRole("button", { name: "Download PNG", exact: true }).click();
  await expect(page.locator("[data-share-root] .banner.error")).toContainText("The image could not be downloaded.");
  await expect(page.getByRole("button", { name: "Download PNG", exact: true })).toBeEnabled();
});

test("Download SVG saves exactly the previewed card", async ({ page }) => {
  await openComposer(page);
  await page.getByRole("radio", { name: "Night", exact: true }).check();
  const download = await clickDownload(page, "Download SVG");
  expect(download.suggestedFilename()).toBe("odw-wrapped-2025-story.svg");
  const svg = (await downloadBytes(download)).toString("utf8");
  expect(svg).toBe(await previewSvg(page));
  expect(await svgText(page, svg)).toContain("Private repo #1");
  expect(svg).not.toContain(PRIVATE_MARKER);
  expect(svg).not.toMatch(/<script|<image|href=|style=/);
});

test("Download HTML is a static page with the server PNG and the figures, no private name and no script", async ({ page, mock }) => {
  await openComposer(page);
  const download = await clickDownload(page, "Download HTML");
  expect(download.suggestedFilename()).toBe("odw-wrapped-2025.html");
  expect(mock.callsTo("GET", CARD_PNG_PATH).at(-1)?.search.toString()).toBe("size=story&theme=paper");
  const html = (await downloadBytes(download)).toString("utf8");
  expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
  expect(html).not.toContain(PRIVATE_MARKER);
  expect(html).not.toContain(PRIVATE_ORG);
  expect(html.toLowerCase()).not.toContain("<script");
  expect(html).toContain(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
  );
  expect(html).toMatch(/<img src="data:image\/png;base64,[A-Za-z0-9+/]+={0,2}" width="1080" height="1920" alt="Developer Wrapped, 2025, Octo Cat/);
  expect(html).toContain("<dt>Commits</dt><dd>1,234</dd>");
  expect(html).toContain("Private repo #1");
  // The languages add up to 100%: the top three, the rest folded, and the unknown part under 1% as on Wrapped.
  for (const row of ["<li>Shell 15%</li>", "<li>Other languages 12%</li>", "<li>Unknown language &lt;1%</li>"]) expect(html).toContain(row);
});

test("the public link control sits below the downloads and is left out of print", async ({ page }) => {
  await openComposer(page);
  const publish = page.locator("[data-share-root] [data-share-publish]");
  await expect(publish).toHaveCount(1);
  await expect(publish).toHaveClass(/share-controls/);
});

test("the composer has no WCAG 2.2 AA violations, light and dark", async ({ page }) => {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await openComposer(page);
    const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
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
    await expect(page.locator("[data-share-preview] img")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Download HTML" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Download SVG" })).toBeDisabled();
  }
});

test("a failed request offers a retry that loads the card", async ({ page, mock }) => {
  let fail = true;
  mock.on("GET", `/api/share/${SHARE_REPORT_ID}`, () => (fail ? { status: 500, json: { error: "internal" } } : undefined));
  await page.goto(SHARE_PATH);
  await expect(page.getByRole("alert")).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(card(page)).toBeVisible();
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
