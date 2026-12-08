// The share allow-list (report §11.5): a share built from the marker persona carries no private name, owner, email,
// commit message, pull request title or description unless the owner revealed that one name.
import { describe, expect, it } from 'vitest';
import type { CivilDate, InstantUtc } from '@odw/domain';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, PROV_BETA, monthRange, persona as analyticsPersona, yearParams } from '@odw/analytics/test-support';
import { buildWrapped } from '../wrapped.js';
import type { WrappedFigure } from '../wrapped-types.js';
import { percentViaPermille } from '../dashboard.js';
import { buildShareViewModel, bucketFloor } from './build.js';
import { shareChecklist, sharePercentText, sharePeriodText } from './text.js';
import { OTHER_LANGUAGES_LABEL, UNKNOWN_LANGUAGE_LABEL } from '../language-rows.js';
import { DEFAULT_SHARE_OPTIONS, SHARE_LANGUAGE_GROUP_LABELS, type ShareFigure, type ShareKpiId, type ShareOptions } from './types.js';
import {
  BETA_PUBLIC_NAME,
  INTERNAL_NAME,
  MARKER_DESCRIPTION,
  MARKER_EMAIL,
  MARKER_MESSAGE,
  MARKER_ORG,
  MARKER_PREFIX,
  MARKER_TITLE,
  PRIVATE_NAMES,
  PUBLIC_NAME,
  markerPersona,
} from './test-persona.js';

function build(options: Partial<ShareOptions> = {}, persona = markerPersona()) {
  return buildShareViewModel(persona.input, persona.params, persona.ctx, { ...DEFAULT_SHARE_OPTIONS, ...options });
}

const ALL_REVEALED: Partial<ShareOptions> = { revealPrivateOrdinals: [1, 2, 3, 4, 5], revealPrivateOrgs: true, activity: 'show' };

describe('marker persona (control)', () => {
  it('carries every marker in its input', () => {
    const json = JSON.stringify(markerPersona().input);
    for (const m of [MARKER_EMAIL, MARKER_MESSAGE, MARKER_TITLE, MARKER_DESCRIPTION, MARKER_ORG, ...PRIVATE_NAMES, INTERNAL_NAME]) expect(json).toContain(m);
  });
});

