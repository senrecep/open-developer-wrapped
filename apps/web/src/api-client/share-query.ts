import type { CardTheme, ShareOptions, ShareSize } from "@odw/reports/share";

// Pure (no DOM, no auth client) so it can be unit-tested in node.

/** The private ordinals to reveal: positive integers, deduplicated and ascending. */
export function normalizeReveal(ordinals: readonly number[]): number[] {
  return [...new Set(ordinals.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
}

/**
 * Query string for GET /api/share/:reportId. Only options that differ from the §11.5 defaults are sent, keys in a
 * fixed order, so equal options always give the same string (empty string for the defaults).
 */
export function shareQueryString(o: ShareOptions): string {
  const parts: string[] = [];
  const reveal = normalizeReveal(o.revealPrivateOrdinals);
  if (reveal.length > 0) parts.push(`reveal=${reveal.join(",")}`);
  if (o.hidePublicNames) parts.push("hidePublic=1");
  if (o.revealPrivateOrgs) parts.push("revealOrgs=1");
  if (o.roundCounts) parts.push("round=1");
  if (o.initials) parts.push("initials=1");
  if (o.hideProviders) parts.push("hideProviders=1");
  if (o.activity !== "auto") parts.push(`activity=${o.activity}`);
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

/**
 * URL of the server-rendered card PNG (GET /api/share/:reportId/card.png). Size and theme come first and are always
 * sent; the share options follow in the same normalized form as shareQueryString, so the image is the previewed card.
 */
export function cardPngUrl(reportId: string, options: ShareOptions, size: ShareSize, theme: CardTheme): string {
  const rest = shareQueryString(options);
  return `/api/share/${encodeURIComponent(reportId)}/card.png?size=${size}&theme=${theme}${rest === "" ? "" : `&${rest.slice(1)}`}`;
}
