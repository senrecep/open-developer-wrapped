import type { TileModel } from "@odw/reports";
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

/** The sentence a tile states in words, used both as visible text and as its accessible name. */
export function tileDescription(tile: TileModel, displayNames?: ReadonlyMap<string, string>): string {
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