describe('buildShareViewModel allow-list', () => {
  it('the default share contains no marker at all', () => {
    const { share, composer } = build();
    expect(JSON.stringify(share)).not.toContain(MARKER_PREFIX);
    // The composer (owner only, never rendered) lists the private repositories so the owner can pick what to reveal.
    expect(composer.privateRepos.map((p) => p.fullName)).toEqual([PRIVATE_NAMES[0], PRIVATE_NAMES[1], INTERNAL_NAME, PRIVATE_NAMES[2]]);
    expect(composer.privateRepos.map((p) => p.ordinal)).toEqual([1, 2, 3, 4]);
    expect(composer.privateRepos.every((p) => p.org === MARKER_ORG)).toBe(true);
    expect(composer.publicRepoCount).toBe(2);
    expect(composer.hasPrivateActivity).toBe(true);
  });

  it('the card lists the top three repositories by commits, private ones by ordinal', () => {
    const { share } = build();
    expect(share.topRepos.map((r) => r.name)).toEqual([
      { kind: 'private', ordinal: 1, org: null },
      { kind: 'private', ordinal: 2, org: null },
      { kind: 'public', name: PUBLIC_NAME },
    ]);
    expect(share.topRepos.map((r) => r.position)).toEqual([1, 2, 3]);
    expect(share.topRepos.map((r) => r.commits)).toEqual([40, 30, 25].map((value) => ({ kind: 'exact', value, lowerBound: false })));
    expect(share.topRepos[0]?.sharePermille).toBe(Math.round((40 / 137) * 1000));
    expect(share.redaction).toMatchObject({ privateRepoCount: 2, privateNamesRevealed: 0, privateOwnersInNames: 0, privateOwnerLabels: 0 });
  });

  it('reveal=[1] shows exactly the ordinal-1 repository name, without its owner', () => {
    const { share } = build({ revealPrivateOrdinals: [1] });
    const json = JSON.stringify(share);
    const repoOnly = (PRIVATE_NAMES[0] as string).split('/')[1] as string;
    expect(json).toContain(repoOnly);
    expect(json).not.toContain(MARKER_ORG);
    for (const other of [PRIVATE_NAMES[1], PRIVATE_NAMES[2], INTERNAL_NAME]) expect(json).not.toContain((other as string).split('/')[1]);
    expect(share.topRepos[0]?.name).toEqual({ kind: 'private_revealed', name: repoOnly });
    expect(share.topRepos[1]?.name).toEqual({ kind: 'private', ordinal: 2, org: null });
    expect(share.redaction).toMatchObject({ privateNamesRevealed: 1, privateOwnersInNames: 0, privateOwnerLabels: 0 });
  });

  it('reveal=[1] with revealOrgs shows the full name, and the other private repositories with their owner', () => {
    const { share } = build({ revealPrivateOrdinals: [1], revealPrivateOrgs: true });
    expect(share.topRepos[0]?.name).toEqual({ kind: 'private_revealed', name: PRIVATE_NAMES[0] });
    expect(share.topRepos[1]?.name).toEqual({ kind: 'private', ordinal: 2, org: MARKER_ORG });
    expect(share.redaction).toMatchObject({ privateNamesRevealed: 1, privateOwnersInNames: 1, privateOwnerLabels: 1 });
    expect(shareChecklist(share)).toContain('Private repository owners: shown in the shown names and as organisation labels');
  });

  it('a revealed nested path shows its last segment only, never a subgroup', () => {
    const p = markerPersona();
    const repo = p.input.repositories.find((r) => r.fullName === PRIVATE_NAMES[0]);
    if (repo === undefined) throw new Error('expected the private-1 repository');
    const nested = 'zz-org-marker/zz-subgroup-marker/zz-deep-marker';
    const input = { ...p.input, repositories: p.input.repositories.map((r) => (r === repo ? { ...r, fullName: nested } : r)) };
    const vm = buildShareViewModel(input, p.params, p.ctx, { ...DEFAULT_SHARE_OPTIONS, revealPrivateOrdinals: [1] });
    const json = JSON.stringify(vm.share);
    expect(vm.share.topRepos[0]?.name).toEqual({ kind: 'private_revealed', name: 'zz-deep-marker' });
    expect(json).not.toContain('zz-subgroup-marker');
    expect(json).not.toContain(MARKER_ORG);
    expect(vm.composer.privateRepos[0]?.fullName).toBe(nested);
  });

  it('owners count as shown when every private repository on the card is revealed with its full name', () => {
    const { share } = build({ revealPrivateOrdinals: [1, 2], revealPrivateOrgs: true });
    expect(share.topRepos.slice(0, 2).map((r) => r.name)).toEqual([
      { kind: 'private_revealed', name: PRIVATE_NAMES[0] },
      { kind: 'private_revealed', name: PRIVATE_NAMES[1] },
    ]);
    expect(JSON.stringify(share)).toContain(MARKER_ORG);
    expect(share.redaction).toMatchObject({ privateRepoCount: 2, privateNamesRevealed: 2, privateOwnersInNames: 2, privateOwnerLabels: 0 });
    expect(shareChecklist(share)).toContain('Private repository owners: shown in the shown names');
  });

  it('owners stay hidden when the revealed names carry no owner', () => {
    const { share } = build({ revealPrivateOrdinals: [1, 2] });
    expect(JSON.stringify(share)).not.toContain(MARKER_ORG);
    expect(share.redaction).toMatchObject({ privateOwnersInNames: 0, privateOwnerLabels: 0 });
    expect(shareChecklist(share)).toContain('Private repository owners: hidden');

    // With the owner option on, a revealed full name without an owner segment shows no owner either.
    const p = markerPersona();
    const ownerless = new Set([PRIVATE_NAMES[0], PRIVATE_NAMES[1]]);
    const input = {
      ...p.input,
      repositories: p.input.repositories.map((r) => (ownerless.has(r.fullName) ? { ...r, fullName: (r.fullName.split('/')[1] as string) } : r)),
    };
    const vm = buildShareViewModel(input, p.params, p.ctx, { ...DEFAULT_SHARE_OPTIONS, revealPrivateOrdinals: [1, 2], revealPrivateOrgs: true });
    expect(vm.share.topRepos.slice(0, 2).every((r) => r.name.kind === 'private_revealed')).toBe(true);
    expect(JSON.stringify(vm.share)).not.toContain(MARKER_ORG);
    expect(vm.share.redaction).toMatchObject({ privateOwnersInNames: 0, privateOwnerLabels: 0 });
    expect(shareChecklist(vm.share)).toContain('Private repository owners: hidden');
  });

  it('revealOrgs shows only the owner, never a repository name', () => {
    const { share } = build({ revealPrivateOrgs: true });
    const json = JSON.stringify(share);
    expect(json).toContain(MARKER_ORG);
    for (const name of [...PRIVATE_NAMES, INTERNAL_NAME]) expect(json).not.toContain(name.split('/')[1]);
    expect(share.topRepos[0]?.name).toEqual({ kind: 'private', ordinal: 1, org: MARKER_ORG });
    expect(share.redaction).toMatchObject({ privateOwnersInNames: 0, privateOwnerLabels: 2 });
    expect(shareChecklist(share)).toContain('Private repository owners: shown as organisation labels');
  });

  it('with every reveal option on, emails, messages, titles and descriptions still never appear', () => {
    const { share } = build(ALL_REVEALED);
    const json = JSON.stringify(share);
    for (const m of [MARKER_EMAIL, 'zz-email-marker', MARKER_MESSAGE, MARKER_TITLE, MARKER_DESCRIPTION]) expect(json).not.toContain(m);
    expect(share.activity).not.toBeNull();
  });

  it('internal repositories count as private', () => {
    const persona = markerPersona();
    const repo = persona.input.repositories.find((r) => r.fullName === INTERNAL_NAME);
    expect(repo?.visibility).toBe('internal');
    const { share, composer } = build({}, persona);
    expect(composer.privateRepos.find((p) => p.fullName === INTERNAL_NAME)?.ordinal).toBe(3);
    const hiddenPublic = build({ hidePublicNames: true }, persona).share;
    expect(hiddenPublic.topRepos[2]?.name).toEqual({ kind: 'public_hidden', ordinal: 1 });
    expect(JSON.stringify(share)).not.toContain(INTERNAL_NAME);
  });

  it('a repository whose visibility is not in the input counts as private', () => {
    const persona = markerPersona({ publicOnly: true });
    persona.input = { ...persona.input, repositories: persona.input.repositories.filter((r) => r.fullName !== PUBLIC_NAME) };
    const { share, composer } = build({}, persona);
    // Without a repository record the lineage is known only by its local id, and counts as private.
    expect(composer.privateRepos).toEqual([{ ordinal: 1, fullName: 'pub', org: null }]);
    expect(share.topRepos.find((r) => r.name.kind === 'private')?.name).toEqual({ kind: 'private', ordinal: 1, org: null });
    expect(composer.hasPrivateActivity).toBe(true);
    expect(share.activity).toBeNull();
  });

  it('hidePublicNames hides public names by ordinal', () => {
    const { share } = build({ hidePublicNames: true });
    expect(JSON.stringify(share)).not.toContain(PUBLIC_NAME);
    expect(share.redaction.publicNamesHidden).toBe(true);
  });

  it('activity is hidden by default when private repositories contributed', () => {
    const { share } = build();
    expect(share.activity).toBeNull();
    expect(share.redaction).toMatchObject({ activityHidden: true, activityHiddenReason: 'private_repos' });
    expect(build({ activity: 'hide' }).share.redaction.activityHiddenReason).toBe('option');
    const shown = build({ activity: 'show' }).share;
    expect(shown.activity?.byHourPermille).toHaveLength(24);
    expect(shown.redaction).toMatchObject({ activityHidden: false, activityHiddenReason: null });
  });

  it('an all-public period shows the activity pattern by default', () => {
    const persona = markerPersona({ publicOnly: true });
    const { share, composer } = build({}, persona);
    expect(composer.hasPrivateActivity).toBe(false);
    expect(composer.privateRepos).toEqual([]);
    const act = share.activity;
    expect(act).not.toBeNull();
    expect(act?.heatmapStart).toEqual({ year: 2025, month: 1, day: 1 });
    expect(act?.heatmap).toHaveLength(365);
    expect(act?.heatmap.some((l) => l > 0)).toBe(true);
    expect(act?.byHourPermille).toHaveLength(24);
    const sum = act?.byHourPermille.reduce((a, b) => a + b, 0) ?? 0;
    expect(Math.abs(sum - 1000)).toBeLessThanOrEqual(12);
    expect(share.redaction.privateRepoCount).toBe(0);
  });

  it('a private pull request in the period hides the activity pattern under the all-events day basis', () => {
    const persona = markerPersona({ publicOnly: true });
    persona.params = { ...persona.params, activeDayBasis: 'all_events' };
    expect(build({}, persona).share.activity).not.toBeNull();
    const repo = persona.input.repositories.find((r) => r.fullName === BETA_PUBLIC_NAME);
    if (repo === undefined) throw new Error('missing beta repository');
    // Hidden through its pull requests only: the repository has no commits or reviews of its own in the ranking.
    persona.input = {
      ...persona.input,
      pullRequests: [...persona.input.pullRequests, { ...persona.input.pullRequests[0]!, id: 'pr-x', canonicalPullRequestId: 'cpr-x', repositoryId: 'unknown-repo' }],
    };
    expect(build({}, persona).share.redaction.activityHiddenReason).toBe('private_repos');
  });

  it('roundCounts turns every figure into a bucket', () => {
    const { share } = build({ roundCounts: true });
    for (const k of share.kpis) expect(k.figure.kind).toBe('bucket');
    for (const r of share.topRepos) expect(r.commits.kind).toBe('bucket');
    expect(share.topRepos.map((r) => r.commits)).toEqual([25, 25, 25].map((floor) => ({ kind: 'bucket', floor, lowerBound: false })));
    expect(share.kpis.find((k) => k.id === 'commits')?.figure).toEqual({ kind: 'bucket', floor: 100, lowerBound: false });
    expect(share.redaction.countsRounded).toBe(true);
  });

  it('bucket floors', () => {
    expect([0, 9, 10, 24, 25, 99, 100, 999, 1000, 2499, 2500, 99_999, 100_000, 5_000_000].map(bucketFloor)).toEqual([
      0, 0, 10, 10, 25, 50, 100, 500, 1000, 1000, 2500, 50_000, 100_000, 100_000,
    ]);
  });

  it('identity: the name, or initials only; an email-like name is never printed', () => {
    expect(build().share.identity).toEqual({ kind: 'name', text: 'Octo Cat' });
    expect(build({ initials: true }).share.identity).toEqual({ kind: 'initials', text: 'OC' });
    const persona = markerPersona();
    persona.ctx = { ...persona.ctx, displayName: MARKER_EMAIL };
    const { share } = build({}, persona);
    expect(share.identity.kind).toBe('initials');
    expect(JSON.stringify(share)).not.toContain('zz-email-marker');
  });

  it('providers: shares per provider key, or null when hidden', () => {
    const { share } = build();
    expect(share.providers?.map((p) => p.provider).sort()).toEqual(['prov-alpha', 'prov-beta']);
    const total = share.providers?.reduce((a, p) => a + p.sharePermille, 0) ?? 0;
    expect(Math.abs(total - 1000)).toBeLessThanOrEqual(1);
    expect(build({ hideProviders: true }).share.providers).toBeNull();
    expect(build({ hideProviders: true }).share.redaction.providersHidden).toBe(true);
  });

  it('providers: commits by host only (no pull requests or reviews), the counts of the Wrapped providers screen', () => {
    const persona = markerPersona();
    const { share } = build({}, persona);
    const vm = buildWrapped(persona.input, persona.params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
    const slot = vm.screens.find((x) => x.id === 'providers');
    if (slot?.state !== 'shown' || slot.screen.id !== 'providers') throw new Error('providers not shown');
    const commits = new Map(slot.screen.providers.map((p) => [p.providerId, p.commits.kind === 'value' || p.commits.kind === 'lower_bound' ? p.commits.value : 0]));
    const total = [...commits.values()].reduce((a, b) => a + b, 0);
    for (const p of share.providers ?? []) expect(p.sharePermille).toBe(Math.round(((commits.get(p.provider) ?? 0) / total) * 1000));
    // Fully collected: the split carries no partial mark.
    expect(vm.coverage.note).toBeNull();
    expect(share.providers?.every((p) => p.partial === false)).toBe(true);
  });

  it('providers: under a coverage gap the commits split is kept and marked partial, never hidden', () => {
    const persona = markerPersona();
    let flipped = false;
    const coverage = persona.input.coverage.map((cell) => {
      if (flipped || cell.status !== 'synced' || !cell.month.startsWith('2025')) return cell;
      flipped = true;
      return { ...cell, status: 'not_synced' as const };
    });
    expect(flipped).toBe(true);
    const gapped = { ...persona, input: { ...persona.input, coverage } };
    expect(buildWrapped(gapped.input, gapped.params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' }).coverage.note).not.toBeNull();
    const { share } = build({}, gapped);
    expect(share.providers?.length).toBe(2);
    expect(share.providers?.every((p) => p.partial === true)).toBe(true);
  });

  it('providers: with commits seen on two hosts the band splits per-host counts, the insight distinct commits', () => {
    // multi_provider: 30 commits on alpha only, 20 on beta only, 5 seen on both (55 distinct, 60 per-host).
    const p = analyticsPersona('multi_provider');
    const ctx = { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' as const };
    const { share } = buildShareViewModel(p.input, p.params, ctx, DEFAULT_SHARE_OPTIONS);
    expect(share.providers?.map((x) => [x.provider, x.sharePermille])).toEqual([
      [PROV_ALPHA, Math.round((35 / 60) * 1000)],
      [PROV_BETA, Math.round((25 / 60) * 1000)],
    ]);
    expect(share.providers?.reduce((a, x) => a + x.sharePermille, 0)).toBe(1000);
    const vm = buildWrapped(p.input, p.params, ctx);
    const slot = vm.screens.find((x) => x.id === 'providers');
    if (slot?.state !== 'shown' || slot.screen.id !== 'providers') throw new Error('providers not shown');
    // The insight counts each commit once (35 of 55 = 64%); the card's leading band is 35 of 60 = 58%.
    expect(slot.screen.insight?.text).toBe('Most of your commits (64%) were on {provider}.');
    expect(sharePercentText(share.providers?.[0]?.sharePermille ?? 0)).toBe('58%');
  });

  it('providers: with no overlap the insight rounds exactly as the card band does', () => {
    // 0.6845 sits on a rounding boundary: Math.round(68.45) is 68, the card's permille route gives 685 → 69%.
    for (const [part, total] of [[6845, 10000], [2, 3], [1, 8], [35, 55]] as const) {
      expect(`${percentViaPermille(part / total)}%`).toBe(sharePercentText(Math.round((part / total) * 1000)));
    }
    expect(percentViaPermille(0.6845)).toBe(69);
  });

  it('providers: two active providers with commits on only one host read "commits on one host"', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).connection('c2', PROV_BETA);
    b.repo('a1', 'c1').cells('a1', monthRange('2024-12', '2025-12')).repo('b1', 'c2').cells('b1', monthRange('2024-12', '2025-12'));
    for (let i = 1; i <= 20; i++) b.commit('a1', `2025-03-${String(i).padStart(2, '0')}T14:00:00Z`);
    for (let i = 1; i <= 3; i++) b.pr('b1', { number: i, createdAt: `2025-04-0${i}T10:00:00Z` });
    const ctx = { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' as const };
    const { share } = buildShareViewModel(b.build(), yearParams(2025, DEFAULT_NOW), ctx, DEFAULT_SHARE_OPTIONS);
    expect(share.providers).toBeNull();
    expect(share.redaction.providersNotShown).toBe('commits_on_one_host');
    expect(shareChecklist(share)).toContain('Provider split: not shown (commits on one host)');
    // A shown split, or a hidden one, carries no not-shown reason.
    expect(build().share.redaction.providersNotShown).toBeUndefined();
    expect(build({ hideProviders: true }).share.redaction.providersNotShown).toBeUndefined();
  });

  it('languages: top three named languages, then Unknown language, the Wrapped percents adding up to 100', () => {
    const persona = markerPersona();
    const { share } = build();
    expect(share.languages.map((l) => [l.name, l.kind])).toEqual([
      ['TypeScript', 'language'],
      ['Rust', 'language'],
      ['Go', 'language'],
      ['Unknown language', 'unknown'],
    ]);
    expect(share.languages[0]?.sharePermille).toBeGreaterThan(share.languages[1]?.sharePermille ?? 0);
    expect(share.languages.reduce((a, l) => a + l.sharePermille, 0)).toBe(1000);
    // Every row reads the Wrapped languages screen's own whole percent.
    const vm = buildWrapped(persona.input, persona.params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
    const slot = vm.screens.find((x) => x.id === 'languages');
    const screen = slot?.state === 'shown' ? (slot.screen as { languages: { name: string; percent: number }[] }) : null;
    expect(share.languages.map((l) => [l.name, l.sharePermille / 10])).toEqual(screen?.languages.map((l) => [l.name, l.percent]));
  });

  it('languages: the aggregate labels are the Wrapped labels', () => {
    expect(SHARE_LANGUAGE_GROUP_LABELS).toEqual({ other: OTHER_LANGUAGES_LABEL, unknown: UNKNOWN_LANGUAGE_LABEL });
  });

  it('languages: the named languages past the top three (and names that fail the pattern) fold into Other languages', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA);
    const langs: [string, number][] = [['TypeScript', 40], ['C#', 14], ['MDX', 9], ['Weird<Lang>', 8], ['Shell', 6], ['Go', 5], ['Rust', 4], ['Lua', 3]];
    langs.forEach(([language, n], i) => {
      const id = `r${i}`;
      b.repo(id, 'c1', { fullName: `example-org/r${i}` });
      for (let d = 1; d <= n; d++) b.commit(id, `2025-0${(d % 9) + 1}-${String((d % 27) + 1).padStart(2, '0')}T1${i % 10}:00:00Z`);
      b.language(id, language, 'bytes', 1000);
    });
    b.repo('nolang', 'c1', { fullName: 'example-org/nolang' });
    for (let d = 1; d <= 11; d++) b.commit('nolang', `2025-10-${String(d).padStart(2, '0')}T12:00:00Z`);
    for (const repo of b.repositories) b.cells(repo.id, monthRange('2024-12', '2025-12'));
    const input = b.build();
    const params = yearParams(2025, DEFAULT_NOW);
    const ctx = { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' as const };
    const { share } = buildShareViewModel(input, params, ctx, DEFAULT_SHARE_OPTIONS);
    expect(share.languages.map((l) => [l.name, l.kind])).toEqual([
      ['TypeScript', 'language'],
      ['C#', 'language'],
      ['MDX', 'language'],
      ['Other languages', 'other'],
      ['Unknown language', 'unknown'],
    ]);
    expect(share.languages.every((l) => l.sharePermille % 10 === 0)).toBe(true);
    expect(share.languages.reduce((a, l) => a + l.sharePermille, 0)).toBe(1000);
    expect(JSON.stringify(share)).not.toContain('Weird');
    // The named rows read the Wrapped percents; Other languages is every other Wrapped row but Unknown language.
    const vm = buildWrapped(input, params, ctx);
    const slot = vm.screens.find((x) => x.id === 'languages');
    const rows = slot?.state === 'shown' ? (slot.screen as { languages: { name: string; percent: number; kind: string }[] }).languages : [];
    const pct = (n: string) => rows.find((r) => r.name === n)?.percent;
    for (const n of ['TypeScript', 'C#', 'MDX']) expect(share.languages.find((l) => l.name === n)?.sharePermille).toBe((pct(n) ?? -1) * 10);
    expect(share.languages[4]?.sharePermille).toBe((pct('Unknown language') ?? -1) * 10);
    const folded = rows.filter((r) => r.kind !== 'unknown' && !['TypeScript', 'C#', 'MDX'].includes(r.name)).reduce((a, r) => a + r.percent, 0);
    expect(share.languages[3]?.sharePermille).toBe(folded * 10);
  });

  it('an in-progress period ends at the creation day, never at a future period end (AT-3)', () => {
    const persona = markerPersona();
    const params = { ...persona.params, period: { kind: 'custom' as const, start: '2026-01-01' as CivilDate, endExclusive: '2027-01-01' as CivilDate }, now: '2026-06-10T12:00:00.000Z' as InstantUtc };
    const { share } = buildShareViewModel(persona.input, params, persona.ctx, DEFAULT_SHARE_OPTIONS);
    expect(share.period).toEqual({ kind: 'custom', start: { year: 2026, month: 1, day: 1 }, end: { year: 2026, month: 6, day: 10 } });
    expect(sharePeriodText(share.period)).toBe('1 Jan 2026 – 10 Jun 2026');
    // A period entirely in the future still names its own first day, never a day before it.
    const future = { ...params, period: { kind: 'custom' as const, start: '2026-08-01' as CivilDate, endExclusive: '2026-09-01' as CivilDate } };
    expect(buildShareViewModel(persona.input, future, persona.ctx, DEFAULT_SHARE_OPTIONS).share.period.end).toEqual({ year: 2026, month: 8, day: 1 });
  });

  it('period, archetype and quiet come from the story', () => {
    const { share } = build();
    expect(share.period).toEqual({ kind: 'year', start: { year: 2025, month: 1, day: 1 }, end: { year: 2025, month: 12, day: 31 } });
    expect(share.archetype).not.toBeNull();
    expect(share.quiet).toBe(false);
    expect(share.schemaVersion).toBe(1);
    expect(share.reportKind).toBe('wrapped');
  });
});

describe('figures match the Wrapped', () => {
  function wrappedFigure(f: WrappedFigure): ShareFigure | null {
    if (f.kind === 'value') return { kind: 'exact', value: f.value, lowerBound: false };
    if (f.kind === 'lower_bound') return { kind: 'exact', value: f.value, lowerBound: true };
    return null;
  }

  function totals(persona: ReturnType<typeof markerPersona>) {
    const vm = buildWrapped(persona.input, persona.params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
    const slot = vm.screens.find((s) => s.id === 'total_activity');
    if (slot?.state !== 'shown' || slot.screen.id !== 'total_activity') throw new Error('total_activity not shown');
    return slot.screen;
  }

  it('commits, active days, pull requests opened and reviews equal the total_activity figures', () => {
    for (const persona of [markerPersona(), markerPersona({ publicOnly: true })]) {
      const t = totals(persona);
      const kpis = new Map(build({}, persona).share.kpis.map((k) => [k.id, k.figure]));
      const pairs: [ShareKpiId, WrappedFigure][] = [
        ['commits', t.commits],
        ['active_days', t.activeDays],
        ['prs_opened', t.prsOpened],
        ['reviews_given', t.reviews],
      ];
      for (const [id, f] of pairs) expect(kpis.get(id) ?? null).toEqual(wrappedFigure(f));
    }
  });

  it('a gap makes partial counts lower bounds, as in the Wrapped', () => {
    const persona = markerPersona({ publicOnly: true });
    const repo = persona.input.repositories[0]!;
    persona.input = { ...persona.input, coverage: persona.input.coverage.map((c) => (c.repositoryId === repo.id && c.month === '2025-06' ? { ...c, status: 'failed' as const } : c)) };
    const t = totals(persona);
    expect(t.commits.kind).toBe('lower_bound');
    const kpis = new Map(build({}, persona).share.kpis.map((k) => [k.id, k.figure]));
    expect(kpis.get('commits')).toEqual(wrappedFigure(t.commits));
    expect(kpis.get('active_days')).toEqual(wrappedFigure(t.activeDays));
    expect(kpis.get('prs_opened')).toEqual(wrappedFigure(t.prsOpened));
  });
});

describe('unavailable figures', () => {
  it('a KPI the accounts do not provide is left out, never shown as 0', () => {
    const b = new FixtureBuilder()
      .connection('c1', PROV_ALPHA, { capabilities: { states: { reviews: { support: 'unavailable', display: { label: 'reviews', caveat: 'No reviews.' } }, pullRequests: { support: 'unavailable', display: { label: 'pull requests', caveat: 'No pull requests.' } } } } })
      .account(PROV_ALPHA)
      .repo('r1', 'c1')
      .cells('r1', monthRange('2024-12', '2025-12'));
    for (let i = 0; i < 30; i++) b.commit('r1', `2025-04-${String(1 + (i % 27)).padStart(2, '0')}T10:00:00Z`);
    const { share } = buildShareViewModel(b.build(), yearParams(2025, '2026-12-05T12:00:00Z'), { displayName: 'Octo Cat', kind: 'wrapped' }, DEFAULT_SHARE_OPTIONS);
    const ids = share.kpis.map((k) => k.id);
    expect(ids).toContain('commits');
    expect(ids).not.toContain('reviews_given');
    expect(ids).not.toContain('prs_opened');
    expect(ids).not.toContain('prs_merged');
  });
});

describe('longest streak lower bound', () => {
  /** `far`: May is collected, but October is not, so coverage has a gap that does not touch the April streak. */
  function streakPersona(mayMonth: 'synced' | 'failed' | 'far') {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1');
    const lost = { reason: 'access_lost' as const, pushedInMonth: true };
    b.cells('r1', monthRange('2024-12', '2025-12').filter((m) => m !== '2025-05' && m !== '2025-10'));
    b.cells('r1', ['2025-05'], mayMonth === 'failed' ? 'failed' : 'synced', mayMonth === 'failed' ? lost : {});
    b.cells('r1', ['2025-10'], mayMonth === 'far' ? 'failed' : 'synced', mayMonth === 'far' ? lost : {});
    // A 10-day run ending on the last day of April: the uncollected May touches it, so it may be longer.
    for (let d = 21; d <= 30; d++) for (const h of [10, 15]) b.commit('r1', `2025-04-${d}T${h}:00:00Z`);
    return b.build();
  }
  const params = yearParams(2025, '2026-12-05T12:00:00Z');
  const ctx = { displayName: 'Octo Cat', kind: 'wrapped' as const };

  function streakScreen(input: ReturnType<typeof streakPersona>) {
    const vm = buildWrapped(input, params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
    const slot = vm.screens.find((x) => x.id === 'longest_streak');
    if (slot?.state !== 'shown' || slot.screen.id !== 'longest_streak') throw new Error('longest_streak not shown');
    return slot.screen;
  }

  it('the card marks the streak as a lower bound when the Wrapped says it may be longer', () => {
    const input = streakPersona('failed');
    expect(streakScreen(input).mayBeLonger).toBe(true);
    const kpi = buildShareViewModel(input, params, ctx, DEFAULT_SHARE_OPTIONS).share.kpis.find((k) => k.id === 'longest_streak');
    expect(kpi?.figure).toEqual({ kind: 'exact', value: 10, lowerBound: true });
    const rounded = buildShareViewModel(input, params, ctx, { ...DEFAULT_SHARE_OPTIONS, roundCounts: true }).share.kpis.find((k) => k.id === 'longest_streak');
    expect(rounded?.figure).toMatchObject({ kind: 'bucket', lowerBound: true });
  });

  function wrappedFor(input: ReturnType<typeof streakPersona>) {
    return buildWrapped(input, params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
  }
  function glanceTile(input: ReturnType<typeof streakPersona>, id: string): WrappedFigure | undefined {
    const slot = wrappedFor(input).screens.find((x) => x.id === 'summary');
    if (slot?.state !== 'shown' || slot.screen.id !== 'summary') throw new Error('summary not shown');
    return slot.screen.tiles.find((t) => t.id === id)?.figure;
  }

  it.each(['failed', 'synced', 'far'] as const)('the glance tile, the streak screen and the share card agree on the streak qualifier (%s)', (mode) => {
    const input = streakPersona(mode);
    const mayBeLonger = streakScreen(input).mayBeLonger;
    expect(mayBeLonger).toBe(mode === 'failed');
    expect(glanceTile(input, 'longest_streak')?.kind).toBe(mayBeLonger ? 'lower_bound' : 'value');
    const kpi = buildShareViewModel(input, params, ctx, DEFAULT_SHARE_OPTIONS).share.kpis.find((k) => k.id === 'longest_streak');
    expect(kpi?.figure).toEqual({ kind: 'exact', value: 10, lowerBound: mayBeLonger });
    // The current streak has no lower-bound signal: plain on every surface.
    const current = glanceTile(input, 'current_streak');
    if (current !== undefined) expect(current.kind).not.toBe('lower_bound');
  });

  it('a streak that may be longer reads "≥ N" on the glance tile and "at least N days" in its summary', () => {
    const vm = wrappedFor(streakPersona('failed'));
    const slot = vm.screens.find((x) => x.id === 'summary');
    if (slot?.state !== 'shown' || slot.screen.id !== 'summary') throw new Error('summary not shown');
    expect(slot.screen.tiles.find((t) => t.id === 'longest_streak')?.figure).toEqual({
      kind: 'lower_bound',
      value: 10,
      display: '≥ 10',
      note: 'This streak may be longer: some days around it could not be collected.',
    });
    expect(slot.screen.ariaSummary).toContain('a streak of at least 10 days');
  });

  it('a gap far from the streak keeps the streak plain while partial counts are lower bounds', () => {
    const input = streakPersona('far');
    expect(wrappedFor(input).coverage.note).not.toBeNull();
    expect(glanceTile(input, 'longest_streak')?.kind).toBe('value');
    expect(glanceTile(input, 'commits')?.kind).toBe('lower_bound');
    const { share } = buildShareViewModel(input, params, ctx, DEFAULT_SHARE_OPTIONS);
    expect(share.kpis.find((k) => k.id === 'commits')?.figure).toMatchObject({ lowerBound: true });
  });

  it('a streak from the period start with the earlier days unknown is a lower bound without any coverage gap', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2025-01', '2025-12'));
    for (let d = 1; d <= 10; d++) for (const h of [10, 15]) b.commit('r1', `2025-01-${String(d).padStart(2, '0')}T${h}:00:00Z`);
    const input = b.build();
    const vm = wrappedFor(input);
    const mayBeLonger = streakScreen(input).mayBeLonger;
    expect(vm.coverage.note === null && mayBeLonger).toBe(true);
    expect(glanceTile(input, 'longest_streak')?.kind).toBe('lower_bound');
    expect(buildShareViewModel(input, params, ctx, DEFAULT_SHARE_OPTIONS).share.kpis.find((k) => k.id === 'longest_streak')?.figure).toMatchObject({ lowerBound: true });
  });

  it('a fully collected streak stays exact', () => {
    const input = streakPersona('synced');
    expect(streakScreen(input).mayBeLonger).toBe(false);
    const kpi = buildShareViewModel(input, params, ctx, DEFAULT_SHARE_OPTIONS).share.kpis.find((k) => k.id === 'longest_streak');
    expect(kpi?.figure).toEqual({ kind: 'exact', value: 10, lowerBound: false });
  });
});
