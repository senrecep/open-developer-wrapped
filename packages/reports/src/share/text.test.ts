// The share text table (report §11.5): every template, and the inventory covers every string a card can print.
import { describe, expect, it } from 'vitest';
import { ARCHETYPE_NAMES } from '../archetype-names.js';
import type { ArchetypeId } from '../wrapped-types.js';
import { buildShareViewModel } from './build.js';
import { revealName } from './names.js';
import {
  SHARE_KPI_LABELS,
  SHARE_NEVER_INCLUDED,
  SHARE_STATIC,
  shareArchetypeText,
  shareChecklist,
  shareFigureText,
  shareHourLabels,
  sharePercentText,
  sharePeriodText,
  shareRepoNameText,
  shareTextInventory,
} from './text.js';
import { DEFAULT_SHARE_OPTIONS, SHARE_KPI_ORDER, type ShareOptions, type ShareViewModel } from './types.js';
import { markerPersona } from './test-persona.js';

function vmOf(options: Partial<ShareOptions> = {}, publicOnly = false): ShareViewModel {
  const p = markerPersona({ publicOnly });
  return buildShareViewModel(p.input, p.params, p.ctx, { ...DEFAULT_SHARE_OPTIONS, ...options }).share;
}

describe('static texts', () => {
  it('pins the static table', () => {
    expect(SHARE_STATIC).toEqual({
      title: 'Developer Wrapped',
      footer: 'Made with Open Developer Wrapped',
      quiet: 'A quiet year',
      quietNote: 'A quiet year',
      topRepos: 'Top repositories',
      languages: 'Top languages',
      providers: 'Providers',
      archetype: 'Archetype',
      activity: 'Activity',
      hours: 'By hour',
    });
    expect(SHARE_KPI_LABELS).toEqual({
      commits: 'Commits',
      active_days: 'Active days',
      longest_streak: 'Longest streak (days)',
      prs_opened: 'Pull requests opened',
      prs_merged: 'Pull requests merged',
      reviews_given: 'Reviews given',
    });
    expect(Object.keys(SHARE_KPI_LABELS).sort()).toEqual([...SHARE_KPI_ORDER].sort());
    expect(shareHourLabels()).toEqual(['0', '6', '12', '18']);
  });
});

describe('templates', () => {
  it('figures', () => {
    expect(shareFigureText({ kind: 'exact', value: 1234, lowerBound: false })).toBe('1,234');
    expect(shareFigureText({ kind: 'exact', value: 1234, lowerBound: true })).toBe('1,234+');
    expect(shareFigureText({ kind: 'exact', value: 0, lowerBound: false })).toBe('0');
    expect(shareFigureText({ kind: 'bucket', floor: 0, lowerBound: false })).toBe('under 10');
    expect(shareFigureText({ kind: 'bucket', floor: 10, lowerBound: false })).toBe('10+');
    expect(shareFigureText({ kind: 'bucket', floor: 250, lowerBound: true })).toBe('250+');
    expect(shareFigureText({ kind: 'bucket', floor: 1000, lowerBound: false })).toBe('1k+');
    expect(shareFigureText({ kind: 'bucket', floor: 2500, lowerBound: false })).toBe('2.5k+');
    expect(shareFigureText({ kind: 'bucket', floor: 100000, lowerBound: false })).toBe('100k+');
  });

  it('repository names', () => {
    expect(shareRepoNameText({ kind: 'private', ordinal: 2, org: null })).toBe('Private repo #2');
    expect(shareRepoNameText({ kind: 'private', ordinal: 2, org: revealName('acme') })).toBe('Private repo #2 · acme');
    expect(shareRepoNameText({ kind: 'public_hidden', ordinal: 1 })).toBe('Public repo #1');
    expect(shareRepoNameText({ kind: 'public', name: revealName('octo-org/tool') })).toBe('octo-org/tool');
    expect(shareRepoNameText({ kind: 'private_revealed', name: revealName('acme/secret') })).toBe('acme/secret');
  });

  it('percentages', () => {
    expect(sharePercentText(423)).toBe('42%');
    expect(sharePercentText(425)).toBe('43%');
    expect(sharePercentText(0)).toBe('0%');
    expect(sharePercentText(1000)).toBe('100%');
  });

  it('periods', () => {
    expect(sharePeriodText({ kind: 'year', start: { year: 2025, month: 1, day: 1 }, end: { year: 2025, month: 12, day: 31 } })).toBe('2025');
    expect(sharePeriodText({ kind: 'month', start: { year: 2025, month: 3, day: 1 }, end: { year: 2025, month: 3, day: 31 } })).toBe('March 2025');
    expect(sharePeriodText({ kind: 'custom', start: { year: 2025, month: 1, day: 1 }, end: { year: 2025, month: 6, day: 30 } })).toBe('1 Jan 2025 – 30 Jun 2025');
  });

  it('archetypes', () => {
    for (const id of Object.keys(ARCHETYPE_NAMES) as ArchetypeId[]) expect(shareArchetypeText(id)).toBe(ARCHETYPE_NAMES[id]);
    expect(shareArchetypeText('night_owl')).toBe('Night Owl');
  });
});

