// Pure helpers of the public page read model: the strict stored-options parser, URL formats (pinned by the same
// literals as apps/web/src/api-client/public.test.ts), ETags and link-preview text. Synthetic data only.
import { DEFAULT_SHARE_OPTIONS, type ShareViewModel } from '@odw/reports';
import { describe, expect, it } from 'vitest';
import { asciiPeriod, embedEtag, parseShareOptionsJson, publicPageMeta, publicUrls, serializeShareOptions, storedOptions } from './public.js';

const SLUG = 'AbCdEfGhIjKlMnOpQrSt_-';

function vm(over: Partial<ShareViewModel> = {}): ShareViewModel {
  return {
    schemaVersion: 1,
    reportKind: 'wrapped',
    period: { kind: 'year', start: { year: 2026, month: 1, day: 1 }, end: { year: 2026, month: 12, day: 31 } },
    identity: { kind: 'name', text: 'Test Developer' },
    quiet: false,
    kpis: [{ id: 'commits', figure: { kind: 'exact', value: 1234, lowerBound: false } }],
    topRepos: [],
    languages: [],
    archetype: null,
    providers: null,
    activity: null,
    redaction: {
      privateRepoCount: 0,
      privateNamesRevealed: 0,
      privateOwnersInNames: 0,
      privateOwnerLabels: 0,
      publicNamesHidden: false,
      countsRounded: false,
      activityHidden: false,
      activityHiddenReason: null,
      providersHidden: false,
      initials: false,
    },
    ...over,
  } as ShareViewModel;
}

describe('stored options', () => {
  it('round-trips the defaults through the canonical JSON', () => {
    const json = serializeShareOptions(DEFAULT_SHARE_OPTIONS);
    expect(parseShareOptionsJson(JSON.parse(json))).toEqual(DEFAULT_SHARE_OPTIONS);
    expect(storedOptions({ optionsJson: json })).toEqual(DEFAULT_SHARE_OPTIONS);
  });

  it('sorts ordinals; rejects unknown keys, missing keys, duplicate or out-of-range ordinals and bad JSON', () => {
    expect(parseShareOptionsJson({ ...DEFAULT_SHARE_OPTIONS, revealPrivateOrdinals: [3, 1] })?.revealPrivateOrdinals).toEqual([1, 3]);
    expect(parseShareOptionsJson({ ...DEFAULT_SHARE_OPTIONS, extra: true })).toBeUndefined();
    const { initials: _drop, ...missing } = DEFAULT_SHARE_OPTIONS;
    expect(parseShareOptionsJson(missing)).toBeUndefined();
    expect(parseShareOptionsJson({ ...DEFAULT_SHARE_OPTIONS, revealPrivateOrdinals: [1, 1] })).toBeUndefined();
    expect(parseShareOptionsJson({ ...DEFAULT_SHARE_OPTIONS, revealPrivateOrdinals: [51] })).toBeUndefined();
    expect(storedOptions({ optionsJson: '{' })).toBeUndefined();
  });
});

describe('publicUrls', () => {
  it('uses the web literals: size always, theme only when not paper, no trailing slash doubling', () => {
    const u = publicUrls('https://wrapped.example.invalid/', SLUG);
    expect(u.page).toBe(`https://wrapped.example.invalid/p/${SLUG}`);
    expect(u.png()).toBe(`https://wrapped.example.invalid/embed/${SLUG}/card.png?size=landscape`);
    expect(u.png('landscape', 'paper')).toBe(`https://wrapped.example.invalid/embed/${SLUG}/card.png?size=landscape`);
    expect(u.svg('story', 'night')).toBe(`https://wrapped.example.invalid/embed/${SLUG}/card.svg?size=story&theme=night`);
    expect(u.svg('square', 'survey')).toBe(`https://wrapped.example.invalid/embed/${SLUG}/card.svg?size=square&theme=survey`);
  });
});

describe('asciiPeriod', () => {
  it('formats year, month and custom periods', () => {
    expect(asciiPeriod(vm().period)).toBe('2026');
    expect(asciiPeriod({ kind: 'month', start: { year: 2026, month: 3, day: 1 }, end: { year: 2026, month: 3, day: 31 } })).toBe('2026-03');
    expect(asciiPeriod({ kind: 'custom', start: { year: 2026, month: 1, day: 5 }, end: { year: 2026, month: 6, day: 30 } })).toBe('2026-01-05..2026-06-30');
  });
});

describe('embedEtag', () => {
  const base = { share: vm(), digest: 'd1', options: DEFAULT_SHARE_OPTIONS };
  it('is a quoted, stable 32-character tag', () => {
    const e = embedEtag(base, 'landscape', 'paper', 'png');
    expect(e).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
    expect(embedEtag(base, 'landscape', 'paper', 'png')).toBe(e);
  });
  it('changes with every input', () => {
    const e = embedEtag(base, 'landscape', 'paper', 'png');
    expect(embedEtag(base, 'landscape', 'paper', 'svg')).not.toBe(e);
    expect(embedEtag(base, 'square', 'paper', 'png')).not.toBe(e);
    expect(embedEtag(base, 'landscape', 'night', 'png')).not.toBe(e);
    expect(embedEtag({ ...base, digest: 'd2' }, 'landscape', 'paper', 'png')).not.toBe(e);
    expect(embedEtag({ ...base, options: { ...DEFAULT_SHARE_OPTIONS, roundCounts: true } }, 'landscape', 'paper', 'png')).not.toBe(e);
    expect(embedEtag({ ...base, share: vm({ quiet: true }) }, 'landscape', 'paper', 'png')).not.toBe(e);
  });
});

describe('publicPageMeta', () => {
  it('uses fixed templates over allow-listed fields', () => {
    expect(publicPageMeta(vm())).toEqual({
      title: 'Test Developer · 2026 · Developer Wrapped',
      description: '1,234 commits in 2026. Published from Open Developer Wrapped.',
      imageAlt: 'Developer Wrapped card for Test Developer, 2026',
    });
  });
  it('falls back to a period-only description without a commits figure', () => {
    expect(publicPageMeta(vm({ kpis: [] })).description).toBe('A Developer Wrapped for 2026, published from Open Developer Wrapped.');
  });
});
