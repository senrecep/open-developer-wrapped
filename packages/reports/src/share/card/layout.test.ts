import { describe, expect, it } from 'vitest';
import { SHARE_SIZES, shareTextInventory, type ShareProviderKey, type ShareSize, type ShareViewModel } from '../index.js';
import { SHARE_VMS } from './fixtures/share-view-models.js';
import { clipText, ELLIPSIS, fitSize, layoutShareCard, MIN_FONT, textWidth, weekdayOf, type CardNode, type CardRenderOptions } from './layout.js';
import { cardChromeTexts, cardFooterText, cardRecordText } from './texts.js';
import { CARD_THEMES, cardPalette, DEFAULT_CARD_THEME, type CardTheme } from './themes.js';

const SIZES = Object.keys(SHARE_SIZES) as ShareSize[];
const GENERATED_AT = '2026-01-01T00:00:00.000Z';
/** Synthetic provider labels: the card prints whatever the caller's presentation table returns. */
const label = (k: ShareProviderKey): string => `Provider ${String(k).toUpperCase()}`;
const opts = (size: ShareSize, theme: CardTheme = DEFAULT_CARD_THEME): CardRenderOptions => ({ size, theme, providerLabel: label, generatedAt: GENERATED_AT });

type TextNode = Extract<CardNode, { type: 'text' }>;
const textNodes = (nodes: CardNode[]): TextNode[] => nodes.filter((n): n is TextNode => n.type === 'text');
const texts = (nodes: CardNode[]): string[] => textNodes(nodes).map((n) => n.text);

const act = SHARE_VMS['activityShown']!;
/** Personas of the fitting tests: every fixture plus combinations the fixtures do not cover. */
const PERSONAS: Record<string, ShareViewModel> = {
  ...SHARE_VMS,
  hiddenEverything: {
    ...act,
    identity: { kind: 'initials', text: 'OC' as never },
    topRepos: act.topRepos.map((r, i) => (r.name.kind === 'public' ? { ...r, name: { kind: 'public_hidden' as const, ordinal: i + 1 } } : r)),
    providers: null,
    redaction: { ...act.redaction, publicNamesHidden: true, providersHidden: true, initials: true },
  },
  quietActivity: { ...SHARE_VMS['quiet']!, activity: act.activity, redaction: { ...SHARE_VMS['quiet']!.redaction, activityHidden: false, activityHiddenReason: null } },
  wideFigures: {
    ...act,
    kpis: act.kpis.map((k) => ({ ...k, figure: { kind: 'exact' as const, value: 9_876_543, lowerBound: true } })),
    topRepos: act.topRepos.slice(0, 3).map((r) => ({ ...r, commits: { kind: 'exact' as const, value: 1_234_567, lowerBound: true } })),
  },
};

function allowed(vm: ShareViewModel): Set<string> {
  const set = new Set<string>([...shareTextInventory(vm), ...cardChromeTexts(vm, GENERATED_AT)]);
  for (const p of vm.providers ?? []) set.add(label(p.provider));
  return set;
}

/** Bounding box of a node; text uses the layout's own width estimate for its face. */
function box(n: CardNode): { x0: number; y0: number; x1: number; y1: number } {
  switch (n.type) {
    case 'rect':
      return { x0: n.x, y0: n.y, x1: n.x + n.w, y1: n.y + n.h };
    case 'circle':
      return { x0: n.cx - n.r, y0: n.cy - n.r, x1: n.cx + n.r, y1: n.cy + n.r };
    case 'line':
      return { x0: Math.min(n.x1, n.x2), y0: Math.min(n.y1, n.y2), x1: Math.max(n.x1, n.x2), y1: Math.max(n.y1, n.y2) };
    case 'path': {
      const xs: number[] = [];
      const ys: number[] = [];
      let x = 0;
      let y = 0;
      for (const m of n.d.matchAll(/([MLHVZ])([^MLHVZ]*)/g)) {
        const v = (m[2] ?? '').trim().split(/\s+/).filter(Boolean).map(Number);
        if (m[1] === 'M' || m[1] === 'L') [x, y] = [v[0] ?? x, v[1] ?? y];
        else if (m[1] === 'H') x = v[0] ?? x;
        else if (m[1] === 'V') y = v[0] ?? y;
        xs.push(x);
        ys.push(y);
      }
      return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    }
    case 'text': {
      const w = textWidth(n.text, n.size, n.weight, n.font);
      const left = n.anchor === 'start' ? n.x : n.anchor === 'end' ? n.x - w : n.x - w / 2;
      return { x0: left, y0: n.y - n.size * 0.8, x1: left + w, y1: n.y + n.size * 0.2 };
    }
  }
}

