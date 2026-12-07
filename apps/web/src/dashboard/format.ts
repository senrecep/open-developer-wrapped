import type { CoAuthoredTile, DashboardViewModel, TileModel } from "@odw/reports";
import { notCollectedReasonLabel, providerListLabel, unavailableReasonLabel } from "../capability-presentation";

// Text helpers for the dashboard. Pure: no DOM, no React.

const integer = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 0 });
const percentFine = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

export function formatCount(n: number): string {
  return integer.format(n);
}

/** 0.257 -> "26%"; below 1% keeps one decimal so a small share is not shown as 0%. */
export function formatPercent(fraction: number): string {
  if (fraction > 0 && fraction < 0.01) return percentFine.format(fraction);
  return percent.format(fraction);
}

/** Durations given in hours: "45 minutes", "5.5 hours", "3.2 days". */
export function formatHours(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "Unknown";
  if (hours < 1) {
    const minutes = Math.round(hours * 60);
    return `${integer.format(minutes)} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  if (hours < 48) {
    const rounded = Math.round(hours * 10) / 10;
    return `${oneDecimal.format(rounded)} ${rounded === 1 ? "hour" : "hours"}`;
  }
  return `${oneDecimal.format(hours / 24)} days`;
}

/** Code-like strings ("access_lost") become sentences; text that already reads as prose is kept. */
export function readable(text: string): string {
  if (/^[a-z0-9]+(?:[_.-][a-z0-9]+)*$/.test(text)) {
    const words = text.replace(/[_.-]+/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return text;
}

/**
 * What a tile needs to render: a KPI tile, or the P8 co-authored tile, which sits beside the KPIs (never one of them)
 * and carries a short note such as "not included in totals".
 */
export type TileView = Omit<TileModel, "id"> & { id: string; note?: string };

/** The server's detail on a longest streak that may run on past the collected days (`LONGEST_STREAK_MAY_BE_LONGER`). */
export const STREAK_MAY_BE_LONGER = "may be longer";

/** True when a counted reading is a lower bound by its detail (a streak that may be longer), not by coverage. */
export function isLowerBoundDetail(tile: Pick<TileView, "state" | "detail">): boolean {
  return tile.state.kind === "value" && tile.detail === STREAK_MAY_BE_LONGER;
}

/**
 * The co-authored tile of a dashboard answer, when it is present and well-formed; null for an older server (no field)
 * or anything malformed, so the dashboard then shows no tile rather than a broken one.
 */
export function coAuthoredTileView(model: Pick<DashboardViewModel, "coAuthored">): TileView | null {
  // Read as untrusted JSON: an older or newer server may send other shapes or texts.
  const t = model.coAuthored as { [K in keyof CoAuthoredTile]?: unknown } | null | undefined;
  if (t === undefined || t === null || typeof t !== "object") return null;
  if (t.id !== "co_authored" || typeof t.label !== "string" || !isTileState(t.state)) return null;
  return {
    id: t.id,
    label: t.label,
    state: t.state,
    detail: typeof t.detail === "string" ? t.detail : null,
    aboutHref: typeof t.aboutHref === "string" ? t.aboutHref : "",
    ...(typeof t.note === "string" && t.note !== "" ? { note: t.note } : {}),
  };
}

const CO_AUTHORED_STATES: ReadonlySet<string> = new Set(["value", "zero", "unavailable", "not_collected", "identity_unresolved"]);

function isTileState(v: unknown): v is CoAuthoredTile["state"] {
  return v !== null && typeof v === "object" && CO_AUTHORED_STATES.has(String((v as { kind?: unknown }).kind));
}

/** Repositories read with a coverage caveat (filtered mode), deduplicated by name; [] for an older server. */
export function coverageCaveatRepos(coverage: DashboardViewModel["coverage"]): Array<{ fullName: string; caveat: string }> {
  const list = Array.isArray(coverage.caveatRepos) ? coverage.caveatRepos : [];
  const seen = new Set<string>();
  const out: Array<{ fullName: string; caveat: string }> = [];
  for (const r of list) {
    if (r === null || typeof r !== "object" || typeof r.fullName !== "string" || typeof r.caveat !== "string") continue;
    const key = `${r.fullName}\u0000${r.caveat}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fullName: r.fullName, caveat: r.caveat });
  }
  return out;
}

/** The sentence a tile states in words, used both as visible text and as its accessible name. */
export function tileDescription(tile: TileView, displayNames?: ReadonlyMap<string, string>): string {
  const s = tile.state;
  switch (s.kind) {
    case "value":
      return `${tile.label}: ${s.display || formatCount(s.value)}`;
    case "zero":
      return `${tile.label}: 0, none in this period`;
    case "partial":
      return `${tile.label}: at least ${formatCount(s.lowerBound)}, partial data (${s.missingRepos.length} ${s.missingRepos.length === 1 ? "repository" : "repositories"} missing)`;
    case "unavailable": {
      const caveat = s.caveat ? ` ${s.caveat}` : "";
      return `${tile.label}: Not available on ${providerListLabel(s.providerIds, displayNames)}. ${unavailableReasonLabel(s.reason)}${caveat}`;
    }
    case "not_collected":
      return `${tile.label}: not collected. ${notCollectedReasonLabel(s.reason)}`;
    case "identity_unresolved":
      return `${tile.label}: waiting for your email confirmation`;
  }
}

/** The only link targets the dashboard follows from server-provided data: same-app paths, never other schemes. */
export function internalHref(href: string | null | undefined): string | null {
  if (!href || !href.startsWith("/") || href.startsWith("//")) return null;
  return href;
}

/**
 * Notice text for commits whose date is of unknown kind (author vs committer), or null when there are none. An
 * older server without the field gives undefined, treated as null.
 */
export function dateKindNoticeText(caveat: DashboardViewModel["dateKindCaveat"] | undefined, displayNames?: ReadonlyMap<string, string>): string | null {
  if (caveat === null || caveat === undefined || !(caveat.count > 0)) return null;
  const commits = `${formatCount(caveat.count)} ${caveat.count === 1 ? "commit" : "commits"}`;
  const from = caveat.providerIds.length > 0 ? ` from ${providerListLabel(caveat.providerIds, displayNames)}` : "";
  const text = caveat.text.trim();
  return `${commits}${from} ${caveat.count === 1 ? "has" : "have"} a date of unknown kind. ${text}`.trim();
}
