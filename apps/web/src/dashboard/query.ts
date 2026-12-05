import type { DashboardQuery, DashboardScopeParam } from "../api-client/query";

// The dashboard's filters live in the URL so a view can be bookmarked and the back button works.

const SCOPES: readonly DashboardScopeParam[] = ["default_branch", "all_branches", "per_repo"];

export interface DashboardSearch {
  year: number;
  scope: DashboardScopeParam | undefined;
  /** undefined: every connection (no filter sent). */
  connections: string[] | undefined;
}

/** Reads year/scope/connections from the URL; a missing or malformed year falls back to `currentYear`. */
export function parseDashboardSearch(search: URLSearchParams, currentYear: number): DashboardSearch {
  const rawYear = search.get("year");
  const year = rawYear !== null && /^\d{4}$/.test(rawYear) ? Number(rawYear) : currentYear;
  const rawScope = search.get("scope");
  const scope = SCOPES.find((s) => s === rawScope);
  const rawConnections = search.get("connections");
  const connections = rawConnections === null ? undefined : rawConnections.split(",").filter((c) => c !== "");
  return { year, scope, connections: connections && connections.length > 0 ? connections : undefined };
}

export function toDashboardQuery(s: DashboardSearch): DashboardQuery {
  const q: DashboardQuery = { year: s.year };
  if (s.scope !== undefined) q.scope = s.scope;
  if (s.connections !== undefined) q.connections = s.connections;
  return q;
}

/** URL parameters for a search; the current year is left out so the plain dashboard URL stays "/". */
export function dashboardSearchParams(s: DashboardSearch, currentYear: number): URLSearchParams {
  const p = new URLSearchParams();
  if (s.year !== currentYear) p.set("year", String(s.year));
  if (s.scope !== undefined) p.set("scope", s.scope);
  if (s.connections !== undefined && s.connections.length > 0) p.set("connections", s.connections.join(","));
  return p;
}

/** Selected connection ids after toggling `id`; undefined again when the result selects every connection. */
export function toggleConnection(all: readonly string[], selected: readonly string[], id: string): string[] | undefined {
  const set = new Set(selected);
  if (set.has(id)) {
    // Never leave nothing selected: deselecting the last one is a no-op.
    if (set.size === 1) return [...set];
    set.delete(id);
  } else {
    set.add(id);
  }
  const next = all.filter((c) => set.has(c));
  return next.length === all.length ? undefined : next;
}
