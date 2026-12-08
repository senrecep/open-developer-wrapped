// Wrapped view model (§13.3). P5 pinned contract K2, paste-identical with the server-reports and web-wrapped briefs.
// Pure type module. Strings never name a provider: screens carry providerIds, resolved only by the web's
// capability-presentation module.
//
// Readings of the contract (P5 lane A):
// - WrappedScreen.index and WrappedScreenSlot.index are 0-based positions in the fixed order of WrappedScreenId (0..10),
//   as the web player and its fixtures read them.
// - period.start is the first day of the period; period.end is the LAST day of the period, inclusive
//   (endExclusive − 1 day). throughDate is the last day the data covers: min(period end, today in the developer's
//   timezone).
// - The summary carries at most 6 tiles: the first six KPIs of KPI_ORDER whose figure is neither unavailable nor
//   not_collected.
import type { NotCollectedReason } from '@odw/domain';

export type WrappedScreenId = 'welcome'|'total_activity'|'busiest_month'|'busiest_day'|'longest_streak'|'top_repos'|'languages'|'pull_requests'|'providers'|'archetype'|'summary';
export type WrappedSkipReason = 'no_activity'|'period_too_short'|'coverage_blocking'|'below_threshold'|'capability_unavailable'|'single_provider'|'no_pull_requests';
export interface AboutLink { label: string; href: string } // href always '/about-data#<anchor from ABOUT_ANCHORS>'
export type WrappedFigure = { kind: 'value'; value: number; display: string } | { kind: 'lower_bound'; value: number; display: string; note: string } | { kind: 'unavailable'; display: 'Not available'; caveat: string; providerIds: string[] } | { kind: 'not_collected'; display: string; reason: NotCollectedReason; cta: { label: string; href: string } };
export type InsightId = 'peak_month'|'busiest_week'|'weekend_share'|'night_work'|'streak'|'review_balance'|'fast_merges'|'polyglot'|'top_language'|'top_repo'|'top_provider'|'new_repos'|'yoy';
export interface InsightText { id: InsightId; text: string; providerId?: string; volumeCaption: boolean } // top_provider text contains the literal token '{provider}' that only the web replaces through capability-presentation
export type ArchetypeId = 'reviewer'|'streak_keeper'|'night_owl'|'early_bird'|'weekend_warrior'|'shipper'|'polyglot'|'deep_diver'|'explorer'|'sprinter'|'steady_builder'|'builder';
export interface ArchetypeCard { id: ArchetypeId; name: string; because: string; fallbackNote: string | null; runnersUp: { id: ArchetypeId; name: string; because: string }[]; evaluations: { id: ArchetypeId; name: string; status: 'matched'|'not_met'|'insufficient_data'|'capability_unavailable'; metrics: { key: string; value: number | null; threshold: number; comparator: '>='|'<=' }[] }[] }
interface ScreenBase { index: number; title: string; ariaSummary: string; about: AboutLink; notes: string[] }
export type WrappedScreen =
 | ScreenBase & { id: 'welcome'; heading: string; initials: string; scopeLabel: string; providerIds: string[]; coverageNote: string | null }
 | ScreenBase & { id: 'total_activity'; lead: 'commits'|'pull_requests'; commits: WrappedFigure; activeDays: WrappedFigure; prsOpened: WrappedFigure; reviews: WrappedFigure }
 | ScreenBase & { id: 'busiest_month'; monthLabel: string; count: WrappedFigure; bars: { month: string; label: string; value: number; peak: boolean }[]; insight: InsightText | null }
 | ScreenBase & { id: 'busiest_day'; dateLabel: string; count: WrappedFigure; weekdays: { weekday: number; label: string; value: number }[]; hours: { hour: number; value: number }[] | null; hoursHiddenReason: string | null; insights: InsightText[] }
 | ScreenBase & { id: 'longest_streak'; days: number; startLabel: string; endLabel: string; continuesFromPreviousPeriod: boolean; mayBeLonger: boolean; current: { days: number; startLabel: string } | null; heatmap: { date: string; level: 0|1|2|3|4 }[]; insight: InsightText | null }
 | ScreenBase & { id: 'top_repos'; variant: 'list'|'single'; repos: { label: string; commits: WrappedFigure; share: number }[]; insight: InsightText | null }
 | ScreenBase & { id: 'languages'; languages: { name: string; share: number; percent?: number; kind?: 'language'|'other'|'unknown' }[]; caption: string; approximate: boolean; basisNote: string | null; insights: InsightText[] } // languages: share is the raw activity-weighted share; percent (whole, rows sum to 100) and kind ('other' = folded named languages, 'unknown' = no language data, last) are optional so older frozen payloads still render
 | ScreenBase & { id: 'pull_requests'; opened: WrappedFigure; merged: WrappedFigure; medianTimeToMerge: string | null; lifetimeHiddenReason: string | null; biggest: { label: string; measure: 'lines'|'commits'; value: number } | null; insights: InsightText[] }
 | ScreenBase & { id: 'providers'; providers: { providerId: string; commits: WrappedFigure; prs: WrappedFigure; reviews: WrappedFigure; footnotes: string[] }[]; venn: { providerIds: string[]; commits: number }[]; vennNote: string | null; insight: InsightText | null } // vennNote: the visible scope line for the venn counts under coverage gaps (they are no lower bounds)
 | ScreenBase & { id: 'archetype'; archetype: ArchetypeCard }
 | ScreenBase & { id: 'summary'; tiles: { id: string; label: string; figure: WrappedFigure }[]; heatmap: { date: string; level: 0|1|2|3|4 }[]; topLanguage: string | null; archetypeName: string };
export type WrappedScreenSlot = { id: WrappedScreenId; index: number; state: 'shown'; screen: WrappedScreen } | { id: WrappedScreenId; index: number; state: 'skipped'; skipReason: WrappedSkipReason; detail: string };
export interface WrappedViewModel { schemaVersion: 2; kind: 'wrapped'|'monthly'; period: { start: string; end: string; label: string; kind: 'year'|'month'|'custom' }; throughDate: string; quietYear: boolean; status: 'ready'|'no_data'; noData: { title: string; body: string; cta: { label: string; href: '/connections' } } | null; coverage: { ratio: number; blocking: boolean; note: string | null }; insights: InsightText[]; yoy: InsightText | null; screens: WrappedScreenSlot[] } // screens: always the 11 ids in the order above when status='ready'; [] when status='no_data'
