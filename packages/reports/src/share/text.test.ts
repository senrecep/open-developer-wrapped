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
  shareLanguagePercentText,
  sharePercentText,
  sharePeriodText,
  shareRepoNameText,
  shareTextInventory,
} from './text.js';
import { DEFAULT_SHARE_OPTIONS, SHARE_KPI_ORDER, type ShareOptions, type ShareViewModel } from './types.js';
import { MARKER_ORG, markerPersona } from './test-persona.js';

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
      languages: 'Languages',
      providers: 'Commits by host',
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
    expect(shareFigureText({ kind: 'exact', value: 1234, lowerBound: true })).toBe('≥ 1,234');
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
      'Private repository owners: shown in the shown names and as organisation labels',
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

  it('two active providers with commits on only one host get their own provider line', () => {
    const vm = vmOf({});
    const lines = shareChecklist({ ...vm, providers: null, redaction: { ...vm.redaction, providersNotShown: 'commits_on_one_host' } });
    expect(lines).toContain('Provider split: not shown (commits on one host)');
    expect(lines).not.toContain('Provider split: not shown (one provider)');
  });
});

const OWNER_LINES = [
  'Private repository owners: hidden',
  'Private repository owners: shown in the shown names',
  'Private repository owners: shown as organisation labels',
  'Private repository owners: shown in the shown names and as organisation labels',
];

describe('private owner line matrix (revealPrivateOrgs × revealed subset × on-card/off-card)', () => {
  // Marker persona: private ordinals 1 and 2 are on the card (top three), ordinals 3 (internal) and 4 are off it.
  const ORDINALS = [1, 2, 3, 4];
  const subsets = Array.from({ length: 1 << ORDINALS.length }, (_, mask) => ORDINALS.filter((_, i) => (mask & (1 << i)) !== 0));
  const cases: [boolean, number[]][] = [false, true].flatMap((orgs) => subsets.map((s): [boolean, number[]] => [orgs, s]));

  it.each(cases)('revealOrgs=%s reveal=%j', (revealPrivateOrgs, revealPrivateOrdinals) => {
    const vm = vmOf({ revealPrivateOrgs, revealPrivateOrdinals });
    const onCardRevealed = revealPrivateOrdinals.filter((o) => o <= 2).length;
    const inNames = revealPrivateOrgs ? onCardRevealed : 0;
    const labels = revealPrivateOrgs ? 2 - onCardRevealed : 0;
    expect(vm.redaction).toMatchObject({ privateRepoCount: 2, privateNamesRevealed: onCardRevealed, privateOwnersInNames: inNames, privateOwnerLabels: labels });

    // The counts agree with the card nodes.
    const nodes = vm.topRepos.map((t) => t.name);
    expect(nodes.filter((n) => n.kind === 'private_revealed' && n.name.startsWith(`${MARKER_ORG}/`)).length).toBe(inNames);
    expect(nodes.filter((n) => n.kind === 'private' && n.org !== null).length).toBe(labels);

    // Exactly one of the four owner lines, and the one the counts call for.
    const lines = shareChecklist(vm).filter((l) => l.startsWith('Private repository owners:'));
    expect(lines).toHaveLength(1);
    const line = lines[0] as string;
    expect(OWNER_LINES).toContain(line);
    expect(line).toBe(OWNER_LINES[(inNames > 0 ? 1 : 0) + (labels > 0 ? 2 : 0)]);

    // The inventory carries the line, and prints an owner exactly when the line says one is shown.
    const inv = shareTextInventory(vm);
    expect(inv.has(line)).toBe(true);
    for (const other of OWNER_LINES) if (other !== line) expect(inv.has(other)).toBe(false);
    const ownerTexts = [...inv].filter((t) => t.includes(MARKER_ORG));
    expect(ownerTexts.length > 0).toBe(line !== OWNER_LINES[0]);
    expect(ownerTexts.filter((t) => t.startsWith(`${MARKER_ORG}/`)).length).toBe(inNames);
    expect(ownerTexts.filter((t) => t.startsWith('Private repo #')).length).toBe(labels);

    // Revealing an off-card repository changes nothing on the card.
    const onCardOnly = vmOf({ revealPrivateOrgs, revealPrivateOrdinals: revealPrivateOrdinals.filter((o) => o <= 2) });
    expect(vm.topRepos).toEqual(onCardOnly.topRepos);
    expect(vm.redaction).toEqual(onCardOnly.redaction);
  });

  it('a share without private repositories has no owner line', () => {
    for (const revealPrivateOrgs of [false, true]) {
      const lines = shareChecklist(vmOf({ revealPrivateOrgs }, true));
      expect(lines.some((l) => l.startsWith('Private repository owners:'))).toBe(false);
    }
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
    for (const l of vm.languages) expect(inv.has(l.name) && inv.has(shareLanguagePercentText(l))).toBe(true);
    for (const p of vm.providers ?? []) expect(inv.has(p.provider) && inv.has(sharePercentText(p.sharePermille))).toBe(true);
    if (vm.archetype !== null) expect(inv.has(shareArchetypeText(vm.archetype))).toBe(true);
    for (const h of shareHourLabels()) expect(inv.has(h)).toBe(true);
  });

  it('language percents: whole percents, and "<1%" only for an unknown-language row at 0 (as on Wrapped)', () => {
    const l = (sharePermille: number, kind?: 'language' | 'other' | 'unknown') => ({ name: 'x' as never, sharePermille, ...(kind ? { kind } : {}) });
    expect(shareLanguagePercentText(l(350, 'language'))).toBe('35%');
    expect(shareLanguagePercentText(l(520, 'other'))).toBe('52%');
    expect(shareLanguagePercentText(l(30, 'unknown'))).toBe('3%');
    expect(shareLanguagePercentText(l(0, 'unknown'))).toBe('<1%');
    expect(shareLanguagePercentText(l(610))).toBe('61%');
    const vm = { ...vmOf(), languages: [{ name: 'TypeScript' as never, sharePermille: 1000, kind: 'language' as const }, { name: 'Unknown language' as never, sharePermille: 0, kind: 'unknown' as const }] };
    const inv = shareTextInventory(vm);
    expect(inv.has('<1%')).toBe(true);
    expect(inv.has('Unknown language')).toBe(true);
  });

  it('never contains a private name the owner did not reveal', () => {
    for (const t of shareTextInventory(vmOf())) expect(t).not.toContain('zz-');
  });

  it('lists the initials of a shown name (monogram)', () => {
    expect(shareTextInventory(vmOf()).has('OC')).toBe(true);
  });
});
