// Period windows and the per-window counts shared by the dashboard metrics, coverage blocking and YoY (§10.2, §10.5).
import { addDays, daysBetween, type CivilDate } from '@odw/domain';
import { addMonths, inRange, maxDate, minDate } from './calendar.js';
import { isCounted, type CommitFact, type Facts } from './facts.js';
import type { Lineage } from './selection.js';
import type { AnalyticsParams, LineageCount } from './types.js';

/** Distinct local commit dates per lineage in the window (counted commits credited to the lineage). */
export function lineageActiveDays(facts: Facts, w: Window): Map<string, number> {
  const days = new Map<string, Set<string>>();
  for (const c of countedIn(facts, w)) {
    for (const r of c.creditedRepos) {
      const id = facts.selection.lineageOf(r).id;
      let set = days.get(id);
      if (set === undefined) days.set(id, (set = new Set()));
      set.add(c.date);
    }
  }
  return new Map([...days].map(([id, set]) => [id, set.size]));
}

export interface Window {
  start: CivilDate;
  endExclusive: CivilDate;
  /** min(endExclusive, todayTz + 1), never before start. */
  periodEnd: CivilDate;
}

export function makeWindow(start: CivilDate, endExclusive: CivilDate, todayTz: CivilDate): Window {
  return { start, endExclusive, periodEnd: maxDate(start, minDate(endExclusive, addDays(todayTz, 1))) };
}

export function inWindow(d: CivilDate, w: Window): boolean {
  return inRange(d, w.start, w.periodEnd);
}

/**
 * The period compared against (§10.5): the previous year / month, or the equal-length range before a custom period.
 * An incomplete period compares the same number of elapsed days (year-to-date, issue 67).
 */
export function previousWindow(kind: AnalyticsParams['period']['kind'], w: Window): Window {
  let start: CivilDate;
  let endExclusive: CivilDate;
  if (kind === 'year') {
    start = addMonths(w.start, -12);
    endExclusive = addMonths(w.endExclusive, -12);
  } else if (kind === 'month') {
    start = addMonths(w.start, -1);
    endExclusive = addMonths(w.endExclusive, -1);
  } else {
    const len = daysBetween(w.start, w.endExclusive);
    start = addDays(w.start, -len);
    endExclusive = w.start;
  }
  const elapsed = daysBetween(w.start, w.periodEnd);
  const periodEnd = w.periodEnd < w.endExclusive ? minDate(endExclusive, addDays(start, elapsed)) : endExclusive;
  return { start, endExclusive, periodEnd };
}

export function countedIn(facts: Facts, w: Window): CommitFact[] {
  return facts.commits.filter((c) => isCounted(c) && inWindow(c.date, w));
}

export function activeDaysIn(facts: Facts, w: Window, basis: AnalyticsParams['activeDayBasis']): CivilDate[] {
  const out: CivilDate[] = [];
  for (const [d, v] of facts.days) if (inWindow(d, w) && (basis === 'commits_only' ? v.commits : v.events) > 0) out.push(d);
  return out.sort();
}

/** PRs merged with a usable date in the window. */
export function mergedIn(facts: Facts, w: Window): Facts['prs'] {
  return facts.prs.filter((p) => p.merged !== null && p.merged !== 'unknown' && inWindow(p.merged.date, w));
}

/** The developer's reviews on PRs they did not author, dated in the window. */
export function reviewsIn(facts: Facts, w: Window): Facts['reviews'] {
  return facts.reviews.filter((r) => !r.onOwnPr && r.date !== null && inWindow(r.date, w));
}

/** Distinct canonical PRs reviewed (not authored) in the window: "reviews given" (§10.2). */
export function reviewedPrCount(facts: Facts, w: Window): number {
  return new Set(reviewsIn(facts, w).map((r) => r.review.canonicalPullRequestId)).size;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Per-lineage activity in the window (mirrors and confirmed lineages collapse, §10.1). A commit counts once per lineage
 * it is credited to; `reviews` counts distinct reviewed PRs. Sorted by commits, PRs, reviews (desc), then label.
 */
export function lineageRanking(facts: Facts, w: Window): LineageCount[] {
  const { selection } = facts;
  type Slot = { lineage: Lineage; commits: number; prs: number; reviewed: Set<string> };
  const acc = new Map<string, Slot>();
  const slot = (repositoryId: string): Slot => {
    const lineage = selection.lineageOf(repositoryId);
    let s = acc.get(lineage.id);
    if (s === undefined) acc.set(lineage.id, (s = { lineage, commits: 0, prs: 0, reviewed: new Set() }));
    return s;
  };
  for (const c of countedIn(facts, w)) {
    const seen = new Set<string>();
    for (const r of c.creditedRepos) {
      const id = selection.lineageOf(r).id;
      if (seen.has(id)) continue;
      seen.add(id);
      slot(r).commits += 1;
    }
  }
  for (const p of facts.prs) if (inWindow(p.created, w)) slot(p.pr.repositoryId).prs += 1;
  for (const r of reviewsIn(facts, w)) if (r.repositoryId !== null) slot(r.repositoryId).reviewed.add(r.review.canonicalPullRequestId);
  const out: LineageCount[] = [];
  for (const s of acc.values()) {
    if (s.commits + s.prs + s.reviewed.size === 0) continue;
    const members = s.lineage;
    out.push({
      lineageId: members.id,
      label: members.label,
      fullNames: [...new Set(members.repositoryIds.map((r) => selection.fullNameOf(r)))].sort(cmp),
      repositoryIds: members.repositoryIds,
      commits: s.commits,
      prs: s.prs,
      reviews: s.reviewed.size,
    });
  }
  return out.sort((a, b) => b.commits - a.commits || b.prs - a.prs || b.reviews - a.reviews || cmp(a.label, b.label) || cmp(a.lineageId, b.lineageId));
}
