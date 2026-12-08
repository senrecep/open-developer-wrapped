// The share card contract (report §11.5). A share is an allow-list projection of a stored Wrapped: every string a
// renderer may print is either a fixed template (text.ts) or one of the branded values below, and the brands are minted
// only by names.ts. Nothing here imports @odw/analytics, so the web bundle can import this module at run time.
import type { ProviderId } from '@odw/domain';
import type { ArchetypeId } from '../wrapped-types.js'; // type-only

declare const revealedName: unique symbol;
/** A name the owner chose to show (a public repository, a revealed private one, an org, the display name). */
export type RevealedName = string & { readonly [revealedName]: true };
declare const languageName: unique symbol;
/** A language name that passed LANGUAGE_NAME_PATTERN. */
export type LanguageName = string & { readonly [languageName]: true };
declare const providerKey: unique symbol;
/** A provider id that passed the provider key pattern (lower-case slug). */
export type ShareProviderKey = ProviderId & { readonly [providerKey]: true };

export const LANGUAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 +#.'-]{0,31}$/;

/** What a share language row stands for: one named language, the named languages folded together, or activity in repositories without language data. */
export type ShareLanguageKind = 'language' | 'other' | 'unknown';
/** The fixed labels of the aggregate language rows; the same words as the Wrapped languages screen. */
export const SHARE_LANGUAGE_GROUP_LABELS = { other: 'Other languages', unknown: 'Unknown language' } as const;

export type ShareSize = 'story' | 'landscape' | 'square';
export const SHARE_SIZES = {
  story: { width: 1080, height: 1920 },
  landscape: { width: 1200, height: 630 },
  square: { width: 1080, height: 1080 },
} as const satisfies Record<ShareSize, { width: number; height: number }>;

export type ShareActivityMode = 'auto' | 'show' | 'hide';
export interface ShareOptions {
  revealPrivateOrdinals: readonly number[];
  hidePublicNames: boolean;
  revealPrivateOrgs: boolean;
  roundCounts: boolean;
  activity: ShareActivityMode;
  initials: boolean;
  hideProviders: boolean;
}
export const DEFAULT_SHARE_OPTIONS: ShareOptions = {
  revealPrivateOrdinals: [],
  hidePublicNames: false,
  revealPrivateOrgs: false,
  roundCounts: false,
  activity: 'auto',
  initials: false,
  hideProviders: false,
};

export type ShareFigure = { kind: 'exact'; value: number; lowerBound: boolean } | { kind: 'bucket'; floor: number; lowerBound: boolean };
export type ShareKpiId = 'commits' | 'active_days' | 'longest_streak' | 'prs_opened' | 'prs_merged' | 'reviews_given';
export const SHARE_KPI_ORDER: readonly ShareKpiId[] = ['commits', 'active_days', 'longest_streak', 'prs_opened', 'prs_merged', 'reviews_given'];
export type ShareRepoName =
  | { kind: 'public'; name: RevealedName }
  | { kind: 'public_hidden'; ordinal: number }
  | { kind: 'private'; ordinal: number; org: RevealedName | null }
  | { kind: 'private_revealed'; name: RevealedName };
