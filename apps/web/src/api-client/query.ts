import type { RepoScope } from "@odw/reports";

// Pure (no DOM, no auth client) so it can be unit-tested in node.

export type DashboardScopeParam = RepoScope | "per_repo";
export interface DashboardQuery {
  /** Calendar year; the server answers 400 without a year or a from/to range, so callers always send one of them. */
  year?: number;
  /** Inclusive custom range, YYYY-MM-DD. */
  from?: string;
  to?: string;
  scope?: DashboardScopeParam;
  connections?: string[];
  basis?: "author" | "committer";
  activity?: "all" | "commits";
}

/** Query string for GET /api/dashboard, keys in a fixed order (empty string when nothing is set). */
export function dashboardQueryString(q: DashboardQuery): string {
  const p = new URLSearchParams();
  if (q.from !== undefined && q.to !== undefined) {
    p.set("from", q.from);
    p.set("to", q.to);
  } else if (q.year !== undefined) {
    p.set("year", String(q.year));
  }
  if (q.scope !== undefined) p.set("scope", q.scope);
  if (q.connections !== undefined && q.connections.length > 0) p.set("connections", q.connections.join(","));
  if (q.basis !== undefined) p.set("basis", q.basis);
  if (q.activity !== undefined) p.set("activity", q.activity);
  const s = p.toString();
  return s === "" ? "" : `?${s}`;
}
