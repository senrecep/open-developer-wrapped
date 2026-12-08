// The share text table (report §11.5): every string a share renderer may print, as fixed English (en-US) templates
// over the ShareViewModel. Renderers take all text from here; shareTextInventory(vm) is the closed set of strings a
// card for `vm` can contain, so a test can check every text node of a rendered card against it. No @odw/analytics
// import: the web bundle loads this module at run time.
import { ARCHETYPE_NAMES } from '../archetype-names.js';
import type { ArchetypeId } from '../wrapped-types.js';
import { initialsOf } from './names.js';
import type { ShareFigure, ShareKpiId, ShareRepoName, ShareViewModel } from './types.js';

export const SHARE_STATIC = {
  title: 'Developer Wrapped',
  footer: 'Made with Open Developer Wrapped',
  quiet: 'A quiet year',
  /** Same text as `quiet`: the name the card layout reads. */
  quietNote: 'A quiet year',
  topRepos: 'Top repositories',
  languages: 'Languages',
  providers: 'Commits by host',
  archetype: 'Archetype',
  activity: 'Activity',
  hours: 'By hour',
} as const;

export const SHARE_KPI_LABELS: Readonly<Record<ShareKpiId, string>> = {
  commits: 'Commits',
  active_days: 'Active days',
  longest_streak: 'Longest streak (days)',
  prs_opened: 'Pull requests opened',
  prs_merged: 'Pull requests merged',
  reviews_given: 'Reviews given',
};

export const SHARE_NEVER_INCLUDED = 'Never included: emails, commit messages, pull request titles';

const NUMBER = new Intl.NumberFormat('en-US');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const HOUR_LABELS: readonly string[] = ['0', '6', '12', '18'];

function bucketText(floor: number): string {
  if (floor <= 0) return 'under 10';
  if (floor >= 1000) return `${NUMBER.format(floor / 1000)}k+`;
  return `${NUMBER.format(floor)}+`;
}

/**
 * '1,234', or '≥ 1,234' for a lower bound (partial coverage, a streak that may be longer: the same ≥ the dashboard and
 * the public page print beside the ochre mark); rounded buckets read '250+', '1k+', '2.5k+' or 'under 10'.
 */
export function shareFigureText(f: ShareFigure): string {
  if (f.kind === 'bucket') return bucketText(f.floor);
  return `${f.lowerBound ? '≥ ' : ''}${NUMBER.format(f.value)}`;
}

/** True when a figure is an exact count marked as a lower bound (drawn with the ochre partial mark). */
export function shareFigureIsLowerBound(f: ShareFigure): boolean {
  return f.kind === 'exact' && f.lowerBound;
}

/** 'Private repo #2', 'Private repo #2 · acme', 'Public repo #1', or the name the owner chose to show. */
export function shareRepoNameText(n: ShareRepoName): string {
  switch (n.kind) {
    case 'public':
    case 'private_revealed':
      return n.name;
    case 'public_hidden':
      return `Public repo #${n.ordinal}`;
    case 'private':
      return n.org === null ? `Private repo #${n.ordinal}` : `Private repo #${n.ordinal} · ${n.org}`;
  }
}

/** A permille share as a whole percentage: '42%'. */
export function sharePercentText(permille: number): string {
  return `${Math.round(permille / 10)}%`;
}

/**
 * A share language row's percent: sharePercentText, except an unknown-language row at 0 (its share is above 0 but rounds
 * under 1%), which reads '<1%' as on the Wrapped languages screen, never '0%' for activity that exists.
 */
export function shareLanguagePercentText(l: ShareViewModel['languages'][number]): string {
  return l.kind === 'unknown' && l.sharePermille <= 0 ? '<1%' : sharePercentText(l.sharePermille);
}

function monthName(month: number): string {
  return MONTHS[month - 1] ?? String(month);
}

/** '2025', 'March 2025', or '1 Jan 2025 – 30 Jun 2025' for a custom range (inclusive end). */
export function sharePeriodText(period: ShareViewModel['period']): string {
  const { start, end } = period;
  if (period.kind === 'year') return String(start.year);
  if (period.kind === 'month') return `${monthName(start.month)} ${start.year}`;
  const day = (d: { year: number; month: number; day: number }): string => `${d.day} ${monthName(d.month).slice(0, 3)} ${d.year}`;
  return `${day(start)} – ${day(end)}`;
}