const overlaps = (a: ReturnType<typeof box>, b: ReturnType<typeof box>): boolean => a.x0 < b.x1 - 0.5 && b.x0 < a.x1 - 0.5 && a.y0 < b.y1 - 0.5 && b.y0 < a.y1 - 0.5;

describe('layoutShareCard: fitting (every size × theme × persona)', () => {
  for (const [variant, vm] of Object.entries(PERSONAS)) {
    for (const theme of CARD_THEMES) {
      for (const size of SIZES) {
        it(`${variant} / ${theme} / ${size}`, () => {
          const nodes = layoutShareCard(vm, opts(size, theme));
          const { width, height } = SHARE_SIZES[size];
          const inventory = allowed(vm);

          // Allow-list: each text (or the whole string of a cut text) is an inventory, chrome or provider string.
          expect(textNodes(nodes).map((n) => n.label ?? n.text).filter((t) => !inventory.has(t))).toEqual([]);

          // Only user strings are cut, with an ellipsis, and never a fixed string of the text table.
          const fixed = new Set([...shareTextInventory({ ...vm, identity: { kind: 'initials', text: '' as never }, topRepos: [], languages: [] }), ...cardChromeTexts(vm, GENERATED_AT)]);
          for (const n of textNodes(nodes)) {
            expect(n.size, n.text).toBeGreaterThanOrEqual(MIN_FONT);
            if (n.label === undefined) continue;
            expect(n.text.endsWith(ELLIPSIS)).toBe(true);
            expect(n.label.startsWith(n.text.slice(0, -1))).toBe(true);
            expect(fixed.has(n.label), n.label).toBe(false);
          }

          // Nothing leaves the card.
          for (const n of nodes) {
            const b = box(n);
            expect(b.x0, JSON.stringify(n)).toBeGreaterThanOrEqual(-0.5);
            expect(b.y0, JSON.stringify(n)).toBeGreaterThanOrEqual(-0.5);
            expect(b.x1, JSON.stringify(n)).toBeLessThanOrEqual(width + 0.5);
            expect(b.y1, JSON.stringify(n)).toBeLessThanOrEqual(height + 0.5);
          }

          // No two texts overlap.
          const tn = textNodes(nodes);
          for (let i = 0; i < tn.length; i++) for (let j = i + 1; j < tn.length; j++) expect(overlaps(box(tn[i]!), box(tn[j]!)), `${tn[i]!.text} / ${tn[j]!.text}`).toBe(false);

          // The flowing content stays above the footer rule.
          const footer = tn.at(-1)!;
          expect(footer.text).toBe(cardFooterText(vm, GENERATED_AT));
          const p = cardPalette(theme);
          const rules = nodes.filter((n): n is Extract<CardNode, { type: 'line' }> => n.type === 'line' && n.stroke === p.rule && n.y1 === n.y2);
          const footRule = rules.at(-1)!;
          const quiet = vm.quiet ? tn.at(-2) : undefined;
          for (const n of nodes.slice(1)) {
            if (n === footer || n === footRule || n === quiet || (n.type === 'line' && n.stroke === p.grid)) continue;
            expect(box(n).y1, JSON.stringify(n)).toBeLessThanOrEqual(footRule.y1 - (quiet === undefined ? 0 : 40) + 0.5);
          }

          // Fixed hex colours only, the ground first.
          for (const n of nodes) {
            if ('fill' in n) expect(n.fill === 'none' || /^#[0-9a-f]{6}$/.test(n.fill), n.fill).toBe(true);
            if ('stroke' in n && n.stroke !== undefined) expect(n.stroke).toMatch(/^#[0-9a-f]{6}$/);
          }
          expect(nodes[0]).toEqual({ type: 'rect', x: 0, y: 0, w: width, h: height, fill: p.bg });
        });
      }
    }
  }
});

describe('layoutShareCard: content', () => {
  it('opens with the wordmark, product name and period title, in their faces', () => {
    const nodes = textNodes(layoutShareCard(SHARE_VMS['default']!, opts('story')));
    expect(nodes.slice(0, 3).map((n) => [n.text, n.font ?? 'sans'])).toEqual([
      ['ODW', 'display'],
      ['Open Developer Wrapped', 'sans'],
      ['2025', 'display'],
    ]);
    expect(nodes.map((n) => n.text)).toEqual(expect.arrayContaining(['Octo Cat', 'Steady Builder', 'Commits', '1,234', '≥ 64']));
  });

  it('sets every figure in the mono face and every label in the sans face', () => {
    const vm = SHARE_VMS['default']!;
    for (const size of SIZES) {
      const nodes = textNodes(layoutShareCard(vm, opts(size)));
      for (const k of ['1,234', '187', '21', '≥ 64', '58', '140', '512', '52%']) for (const n of nodes.filter((x) => x.text === k)) expect(n.font, `${size} ${k}`).toBe('mono');
      for (const l of ['Commits', 'Active days', 'Reviews given']) for (const n of nodes.filter((x) => x.text === l)) expect(n.font, `${size} ${l}`).toBeUndefined();
    }
  });

  it('draws the commits hero once and the other five readings in order', () => {
    for (const size of SIZES) {
      const t = texts(layoutShareCard(SHARE_VMS['default']!, opts(size)));
      const order = ['Commits', 'Active days', 'Longest streak (days)', 'Pull requests opened', 'Pull requests merged', 'Reviews given'];
      const at = order.map((l) => t.indexOf(l));
      expect(at.every((i) => i >= 0), size).toBe(true);
      expect([...at].sort((a, b) => a - b), size).toEqual(at);
      expect(t.filter((x) => x === 'Commits'), size).toHaveLength(1);
      expect(t.filter((x) => x === '1,234'), size).toHaveLength(1);
    }
  });

  it('marks a lower-bound reading with the ochre partial square, and nothing else in ochre', () => {
    for (const theme of CARD_THEMES) {
      const p = cardPalette(theme);
      for (const size of SIZES) {
        const nodes = layoutShareCard(SHARE_VMS['default']!, opts(size, theme));
        const value = textNodes(nodes).find((n) => n.text === '≥ 64');
        expect(value, `${theme} ${size}`).toBeDefined();
        const marks = nodes.filter((n): n is Extract<CardNode, { type: 'rect' }> => n.type === 'rect' && n.fill === p.partial);
        expect(marks, `${theme} ${size}`).toHaveLength(1);
        const [mark] = marks;
        expect(mark!.x + mark!.w).toBeLessThan(value!.x);
        expect(Math.abs(mark!.y + mark!.h / 2 - (value!.y - value!.size * 0.36))).toBeLessThan(1);
        expect(nodes.filter((n) => ('fill' in n && n.fill === p.partial) || ('stroke' in n && n.stroke === p.partial))).toHaveLength(1);
      }
    }
  });

  it('keeps the product name clear of a wordmark drawn up to 40% wider than estimated', () => {
    for (const size of SIZES) {
      const nodes = textNodes(layoutShareCard(SHARE_VMS['default']!, opts(size)));
      const mark = nodes.find((n) => n.text === 'ODW')!;
      const name = nodes.find((n) => n.text === 'Open Developer Wrapped')!;
      expect(name.anchor, size).toBe('end');
      const nameLeft = name.x - textWidth(name.text, name.size, name.weight, 'sans');
      expect(nameLeft - (mark.x + textWidth('ODW', mark.size, 600, 'display') * 1.4), size).toBeGreaterThanOrEqual(12);
    }
  });

  it('stamps the record from the projected longest streak, in record red only', () => {
    for (const theme of CARD_THEMES) {
      const p = cardPalette(theme);
      const nodes = layoutShareCard(SHARE_VMS['default']!, opts('story', theme));
      const stamp = textNodes(nodes).find((n) => n.text === 'RECORD · 21-day streak');
      expect(stamp?.fill).toBe(p.recordInk);
      expect(stamp?.font).toBe('mono');
      expect(nodes.filter((n) => n.type === 'path' && n.stroke === p.record)).toHaveLength(2);
      const red = nodes.filter((n) => ('fill' in n && (n.fill === p.record || n.fill === p.recordInk)) || ('stroke' in n && n.stroke === p.record));
      expect(red.every((n) => n === stamp || (n.type === 'path' && n.fill === 'none'))).toBe(true);
    }
    const rounded = texts(layoutShareCard(SHARE_VMS['rounded']!, opts('story')));
    expect(rounded.some((t) => t.startsWith('RECORD'))).toBe(false);
    expect(texts(layoutShareCard(SHARE_VMS['quiet']!, opts('story'))).some((t) => t.startsWith('RECORD'))).toBe(false);
  });

  it('draws the 365-day strip only when activity is present', () => {
    const hidden = layoutShareCard(SHARE_VMS['default']!, opts('story'));
    expect(texts(hidden)).not.toContain('Activity');
    for (const size of SIZES) {
      const shown = layoutShareCard(act, opts(size));
      expect(texts(shown)).toContain('Activity');
      const without = layoutShareCard(SHARE_VMS['default']!, opts(size));
      const rects = (nodes: CardNode[]) => nodes.filter((n) => n.type === 'rect').length;
      // activityShown is the default persona plus activity; the wide card swaps the languages band for the strip.
      if (size !== 'landscape') expect(rects(shown) - rects(without), size).toBe(365);
      else expect(shown.filter((n) => n.type === 'rect' && cardPalette(DEFAULT_CARD_THEME).heat.includes(n.fill as never)).length).toBeGreaterThanOrEqual(365);
    }
  });

  it('shows at most three top repositories with their positions', () => {
    const t = texts(layoutShareCard(SHARE_VMS['default']!, opts('story')));
    expect(t).toEqual(expect.arrayContaining(['Top repositories', 'octo-org/hello-world', 'Private repo #1', 'octo-org/spoon-knife']));
    expect(t).not.toContain('octo-org/linguist-samples');
  });

  it('never prints a private repository name that was not revealed', () => {
    for (const size of SIZES) {
      const t = texts(layoutShareCard(SHARE_VMS['default']!, opts(size)));
      expect(t.some((x) => x.includes('secret'))).toBe(false);
      expect(texts(layoutShareCard(SHARE_VMS['allRevealed']!, opts('story')))).toContain('secret-1');
    }
  });

  it('prints initials instead of the name when asked', () => {
    const t = texts(layoutShareCard(SHARE_VMS['initials']!, opts('square')));
    expect(t).toContain('OC');
    expect(t).not.toContain('Octo Cat');
  });

  it('leaves out the provider split when providers are hidden', () => {
    const shown = texts(layoutShareCard(SHARE_VMS['default']!, opts('story')));
    expect(shown).toEqual(expect.arrayContaining(['Commits by host', label(SHARE_VMS['default']!.providers![0]!.provider)]));
    const hidden = texts(layoutShareCard(SHARE_VMS['providersHidden']!, opts('story')));
    expect(hidden).not.toContain('Commits by host');
    for (const p of SHARE_VMS['default']!.providers ?? []) expect(hidden).not.toContain(label(p.provider));
  });

  it('marks a provider split built from partial commit counts with the ochre square before its heading, never a "≥"', () => {
    for (const theme of CARD_THEMES) {
      const p = cardPalette(theme);
      const nodes = layoutShareCard(SHARE_VMS['providersPartial']!, opts('story', theme));
      const heading = textNodes(nodes).find((n) => n.text === 'Commits by host');
      expect(heading, theme).toBeDefined();
      const marks = nodes.filter((n): n is Extract<CardNode, { type: 'rect' }> => n.type === 'rect' && n.fill === p.partial);
      // The lower-bound reading of the fixture plus the provider heading.
      expect(marks, theme).toHaveLength(2);
      const mark = marks.find((m) => Math.abs(m.y + m.h / 2 - (heading!.y - heading!.size * 0.36)) < 1);
      expect(mark, theme).toBeDefined();
      expect(mark!.x + mark!.w).toBeLessThan(heading!.x);
      for (const pr of SHARE_VMS['providersPartial']!.providers ?? []) expect(texts(nodes)).not.toContain(`≥ ${pr.sharePermille / 10}%`);
      const plain = layoutShareCard(SHARE_VMS['default']!, opts('story', theme));
      expect(plain.filter((n) => n.type === 'rect' && n.fill === p.partial)).toHaveLength(1);
    }
  });

  it('adds the quiet note for a quiet report', () => {
    for (const size of SIZES) {
      expect(texts(layoutShareCard(SHARE_VMS['quiet']!, opts(size)))).toContain('A quiet year');
      expect(texts(layoutShareCard(SHARE_VMS['default']!, opts(size)))).not.toContain('A quiet year');
    }
  });

  it('ends with the provenance footer: no URL, no host', () => {
    const t = texts(layoutShareCard(SHARE_VMS['default']!, opts('landscape')));
    expect(t.at(-1)).toBe('Open Developer Wrapped · 2025 · generated 2026-01-01');
    expect(t.join(' ')).not.toMatch(/https?:|www\.|\.com|\.org\b/);
  });

  it('clips a name too long to fit with an ellipsis and keeps the whole string in the label (WP-4)', () => {
    const base = SHARE_VMS['longNames']!;
    const longName = `${'an-organisation-with-a-really-long-name-'.repeat(6)}/${'a-repository-'.repeat(12)}end`;
    const vm = { ...base, topRepos: [{ ...base.topRepos[0]!, name: { kind: 'public' as const, name: longName as never } }] };
    const nodes = layoutShareCard(vm, opts('story'));
    const repo = textNodes(nodes).find((n) => n.label === longName);
    expect(repo?.text.endsWith(ELLIPSIS)).toBe(true);
    const commits = textNodes(nodes).find((n) => n.anchor === 'end' && n.y === repo?.y);
    expect(commits).toBeDefined();
    expect(box(repo!).x1).toBeLessThanOrEqual(box(commits!).x0);
  });

  it('draws Other languages and Unknown language whole, in the neutral grey, so the band adds up to 100% (every size × theme)', () => {
    for (const variant of ['default', 'activityShown', 'languagesUnknownUnder1']) {
      const vm = SHARE_VMS[variant]!;
      for (const theme of CARD_THEMES) {
        const p = cardPalette(theme);
        for (const size of SIZES) {
          const nodes = layoutShareCard(vm, opts(size, theme));
          const where = `${variant} / ${theme} / ${size}`;
          for (const name of ['Other languages', 'Unknown language']) {
            const n = textNodes(nodes).find((x) => x.text === name);
            expect(n, where).toBeDefined();
            expect(n!.label, where).toBeUndefined();
            // The swatch on the row's baseline is the remainder grey.
            const swatch = nodes.find((x): x is Extract<CardNode, { type: 'rect' }> => x.type === 'rect' && x.x + x.w < n!.x && x.x + x.w > n!.x - 20 && x.y < n!.y && x.y + x.h > n!.y - n!.size);
            expect(swatch?.fill, where).toBe(p.remainder);
          }
          // Named languages never take the grey; the grey never fills anything but the aggregate rows.
          const named = vm.languages.filter((l) => l.kind === 'language').length;
          const aggregates = vm.languages.filter((l) => l.kind !== 'language');
          const greyRects = nodes.filter((x) => x.type === 'rect' && x.fill === p.remainder);
          // One swatch per aggregate row, one bar segment per aggregate row above 0.
          expect(greyRects, where).toHaveLength(aggregates.length + aggregates.filter((l) => l.sharePermille > 0).length);
          expect(named, where).toBe(3);
        }
      }
    }
    const under = texts(layoutShareCard(SHARE_VMS['languagesUnknownUnder1']!, opts('story')));
    expect(under).toContain('<1%');
    expect(under).not.toContain('0%');
  });

  it('reads a share without language kinds as named languages only', () => {
    const p = cardPalette(DEFAULT_CARD_THEME);
    const nodes = layoutShareCard(SHARE_VMS['languagesLegacy']!, opts('story'));
    expect(nodes.filter((x) => x.type === 'rect' && x.fill === p.remainder)).toHaveLength(0);
    expect(texts(nodes)).toEqual(expect.arrayContaining(['TypeScript', 'Go', 'Shell', '61%', '25%', '14%']));
  });

  it('is deterministic', () => {
    expect(layoutShareCard(act, opts('story'))).toEqual(layoutShareCard(act, opts('story')));
  });
});

describe('card chrome texts', () => {
  it('formats the record line from the projected figure', () => {
    expect(cardRecordText({ kind: 'exact', value: 21, lowerBound: false })).toBe('RECORD · 21-day streak');
    expect(cardRecordText({ kind: 'exact', value: 1200, lowerBound: false })).toBe('RECORD · 1,200-day streak');
    expect(cardRecordText({ kind: 'exact', value: 64, lowerBound: true })).toBe('RECORD · ≥ 64 day streak');
    expect(cardRecordText({ kind: 'bucket', floor: 50, lowerBound: false })).toBe('RECORD · 50+ day streak');
    expect(cardRecordText({ kind: 'bucket', floor: 0, lowerBound: false })).toBeNull();
    expect(cardRecordText({ kind: 'exact', value: 0, lowerBound: false })).toBeNull();
    expect(cardRecordText(undefined)).toBeNull();
  });

  it('formats the footer with the UTC render date, or without it when the time is invalid', () => {
    const vm = SHARE_VMS['monthEmpty']!;
    expect(cardFooterText(vm, '2026-03-31T23:30:00.000-02:00')).toBe('Open Developer Wrapped · March 2025 · generated 2026-04-01');
    expect(cardFooterText(vm, 'not a date')).toBe('Open Developer Wrapped · March 2025');
  });
});

describe('helpers', () => {
  it('clipText keeps text that fits and cuts the rest at a code point with an ellipsis', () => {
    expect(clipText('abc', 12, 1000)).toBe('abc');
    const cut = clipText('a'.repeat(200), 12, 100);
    expect(cut.endsWith(ELLIPSIS)).toBe(true);
    expect(textWidth(cut, 12)).toBeLessThanOrEqual(100);
    expect(clipText('\u{1F600}'.repeat(50), 12, 40)).toMatch(/^(\u{1F600})+…$/u);
    expect(clipText('abcdef', 12, 1)).toBe('');
  });

  it('textWidth gives the mono face a fixed advance for every glyph', () => {
    expect(textWidth('1,234', 10, 400, 'mono')).toBeCloseTo(30);
    expect(textWidth('iiiii', 10, 400, 'mono')).toBe(textWidth('WWWWW', 10, 400, 'mono'));
    expect(textWidth('Fraunces', 20, 600, 'display')).toBeGreaterThan(textWidth('Fraunces', 20, 600));
  });

  it('fitSize keeps the size when the text fits and never goes below MIN_FONT', () => {
    expect(fitSize('abc', 40, 1000)).toBe(40);
    expect(fitSize('a'.repeat(200), 40, 100)).toBe(MIN_FONT);
    const s = fitSize('abcdefghij', 40, 150, 600, 'mono');
    expect(s).toBeLessThan(40);
    expect(textWidth('abcdefghij', s, 600, 'mono')).toBeLessThanOrEqual(150);
  });

  it('weekdayOf reads a share date in UTC', () => {
    expect(weekdayOf({ year: 2025, month: 1, day: 1 })).toBe(3);
    expect(weekdayOf({ year: 2024, month: 12, day: 29 })).toBe(0);
  });
});
