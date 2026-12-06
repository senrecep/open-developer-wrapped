import type { ShareOptions } from "@odw/reports/share";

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