export function shareArchetypeText(id: ArchetypeId): string {
  return ARCHETYPE_NAMES[id];
}

/** Labels of the by-hour axis, at hours 0, 6, 12 and 18. */
export function shareHourLabels(): readonly string[] {
  return HOUR_LABELS;
}

function activityLine(vm: ShareViewModel): string {
  if (vm.activity !== null) return 'Activity pattern: shown';
  switch (vm.redaction.activityHiddenReason) {
    case 'private_repos':
      return 'Activity pattern: hidden because private repositories contributed';
    case 'option':
      return 'Activity pattern: hidden';
    default:
      return 'Activity pattern: not available';
  }
}

function providerLine(vm: ShareViewModel): string {
  if (vm.redaction.providersHidden) return 'Provider split: hidden';
  if (vm.providers !== null) return 'Provider split: shown';
  return vm.redaction.providersNotShown === 'commits_on_one_host' ? 'Provider split: not shown (commits on one host)' : 'Provider split: not shown (one provider)';
}

/** Where private repository owners appear on the card: exactly one of four fixed lines. */
function ownerLine(inNames: boolean, asLabels: boolean): string {
  if (inNames && asLabels) return 'Private repository owners: shown in the shown names and as organisation labels';
  if (inNames) return 'Private repository owners: shown in the shown names';
  if (asLabels) return 'Private repository owners: shown as organisation labels';
  return 'Private repository owners: hidden';
}

/** The "What's in this image" list: one line per kind of information and how it is shown. */
export function shareChecklist(vm: ShareViewModel): string[] {
  const d = vm.redaction;
  const lines: string[] = [];
  if (d.privateRepoCount === 0) lines.push('Private repository names: none in this report');
  else if (d.privateNamesRevealed === 0) lines.push(`Private repository names: hidden (${NUMBER.format(d.privateRepoCount)})`);
  else lines.push(`Private repository names: ${NUMBER.format(d.privateNamesRevealed)} of ${NUMBER.format(d.privateRepoCount)} shown`);
  if (d.privateRepoCount > 0) lines.push(ownerLine(d.privateOwnersInNames > 0, d.privateOwnerLabels > 0));
  lines.push(d.publicNamesHidden ? 'Public repository names: hidden' : 'Public repository names: shown');
  lines.push(d.countsRounded ? 'Counts: rounded' : 'Counts: exact');
  lines.push(activityLine(vm));
  lines.push(d.initials ? 'Name: initials only' : 'Name: shown');
  lines.push(providerLine(vm));
  lines.push(SHARE_NEVER_INCLUDED);
  return lines;
}

/** Every string any renderer may emit for `vm`: the static texts plus each templated value. */
export function shareTextInventory(vm: ShareViewModel): ReadonlySet<string> {
  const out = new Set<string>(Object.values(SHARE_STATIC));
  out.add(sharePeriodText(vm.period));
  out.add(vm.identity.text);
  if (vm.identity.kind === 'name') out.add(initialsOf(vm.identity.text));
  for (const k of vm.kpis) {
    out.add(SHARE_KPI_LABELS[k.id]);
    out.add(shareFigureText(k.figure));
  }
  for (const r of vm.topRepos) {
    out.add(String(r.position));
    out.add(shareRepoNameText(r.name));
    out.add(shareFigureText(r.commits));
    out.add(sharePercentText(r.sharePermille));
  }
  for (const l of vm.languages) {
    out.add(l.name);
    out.add(shareLanguagePercentText(l));
  }
  for (const p of vm.providers ?? []) {
    out.add(p.provider);
    out.add(sharePercentText(p.sharePermille));
  }
  if (vm.archetype !== null) out.add(shareArchetypeText(vm.archetype));
  for (const h of HOUR_LABELS) out.add(h);
  for (const line of shareChecklist(vm)) out.add(line);
  return out;
}
