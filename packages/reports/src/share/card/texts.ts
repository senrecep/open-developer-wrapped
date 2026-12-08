import {
  SHARE_KPI_LABELS,
  SHARE_STATIC,
  shareArchetypeText,
  shareFigureIsLowerBound,
  shareFigureText,
  shareLanguagePercentText,
  sharePercentText,
  sharePeriodText,
  shareRepoNameText,
} from '../text.js';
import type { ShareFigure, ShareKpiId, ShareLanguageKind, ShareProviderKey, ShareViewModel } from '../types.js';

// The single place where the card reads text (report §11.5 allow-list). Every text node of the card is either one
// string of shareTextInventory(vm) (share/text.ts) or one of the card chrome strings defined here: the wordmark, the
// record line and the provenance footer. Card chrome is built only from fixed words and projected values (period,
// a projected ShareFigure, the render date), never from anything outside the ShareViewModel. cardChromeTexts lists
// the chrome strings for a given render so a test can check every text node against the closed set.

/** Short wordmark drawn in the display face. */
export const CARD_WORDMARK = 'ODW';
/** Product name beside the wordmark and at the start of the footer. */
export const CARD_PRODUCT_NAME = 'Open Developer Wrapped';
/** Heading of the activity strip. */
export const CARD_ACTIVITY_HEADING = SHARE_STATIC.activity;

export interface CardTexts {
  wordmark: string;
  productName: string;
  period: string;
  /** Display name, or initials when the initials option is on. */
  identity: string;
  archetype: string | null;
  /** The readings of the grid. Commits is left out when it is drawn as the hero, so it is never printed twice. */
  kpis: { id: ShareKpiId; label: string; value: string; partial: boolean }[];
  /** Hero reading (commits), or null when the share has no commits reading. */
  hero: { label: string; value: string; partial: boolean } | null;
  /** 'RECORD · 21-day streak', or null when there is no streak to stamp. */
  record: string | null;
  reposHeading: string;
  repos: { position: string; name: string; commits: string }[];
  languagesHeading: string;
  /** Language rows; 'other' and 'unknown' are the aggregate rows, drawn in the neutral tone. */
  languages: { name: string; share: string; sharePermille: number; kind: ShareLanguageKind }[];
  providersHeading: string;
  /** Provider split rows (the label is resolved by the caller through capability-presentation). */
  providers: { provider: ShareProviderKey; share: string; sharePermille: number }[];
  /** True when the provider split is built from partial commit counts: its heading carries the ochre partial mark. */
  providersPartial: boolean;
  activityHeading: string;
  quietNote: string | null;
  /** 'Open Developer Wrapped · 2025 · generated 2026-01-01'. */
  footer: string;
}

/**
 * The record stamp line for the projected longest-streak figure: 'RECORD · 21-day streak' for an exact count,
 * 'RECORD · ≥ 64 day streak' for a lower bound, 'RECORD · 50+ day streak' for a rounded bucket. Null when there is no streak (zero, or the
 * lowest bucket), so the stamp is never drawn over nothing. The number is the projected figure's own text.
 */
export function cardRecordText(figure: ShareFigure | undefined): string | null {
  if (figure === undefined) return null;
  if (figure.kind === 'exact' && figure.value <= 0) return null;
  if (figure.kind === 'bucket' && figure.floor <= 0) return null;
  const value = shareFigureText(figure);
  return /^[0-9,]+$/.test(value) ? `RECORD · ${value}-day streak` : `RECORD · ${value} day streak`;
}