describe('checklist', () => {
  it('default share', () => {
    expect(shareChecklist(vmOf())).toEqual([
      'Private repository names: hidden (2)',
      'Private repository owners: hidden',
      'Public repository names: shown',
      'Counts: exact',
      'Activity pattern: hidden because private repositories contributed',
      'Name: shown',
      'Provider split: shown',
      SHARE_NEVER_INCLUDED,
    ]);
    expect(SHARE_NEVER_INCLUDED).toBe('Never included: emails, commit messages, pull request titles');
  });

  it('every option flips its line', () => {
    expect(shareChecklist(vmOf({ revealPrivateOrdinals: [1], revealPrivateOrgs: true, hidePublicNames: true, roundCounts: true, activity: 'hide', initials: true, hideProviders: true }))).toEqual([
      'Private repository names: 1 of 2 shown',
      'Private repository owners: shown',
      'Public repository names: hidden',
      'Counts: rounded',
      'Activity pattern: hidden',
      'Name: initials only',
      'Provider split: hidden',
      SHARE_NEVER_INCLUDED,
    ]);
    expect(shareChecklist(vmOf({ activity: 'show' }))).toContain('Activity pattern: shown');
    // A revealed private name carries no owner unless owners are shown, so the line stays "hidden".
    expect(shareChecklist(vmOf({ revealPrivateOrdinals: [1] }))).toContain('Private repository owners: hidden');
    const pub = shareChecklist(vmOf({}, true));
    expect(pub[0]).toBe('Private repository names: none in this report');
    expect(pub).not.toContain('Private repository owners: hidden');
    expect(pub).toContain('Activity pattern: shown');
  });

  it('unavailable activity and a single provider', () => {
    const vm = vmOf({ activity: 'show' });
    const lines = shareChecklist({ ...vm, activity: null, providers: null, redaction: { ...vm.redaction, activityHidden: true, activityHiddenReason: 'unavailable' } });
    expect(lines).toContain('Activity pattern: not available');
    expect(lines).toContain('Provider split: not shown (one provider)');
  });
});

describe('inventory', () => {
  const variants: [string, Partial<ShareOptions>, boolean][] = [
    ['default', {}, false],
    ['everything revealed', { revealPrivateOrdinals: [1, 2], revealPrivateOrgs: true, activity: 'show' }, false],
    ['hidden and rounded', { hidePublicNames: true, roundCounts: true, initials: true, hideProviders: true, activity: 'hide' }, false],
    ['public only', {}, true],
  ];

  it.each(variants)('%s: contains every checklist line and every card text', (_, options, publicOnly) => {
    const vm = vmOf(options, publicOnly);
    const inv = shareTextInventory(vm);
    for (const line of shareChecklist(vm)) expect(inv.has(line)).toBe(true);
    for (const t of Object.values(SHARE_STATIC)) expect(inv.has(t)).toBe(true);
    expect(inv.has(sharePeriodText(vm.period))).toBe(true);
    expect(inv.has(vm.identity.text)).toBe(true);
    for (const k of vm.kpis) {
      expect(inv.has(SHARE_KPI_LABELS[k.id])).toBe(true);
      expect(inv.has(shareFigureText(k.figure))).toBe(true);
    }
    for (const r of vm.topRepos) {
      expect(inv.has(shareRepoNameText(r.name))).toBe(true);
      expect(inv.has(shareFigureText(r.commits))).toBe(true);
      expect(inv.has(sharePercentText(r.sharePermille))).toBe(true);
    }
    for (const l of vm.languages) expect(inv.has(l.name) && inv.has(sharePercentText(l.sharePermille))).toBe(true);
    for (const p of vm.providers ?? []) expect(inv.has(p.provider) && inv.has(sharePercentText(p.sharePermille))).toBe(true);
    if (vm.archetype !== null) expect(inv.has(shareArchetypeText(vm.archetype))).toBe(true);
    for (const h of shareHourLabels()) expect(inv.has(h)).toBe(true);
  });

  it('never contains a private name the owner did not reveal', () => {
    for (const t of shareTextInventory(vmOf())) expect(t).not.toContain('zz-');
  });

  it('lists the initials of a shown name (monogram)', () => {
    expect(shareTextInventory(vmOf()).has('OC')).toBe(true);
  });
});
