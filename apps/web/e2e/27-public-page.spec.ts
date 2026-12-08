import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { PUBLIC_NAME, PUBLIC_PAGE, PUBLIC_SLUG, routeEmbeds } from "./fixtures/public-page";
import { expect, type MockApi, test } from "./mock-api";

// The public page (/p/:slug) as a visitor sees it: no session, no app rail, only the published share projection, the
// card downloads and embed code, a uniform "not found" for any slug that is not live, AA in both themes, no
// horizontal scroll on a phone, and nothing loaded from another origin.

test.use({ storageState: { cookies: [], origins: [] } });

const PATH = `/p/${PUBLIC_SLUG}`;
const SESSION_PATHS = /^\/api\/(me|auth|setup|session)(\/|$)/;

async function open(page: Page, mock: MockApi) {
  mock.on("GET", `/api/public/${PUBLIC_SLUG}`, () => ({ json: PUBLIC_PAGE }));
  const embeds = await routeEmbeds(page);
  await page.goto(PATH);
  await expect(page.getByRole("heading", { level: 1, name: PUBLIC_NAME })).toBeVisible();
  return embeds;
}

async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const summary = result.violations.map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.map((n) => n.target.join(" ")) }));
  expect(summary).toEqual([]);
}

test("a logged-out visitor sees the published card with no app chrome and no session calls", async ({ page, mock }) => {
  const embeds = await open(page, mock);

  await expect(page.locator(".app-rail")).toHaveCount(0);
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByText("1,234 commits in 2026.")).toBeVisible();
  await expect(page).toHaveTitle(`${PUBLIC_NAME} · 2026 · Developer Wrapped`);

  // Six readings; a lower bound reads as "≥ 64"; a zero is a zero.
  const readings = page.locator(".reading-row .reading");
  await expect(readings).toHaveCount(6);
  await expect(readings.nth(0)).toContainText("Commits");
  await expect(readings.nth(0)).toContainText("1,234");
  await expect(readings.nth(3)).toContainText("≥");
  await expect(readings.nth(3)).toContainText("64");
  await expect(readings.nth(5)).toHaveAttribute("data-state", "zero");

  // Downloads: every size in every theme, a PNG link with an SVG preview, both by relative path.
  const cards = page.locator(".public-card");
  await expect(cards).toHaveCount(9);
  const first = cards.first().locator("a");
  await expect(first).toHaveAttribute("href", `/embed/${PUBLIC_SLUG}/card.png?size=landscape`);
  await expect(first).toHaveAttribute("download", "developer-wrapped-landscape-paper.png");
  await expect(first.locator("img")).toHaveAttribute("src", `/embed/${PUBLIC_SLUG}/card.svg?size=landscape`);
  await expect(first.locator("img")).toHaveAttribute("alt", /^Developer Wrapped card for Test Developer, 2026/);
  await expect(cards.nth(1).locator("a")).toHaveAttribute("href", `/embed/${PUBLIC_SLUG}/card.png?size=landscape&theme=night`);
  await cards.last().scrollIntoViewIfNeeded();
  await expect.poll(() => embeds.filter((e) => e.includes("card.svg")).length).toBeGreaterThan(0);

  // Embed tabs: keyboard operable; snippets point at the absolute page and image URLs.
  const markdown = page.getByRole("tab", { name: "README markdown" });
  await markdown.focus();
  await expect(page.getByRole("tabpanel", { name: "README markdown" })).toContainText(`[![Open Developer Wrapped](${PUBLIC_PAGE.cards[0]?.png}`);
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "HTML" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tabpanel", { name: "HTML" })).toContainText(`<a href="http://localhost:3100/p/${PUBLIC_SLUG}">`);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tabpanel", { name: "Image URL" })).toContainText(`/embed/${PUBLIC_SLUG}/card.png?size=landscape`);

  // The record: readings, at most three repositories (private ones by ordinal only), languages.
  const repos = page.getByRole("table", { name: "Top repositories" });
  await expect(repos.locator("tbody tr")).toHaveCount(3);
  await expect(repos).toContainText("example-org/sample-app");
  await expect(repos).toContainText("Private repo #1");
  await expect(repos).toContainText("Public repo #2");
  await expect(repos).not.toContainText("example-org/fourth-repo");
  // Languages: the top three named ones, then the rest folded and the unknown part, so the shares add up to 100%.
  const languages = page.getByRole("table", { name: "Languages" }).locator("tbody tr");
  await expect(languages).toHaveText([/TypeScript\s*35%/, /C#\s*11%/, /MDX\s*2%/, /Other languages\s*52%/, /Unknown language\s*<1%/]);
  await expect(page.getByRole("table", { name: "Readings" }).locator("tbody tr")).toHaveCount(6);

  await expect(page.getByText(/Published March 14, 2026 · from a Wrapped snapshot · the owner can revoke this page/)).toBeVisible();

  const paths = mock.seen.map((r) => new URL(r.url).pathname);
  expect(paths.filter((p) => SESSION_PATHS.test(p))).toEqual([]);
  expect(paths.filter((p) => p.startsWith("/api/"))).toEqual([`/api/public/${PUBLIC_SLUG}`]);
});

test("a slug that is not live gets one uniform not-found state", async ({ page, mock }) => {
  for (const slug of [PUBLIC_SLUG, "AnotherSyntheticSlug_1"]) {
    mock.on("GET", `/api/public/${slug}`, () => ({ status: 404, json: { error: "not_found" } }));
    await page.goto(`/p/${slug}`);
    await expect(page.getByRole("heading", { level: 1, name: "Not found" })).toBeVisible();
    await expect(page.getByText("This page is not available")).toBeVisible();
    await expect(page.locator("[data-public-state=missing]")).toBeVisible();
    await expect(page.locator(".public-card")).toHaveCount(0);
  }
  await expect(page).toHaveTitle("Not found · Open Developer Wrapped");
  await audit(page);
});

for (const scheme of ["light", "dark"] as const) {
  test(`the public page passes axe in the ${scheme} scheme`, async ({ page, mock }) => {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await open(page, mock);
    await audit(page);
    await page.getByRole("tab", { name: "HTML" }).click();
    await audit(page);
  });
}

test("no horizontal scroll at 390px, and the theme menu works from the keyboard", async ({ page, mock }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, mock);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  // Every card preview, the tall story card included, is drawn whole inside its frame (letterboxed, never cropped).
  const clipped = await page.locator(".public-card-frame").evaluateAll((frames) =>
    frames
      .map((f) => {
        const img = f.querySelector("img")!;
        const a = f.getBoundingClientRect();
        const b = img.getBoundingClientRect();
        const fit = getComputedStyle(img).objectFit;
        return { ok: fit === "contain" && b.left >= a.left && b.right <= a.right + 0.5 && b.top >= a.top && b.bottom <= a.bottom + 0.5, src: img.getAttribute("src") };
      })
      .filter((r) => !r.ok),
  );
  expect(clipped).toEqual([]);

  const trigger = page.getByRole("button", { name: /Theme:/ });
  // The theme toggle's label stays on one line (one line of text is well under two line-heights tall).
  const toggleHeight = await trigger.evaluate((el) => el.getBoundingClientRect().height);
  expect(toggleHeight).toBeLessThanOrEqual(48);
  await trigger.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("zero foreign requests and zero CSP problems", async ({ page, mock, baseURL }) => {
  if (!baseURL) throw new Error("baseURL is not configured");
  await open(page, mock);
  await page.locator(".public-card").last().scrollIntoViewIfNeeded();
  const origins = new Set(mock.seen.map((r) => new URL(r.url).origin));
  expect([...origins]).toEqual([new URL(baseURL).origin]);
  expect(mock.foreign).toEqual([]);
  expect(mock.consoleProblems).toEqual([]);
});

test("the page head links the SVG and ICO favicons, and both are served", async ({ page, mock, request }) => {
  await open(page, mock);
  await expect(page.locator('link[rel="icon"][href="/favicon.svg"]')).toHaveCount(1);
  await expect(page.locator('link[rel="icon"][href="/favicon.ico"]')).toHaveCount(1);
  for (const [path, type] of [["/favicon.svg", "image/svg+xml"], ["/favicon.ico", "image/"]] as const) {
    const res = await request.get(path);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain(type);
  }
});