/** The render date as YYYY-MM-DD (UTC), or null for an unparseable time. */
export function cardDateText(generatedAt: string): string | null {
  const t = Date.parse(generatedAt);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

/** Footer: product name, period and render date. No URL and no host. */
export function cardFooterText(vm: ShareViewModel, generatedAt: string): string {
  const parts = [CARD_PRODUCT_NAME, sharePeriodText(vm.period)];
  const date = cardDateText(generatedAt);
  if (date !== null) parts.push(`generated ${date}`);
  return parts.join(' · ');
}

const figureOf = (vm: ShareViewModel, id: ShareKpiId): ShareFigure | undefined => vm.kpis.find((k) => k.id === id)?.figure;

export function cardTexts(vm: ShareViewModel, generatedAt: string): CardTexts {
  const commits = figureOf(vm, 'commits');
  return {
    wordmark: CARD_WORDMARK,
    productName: CARD_PRODUCT_NAME,
    period: sharePeriodText(vm.period),
    identity: vm.identity.text,
    archetype: vm.archetype === null ? null : shareArchetypeText(vm.archetype),
    kpis: vm.kpis
      .filter((k) => commits === undefined || k.id !== 'commits')
      .map((k) => ({ id: k.id, label: SHARE_KPI_LABELS[k.id], value: shareFigureText(k.figure), partial: shareFigureIsLowerBound(k.figure) })),
    hero: commits === undefined ? null : { label: SHARE_KPI_LABELS.commits, value: shareFigureText(commits), partial: shareFigureIsLowerBound(commits) },
    record: cardRecordText(figureOf(vm, 'longest_streak')),
    reposHeading: SHARE_STATIC.topRepos,
    repos: vm.topRepos.slice(0, 3).map((r) => ({ position: String(r.position), name: shareRepoNameText(r.name), commits: shareFigureText(r.commits) })),
    languagesHeading: SHARE_STATIC.languages,
    languages: vm.languages.map((l) => ({ name: l.name, share: shareLanguagePercentText(l), sharePermille: l.sharePermille, kind: l.kind ?? 'language' })),
    providersHeading: SHARE_STATIC.providers,
    providers: (vm.providers ?? []).map((p) => ({ provider: p.provider, share: sharePercentText(p.sharePermille), sharePermille: p.sharePermille })),
    providersPartial: (vm.providers ?? []).some((p) => p.partial === true),
    activityHeading: CARD_ACTIVITY_HEADING,
    quietNote: vm.quiet ? SHARE_STATIC.quietNote : null,
    footer: cardFooterText(vm, generatedAt),
  };
}

/** The card chrome strings a render of `vm` at `generatedAt` may draw beyond shareTextInventory(vm). */
export function cardChromeTexts(vm: ShareViewModel, generatedAt: string): ReadonlySet<string> {
  const out = new Set<string>([CARD_WORDMARK, CARD_PRODUCT_NAME, cardFooterText(vm, generatedAt)]);
  const record = cardRecordText(figureOf(vm, 'longest_streak'));
  if (record !== null) out.add(record);
  return out;
}

/**
 * Accessible description of the card for `vm`, independent of size and theme: the share strings in reading order
 * (title, period, identity, readings, repositories, languages, archetype, quiet note, footer). Provider labels are
 * left out because they need the caller's presentation table; the serialized SVG's own aria-label includes them.
 */
export function cardAccessibleLabel(vm: ShareViewModel): string {
  const parts: string[] = [SHARE_STATIC.title, sharePeriodText(vm.period), vm.identity.text];
  for (const k of vm.kpis) parts.push(SHARE_KPI_LABELS[k.id], shareFigureText(k.figure));
  if (vm.topRepos.length > 0) parts.push(SHARE_STATIC.topRepos, ...vm.topRepos.flatMap((r) => [shareRepoNameText(r.name), shareFigureText(r.commits), sharePercentText(r.sharePermille)]));
  if (vm.languages.length > 0) parts.push(SHARE_STATIC.languages, ...vm.languages.flatMap((l) => [l.name, shareLanguagePercentText(l)]));
  if (vm.archetype !== null) parts.push(SHARE_STATIC.archetype, shareArchetypeText(vm.archetype));
  if (vm.quiet) parts.push(SHARE_STATIC.quietNote);
  parts.push(SHARE_STATIC.footer);
  return parts.filter((p) => p !== '').join(', ');
}
