// Import from "api-client/public" (not re-exported by index.ts, which would make a cycle).
// Publication (a public, revocable link to a share card) and public-page API shapes. The public page carries only
// the share allow-list projection (ShareViewModel), never the report itself.
import type { CardTheme, ShareOptions, ShareSize, ShareViewModel } from "@odw/reports/share";
import { apiRequest } from "./index";

export interface PublicationView {
  slug: string;
  url: string;
  publishedAt: string;
  options: ShareOptions;
  /** "stale" when the report changed after publishing; the public page and its embeds then answer 404 until the owner updates it. */
  status: "live" | "stale";
  embed: { svg: string; png: string };
}

export interface PublicPageResponse {
  slug: string;
  publishedAt: string;
  share: ShareViewModel;
  themes: CardTheme[];
  cards: { size: ShareSize; svg: string; png: string }[];
}

const enc = encodeURIComponent;

export const publicationApi = {
  get: (reportId: string) => apiRequest<{ publication: PublicationView | null }>("GET", `/api/publications/${enc(reportId)}`),
  publish: (reportId: string, options: ShareOptions) =>
    apiRequest<{ publication: PublicationView }>("PUT", `/api/publications/${enc(reportId)}`, { options }),
  revoke: (reportId: string) => apiRequest<unknown>("DELETE", `/api/publications/${enc(reportId)}`),
};

export const publicPageApi = {
  get: (slug: string) => apiRequest<PublicPageResponse>("GET", `/api/public/${enc(slug)}`),
};

// ---------- path builders (pure) ----------
// The server answers with absolute URLs (built from ODW_PUBLIC_URL) for snippets that leave the site. The public page
// itself links its images by path, so it never depends on the configured origin. The format matches publicUrls() in
// apps/server/src/read-model/public.ts: `size` always, `theme` only when it is not the default "paper".

const DEFAULT_EMBED_THEME: CardTheme = "paper";

/** Path of the public page: /p/<slug>. */
export function publicPagePath(slug: string): string {
  return `/p/${enc(slug)}`;
}

/** Path of a live card image: /embed/<slug>/card.<ext>?size=<size>[&theme=<theme>]. */
export function publicEmbedPath(slug: string, ext: "svg" | "png", size: ShareSize, theme: CardTheme = DEFAULT_EMBED_THEME): string {
  return `/embed/${enc(slug)}/card.${ext}?size=${size}${theme === DEFAULT_EMBED_THEME ? "" : `&theme=${theme}`}`;
}

/**
 * Absolute URL of the public page, on the same origin as the server-built card URLs (the configured public origin),
 * so a snippet never points at the address the owner happened to open the app with. Null when `cardUrl` is not an
 * absolute http(s) URL.
 */
export function publicPageUrlFrom(cardUrl: string, slug: string): string | null {
  let origin: string;
  try {
    const u = new URL(cardUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    origin = u.origin;
  } catch {
    return null;
  }
  return `${origin}${publicPagePath(slug)}`;
}
