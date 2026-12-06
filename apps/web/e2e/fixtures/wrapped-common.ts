// Builders shared by the Wrapped persona fixtures. Synthetic data only: no real person, repository or account.
import type { AboutLink, InsightText, WrappedFigure, WrappedScreen, WrappedScreenSlot } from "@odw/reports";

const integer = new Intl.NumberFormat("en-US");

export const about = (anchor: string, label = "How this is counted"): AboutLink => ({ label, href: `/about-data#${anchor}` });

export const value = (n: number): WrappedFigure => ({ kind: "value", value: n, display: integer.format(n) });

export const atLeast = (n: number, note: string): WrappedFigure => ({ kind: "lower_bound", value: n, display: `≥ ${integer.format(n)}`, note });

export const unavailable = (caveat: string, providerIds: string[] = []): WrappedFigure => ({ kind: "unavailable", display: "Not available", caveat, providerIds });

export const insight = (id: InsightText["id"], text: string, extra: Partial<Pick<InsightText, "providerId" | "volumeCaption">> = {}): InsightText => ({
  id,
  text,
  volumeCaption: extra.volumeCaption ?? false,
  ...(extra.providerId === undefined ? {} : { providerId: extra.providerId }),
});

export const shown = (screen: WrappedScreen): WrappedScreenSlot => ({ id: screen.id, index: screen.index, state: "shown", screen });

export const skipped = (id: WrappedScreenSlot["id"], index: number, skipReason: Extract<WrappedScreenSlot, { state: "skipped" }>["skipReason"], detail: string): WrappedScreenSlot => ({
  id,
  index,
  state: "skipped",
  skipReason,
  detail,
});

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function monthBars(year: number, values: number[]): { month: string; label: string; value: number; peak: boolean }[] {
  const max = Math.max(...values);
  return values.map((v, i) => ({ month: `${year}-${String(i + 1).padStart(2, "0")}`, label: MONTHS[i] ?? "", value: v, peak: v === max && v > 0 }));
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const weekdayBars = (values: number[]) => values.map((v, i) => ({ weekday: i, label: WEEKDAYS[i] ?? "", value: v }));

export const hourBars = (peakHour: number) => Array.from({ length: 24 }, (_, hour) => ({ hour, value: Math.max(0, 12 - Math.abs(hour - peakHour) * 2) }));

/** A deterministic heatmap from `start` for `days` days (levels cycle so every level appears). */
export function heatmap(start: string, days: number, density = 1): { date: string; level: 0 | 1 | 2 | 3 | 4 }[] {
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(t0 + i * 86_400_000).toISOString().slice(0, 10);
    const raw = ((i * 7 + 3) % 11) * density;
    const level = (raw < 3 ? 0 : raw < 5 ? 1 : raw < 7 ? 2 : raw < 9 ? 3 : 4) as 0 | 1 | 2 | 3 | 4;
    return { date, level };
  });
}
