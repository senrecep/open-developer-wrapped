import {
  SHARE_KPI_LABELS,
  SHARE_STATIC,
  shareArchetypeText,
  shareChecklist,
  shareFigureText,
  shareHourLabels,
  sharePercentText,
  sharePeriodText,
  shareRepoNameText,
  shareTextInventory,
  type ShareDate,
  type ShareProviderKey,
  type ShareViewModel,
} from "@odw/reports/share";

// The single place where the web app reads the share text table of @odw/reports/share (report §11.5 allow-list).
// The card layout, the static page and the composer take every string from here; nothing is concatenated or
// formatted locally, so each text node of the card is exactly one string of shareTextInventory(vm).

export interface CardTexts {
  title: string;
  period: string;
  /** Display name, or initials when the initials option is on. */
  identity: string;
  /**
   * Text inside the monogram circle: the identity text when it already is initials; in name mode the name's initials
   * when the share inventory lists them; otherwise null (the circle is drawn without letters).
   */
  monogram: string | null;
  kpis: { label: string; value: string }[];
  reposHeading: string;
  repos: { name: string; commits: string; share: string; sharePermille: number }[];
  languagesHeading: string;
  languages: { name: string; share: string; sharePermille: number }[];
  archetypeHeading: string;
  archetype: string | null;
  providersHeading: string;
  /** Provider split rows (the label is resolved by the caller through capability-presentation). */
  providers: { provider: ShareProviderKey; share: string; sharePermille: number }[];
  activityHeading: string;
  hoursHeading: string;
  /** Hour-axis labels with the hour (0-23) each one sits at. */
  hourLabels: { hour: number; text: string }[];
  quietNote: string | null;
  footer: string;
}

/** Hour-axis labels from the share table, each placed at its hour (24 labels are thinned to every sixth hour). */
export function hourAxis(labels: readonly string[]): { hour: number; text: string }[] {
  if (labels.length === 0) return [];
  if (labels.length === 24) return labels.map((text, hour) => ({ hour, text })).filter((l) => l.hour % 6 === 0);
  const step = 24 / labels.length;
  return labels.map((text, i) => ({ hour: Math.round(i * step), text }));
}

export function cardTexts(vm: ShareViewModel): CardTexts {
  return {
    title: SHARE_STATIC.title,
    period: sharePeriodText(vm.period),
    identity: vm.identity.text,
    monogram: monogramText(vm),
    kpis: vm.kpis.map((k) => ({ label: SHARE_KPI_LABELS[k.id], value: shareFigureText(k.figure) })),
    reposHeading: SHARE_STATIC.topRepos,
    repos: vm.topRepos.map((r) => ({ name: shareRepoNameText(r.name), commits: shareFigureText(r.commits), share: sharePercentText(r.sharePermille), sharePermille: r.sharePermille })),
    languagesHeading: SHARE_STATIC.languages,
    languages: vm.languages.map((l) => ({ name: l.name, share: sharePercentText(l.sharePermille), sharePermille: l.sharePermille })),
    archetypeHeading: SHARE_STATIC.archetype,
    archetype: vm.archetype === null ? null : shareArchetypeText(vm.archetype),
    providersHeading: SHARE_STATIC.providers,
    providers: (vm.providers ?? []).map((p) => ({ provider: p.provider, share: sharePercentText(p.sharePermille), sharePermille: p.sharePermille })),
    activityHeading: SHARE_STATIC.activity,
    hoursHeading: SHARE_STATIC.hours,
    hourLabels: hourAxis(shareHourLabels()),
    quietNote: vm.quiet ? SHARE_STATIC.quietNote : null,
    footer: SHARE_STATIC.footer,
  };
}

/** Initials of a display name: the first letter of its first two words, upper case ("" when there are none). */
export function initialsOf(name: string): string {
  return name
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => (Array.from(w)[0] ?? "").toUpperCase())
    .join("");
}

function monogramText(vm: ShareViewModel): string | null {
  if (vm.identity.kind === "initials") return vm.identity.text === "" ? null : vm.identity.text;
  const derived = initialsOf(vm.identity.text);
  if (derived === "") return null;
  return shareTextInventory(vm).has(derived) ? derived : null;
}

/** The share page title: the card title and the period, the two first strings of the card. */
export function sharePageTitle(vm: ShareViewModel): string {
  return `${SHARE_STATIC.title} ${sharePeriodText(vm.period)}`;
}

/** The "What's in this image" list, one entry per string the card can contain. */
export function checklistItems(vm: ShareViewModel): string[] {
  return [...shareChecklist(vm)];
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A share date as YYYY-MM-DD (digits only, so it is safe in a file name). */
export function isoDate(d: ShareDate): string {
  return `${String(Math.trunc(d.year)).padStart(4, "0")}-${pad2(Math.trunc(d.month))}-${pad2(Math.trunc(d.day))}`;
}

/** Period part of export file names: "2025", "2025-03" or "2025-01-01_2025-06-30". Never a name. */
export function periodSlug(period: ShareViewModel["period"]): string {
  const start = isoDate(period.start);
  const raw = period.kind === "year" ? start.slice(0, 4) : period.kind === "month" ? start.slice(0, 7) : `${start}_${isoDate(period.end)}`;
  const safe = raw.replace(/[^0-9_-]/g, "");
  return safe === "" ? "period" : safe;
}
