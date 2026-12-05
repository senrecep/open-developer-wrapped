import type { ReattributeResult } from "../api-client";
import { formatCount } from "../dashboard/format";

// Text for the identity screen. Pure: no DOM, no React.

const commits = (n: number) => `${formatCount(n)} ${n === 1 ? "commit" : "commits"}`;

/** "Recomputed: 42 commits attributed." plus what is still unmatched, and when the statistics follow. */
export function reattributionMessage(r: ReattributeResult): string {
  const parts = [`Recomputed: ${commits(Math.max(0, r.attributed))} attributed.`];
  if (r.unattributed > 0) parts.push(`${commits(r.unattributed)} still match no confirmed alias.`);
  parts.push("Updated statistics arrive with the next background job.");
  return parts.join(" ");
}

/** How many stored commits an alias matches; "Unknown" when the server did not say. */
export function evidenceText(count: number | undefined): string {
  if (count === undefined || !Number.isFinite(count) || count < 0) return "Unknown";
  return commits(count);
}

/** Loose shape check, the same the server applies: one `@`, no whitespace or angle brackets. */
export function looksLikeEmail(value: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+$/.test(value.trim());
}