export interface ShareDate {
  year: number;
  month: number;
  day: number;
}
export type ShareActivityHiddenReason = 'private_repos' | 'option' | 'unavailable';
export interface ShareViewModel {
  schemaVersion: 1;
  reportKind: 'wrapped';
  /** `end`: the last day the data covers, inclusive: min(last day of the period, today in the developer's timezone). */
  period: { kind: 'year' | 'month' | 'custom'; start: ShareDate; end: ShareDate };
  identity: { kind: 'name' | 'initials'; text: RevealedName };
  quiet: boolean;
  kpis: { id: ShareKpiId; figure: ShareFigure }[];
  topRepos: { position: number; name: ShareRepoName; commits: ShareFigure; sharePermille: number }[];
  /**
   * The Wrapped language rows on the card basis: up to three named languages, then 'Other languages' (every other named
   * language) and 'Unknown language' (activity in repositories without language data), with whole percents (as
   * permille, multiples of 10) adding up to 100. A named language reads the same percent as its Wrapped row. `kind` is
   * optional so a share built before it existed still reads (every row then a named language). An unknown row can
   * carry 0 while its share is above 0 (printed '<1%', as on Wrapped).
   */
  languages: { name: LanguageName; sharePermille: number; kind?: ShareLanguageKind }[];
  archetype: ArchetypeId | null;
  /**
   * Commits by host. `partial`: the split is built from partial (lower-bound) commit counts, drawn with the partial mark;
   * optional so a share stored before it existed still reads.
   */
  providers: { provider: ShareProviderKey; sharePermille: number; partial?: boolean }[] | null;
  activity: { heatmapStart: ShareDate; heatmap: (0 | 1 | 2 | 3 | 4)[]; byHourPermille: number[] } | null;
  redaction: {
    privateRepoCount: number;
    privateNamesRevealed: number;
    /** Revealed private entries on the card printed as their full owner/name. */
    privateOwnersInNames: number;
    /** Hidden private entries on the card that carry their owner as an organisation label. */
    privateOwnerLabels: number;
    publicNamesHidden: boolean;
    countsRounded: boolean;
    activityHidden: boolean;
    activityHiddenReason: ShareActivityHiddenReason | null;
    providersHidden: boolean;
    /**
     * Why the provider split is not on the card when it is not hidden: `one_provider` (one host had activity) or
     * `commits_on_one_host` (two or more hosts had activity, but commits only on one). Optional so a share stored before
     * it existed still reads (as `one_provider`).
     */
    providersNotShown?: 'one_provider' | 'commits_on_one_host';
    initials: boolean;
  };
}
export interface ShareComposerInfo {
  reportId: string;
  privateRepos: { ordinal: number; fullName: string; org: string | null }[];
  publicRepoCount: number;
  hasPrivateActivity: boolean;
}
export interface ShareResponse {
  share: ShareViewModel;
  composer: ShareComposerInfo;
}
export type ShareErrorCode = 'not_found' | 'snapshot_stale' | 'snapshot_unreadable' | 'invalid_options';
export interface ShareBuildResult {
  share: ShareViewModel;
  composer: Omit<ShareComposerInfo, 'reportId'>;
}

/** Largest private ordinal a request may reveal, and the most ordinals one request may list. */
export const MAX_REVEAL_ORDINAL = 50;

const SHARE_OPTION_KEYS = new Set(['reveal', 'hidePublic', 'revealOrgs', 'round', 'activity', 'initials', 'hideProviders']);

function flag(raw: string | undefined): boolean | undefined | null {
  if (raw === undefined) return undefined;
  if (raw === '0') return false;
  if (raw === '1') return true;
  return null;
}

/**
 * Strict parser for the share query string. Unknown keys, malformed values and duplicate or out-of-range ordinals are
 * an error (the caller answers 400 invalid_options); a missing key keeps its default.
 */
export function parseShareOptions(query: Readonly<Record<string, string>>): ShareOptions | { error: 'invalid_options' } {
  const invalid = { error: 'invalid_options' } as const;
  for (const key of Object.keys(query)) if (!SHARE_OPTION_KEYS.has(key)) return invalid;
  const options: ShareOptions = { ...DEFAULT_SHARE_OPTIONS };
  const reveal = query['reveal'];
  if (reveal !== undefined) {
    const parts = reveal.split(',');
    if (parts.length > MAX_REVEAL_ORDINAL) return invalid;
    const ordinals: number[] = [];
    for (const p of parts) {
      if (!/^[1-9][0-9]?$/.test(p)) return invalid;
      const n = Number(p);
      if (n > MAX_REVEAL_ORDINAL || ordinals.includes(n)) return invalid;
      ordinals.push(n);
    }
    options.revealPrivateOrdinals = ordinals.sort((a, b) => a - b);
  }
  const flags = [
    ['hidePublic', 'hidePublicNames'],
    ['revealOrgs', 'revealPrivateOrgs'],
    ['round', 'roundCounts'],
    ['initials', 'initials'],
    ['hideProviders', 'hideProviders'],
  ] as const;
  for (const [key, field] of flags) {
    const v = flag(query[key]);
    if (v === null) return invalid;
    if (v !== undefined) options[field] = v;
  }
  const activity = query['activity'];
  if (activity !== undefined) {
    if (activity !== 'auto' && activity !== 'show' && activity !== 'hide') return invalid;
    options.activity = activity;
  }
  return options;
}
