import type { Page } from "@playwright/test";
import type { LanguageName, RevealedName, ShareFigure, ShareOptions, ShareViewModel } from "@odw/reports/share";
import type { PublicationView, PublicPageResponse } from "../../src/api-client/public";

// Synthetic public page and publication answers for specs 10, 26 and 27. Everything here is made up: the slug is 22
// URL-safe characters like a real one, and the names are fictional. The page carries only the share projection.

export const PUBLIC_SLUG = "SyntheticSlug0123456_x";
export const PUBLIC_ORIGIN = "http://localhost:3100";
export const PUBLIC_NAME = "Test Developer";

/** DEFAULT_SHARE_OPTIONS, spelled out (the e2e runner imports types only from the workspace packages). */
export const DEFAULT_OPTIONS: ShareOptions = {
  revealPrivateOrdinals: [],
  hidePublicNames: false,
  revealPrivateOrgs: false,
  roundCounts: false,
  activity: "auto",
  initials: false,
  hideProviders: false,
};

const name = (s: string) => s as RevealedName;
const lang = (s: string) => s as LanguageName;
const exact = (value: number, lowerBound = false): ShareFigure => ({ kind: "exact", value, lowerBound });

export const PUBLIC_SHARE: ShareViewModel = {
  schemaVersion: 1,
  reportKind: "wrapped",
  period: { kind: "year", start: { year: 2026, month: 1, day: 1 }, end: { year: 2026, month: 12, day: 31 } },
  identity: { kind: "name", text: name(PUBLIC_NAME) },
  quiet: false,
  kpis: [
    { id: "commits", figure: exact(1234) },
    { id: "active_days", figure: exact(187) },
    { id: "longest_streak", figure: exact(21) },
    { id: "prs_opened", figure: exact(64, true) },
    { id: "prs_merged", figure: exact(58) },
    { id: "reviews_given", figure: exact(0) },
  ],
  topRepos: [
    { position: 1, name: { kind: "public", name: name("example-org/sample-app") }, commits: exact(612), sharePermille: 496 },
    { position: 2, name: { kind: "private", ordinal: 1, org: null }, commits: exact(400), sharePermille: 324 },
    { position: 3, name: { kind: "public_hidden", ordinal: 2 }, commits: exact(150), sharePermille: 122 },
    { position: 4, name: { kind: "public", name: name("example-org/fourth-repo") }, commits: exact(72), sharePermille: 58 },
  ],
  languages: [
    { name: lang("TypeScript"), sharePermille: 350, kind: "language" },
    { name: lang("C#"), sharePermille: 110, kind: "language" },
    { name: lang("MDX"), sharePermille: 20, kind: "language" },
    { name: lang("Other languages"), sharePermille: 520, kind: "other" },
    { name: lang("Unknown language"), sharePermille: 0, kind: "unknown" },
  ],
  archetype: null,
  providers: null,
  activity: null,
  redaction: {
    privateRepoCount: 1,
    privateNamesRevealed: 0,
    privateOwnersInNames: 0,
    privateOwnerLabels: 0,
    publicNamesHidden: false,
    countsRounded: false,
    activityHidden: true,
    activityHiddenReason: "private_repos",
    providersHidden: false,
    initials: false,
  },
};

const cardUrl = (ext: "svg" | "png", size: string) => `${PUBLIC_ORIGIN}/embed/${PUBLIC_SLUG}/card.${ext}?size=${size}`;

export const PUBLIC_PAGE: PublicPageResponse = {
  slug: PUBLIC_SLUG,
  publishedAt: "2026-03-14T10:00:00.000Z",
  share: PUBLIC_SHARE,
  themes: ["paper", "night", "survey"],
  cards: (["landscape", "square", "story"] as const).map((size) => ({ size, svg: cardUrl("svg", size), png: cardUrl("png", size) })),
};

export function publicationView(options: ShareOptions = DEFAULT_OPTIONS, status: PublicationView["status"] = "live"): PublicationView {
  return {
    slug: PUBLIC_SLUG,
    url: `${PUBLIC_ORIGIN}/p/${PUBLIC_SLUG}`,
    publishedAt: "2026-03-14T10:00:00.000Z",
    options,
    status,
    embed: { svg: cardUrl("svg", "landscape"), png: cardUrl("png", "landscape") },
  };
}

const TINY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="63" viewBox="0 0 120 63"><rect width="120" height="63" fill="#888"/></svg>`;
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

/** Answers /embed/** with a placeholder image (the real renderer is covered by the server tests); returns the hits. */
export async function routeEmbeds(page: Page): Promise<string[]> {
  const hits: string[] = [];
  await page.route(
    (url) => url.pathname.startsWith("/embed/"),
    (route) => {
      const url = new URL(route.request().url());
      hits.push(`${url.pathname}${url.search}`);
      const svg = url.pathname.endsWith(".svg");
      return route.fulfill({ status: 200, contentType: svg ? "image/svg+xml" : "image/png", body: svg ? TINY_SVG : TINY_PNG });
    },
  );
  return hits;
}
