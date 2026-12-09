// Share card of a published fast-lane report (/u/<slug>): its own layout over the lookup view model, drawn with the
// share card's primitives (nodes, palette, text fitting, serializer). It reads only the fields picked by
// lookupCardData, an allow-list: never the private contribution count, never a rank or percentile, and the provider's
// own label and caveat verbatim, so the card says exactly what the page says and no more.
import { LOOKUP_VIEW_VERSION } from './lookup-types.js';
import { clipText, fitSize, textWidth, type CardNode, type CardWeight } from './share/card/layout.js';
import { cardToSvg } from './share/card/svg.js';
import { cardPalette, type CardTheme } from './share/card/themes.js';
import { SHARE_SIZES, type ShareSize } from './share/types.js';

/** The only fields of a stored lookup view model the card draws. */
export interface LookupCardData {
  login: string;
  providerName: string;
  year: number;
  /** False for the current year: the card says "so far". */
  complete: boolean;
  total: number;
  label: string;
  caveat: string | null;
  activeDays: number;
  longestStreak: number;
  counts: { commits: number; pullRequests: number; reviews: number; issues: number };
  /** At most three public repositories; `partial` when the provider listed only some of them. */
  repositories: Array<{ name: string; commits: number }>;
  partial: boolean;
  /** Contributions per month, in calendar order. */
  months: number[];
  /**
   * Counted from a public event feed (the view model's `basis`): every figure is labelled approximate, a cut-short
   * feed says so, and the provider's own names of the counts are used. Absent: the provider's calendar and totals.
   */
  events?: {
    partial: boolean;
    coverageStart: string | null;
    retentionLabel: string;
    countLabels: { commits: [string, string]; pullRequests: [string, string]; reviews: [string, string]; issues: [string, string] };
  };
}

const CARD_REPOS = 3;
const MAX_TEXT = 1000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT ? v : null);

/**
 * Picks the card's fields from a stored lookup view model (parsed JSON), or null when anything it needs is missing or
 * of the wrong shape (another schema version included): the caller then answers as for an unknown page.
 */
export function lookupCardData(payload: unknown): LookupCardData | null {
  if (!isObj(payload) || payload['version'] !== LOOKUP_VIEW_VERSION || payload['lane'] !== 'aggregate') return null;
  const basis = payload['basis'];
  let events: LookupCardData['events'];
  if (basis !== undefined) {
    // A year with no data (older than the provider's event retention) has no card: its figures would read as zero.
    if (!isObj(basis) || basis['kind'] !== 'events' || basis['noData'] !== false || typeof basis['partial'] !== 'boolean') return null;
    const retentionLabel = str(basis['retentionLabel']);
    const coverageStart = basis['coverageStart'] === null ? null : str(basis['coverageStart']);
    const labels = isObj(basis['countLabels']) ? basis['countLabels'] : null;
    const pair = (k: string): [string, string] | null => {
      const v = labels?.[k];
      if (!Array.isArray(v) || v.length !== 2) return null;
      const one = str(v[0]);
      const many = str(v[1]);
      return one === null || many === null ? null : [one, many];
    };
    const commits = pair('commits');
    const pullRequests = pair('pullRequests');
    const reviews = pair('reviews');
    const issues = pair('issues');
    if (retentionLabel === null || (basis['coverageStart'] !== null && coverageStart === null)) return null;
    if (commits === null || pullRequests === null || reviews === null || issues === null) return null;
    events = { partial: basis['partial'], coverageStart, retentionLabel, countLabels: { commits, pullRequests, reviews, issues } };
  }
  const { account, period, contributions: c, providerCounts: pc, topRepositories: top } = payload;
  if (!isObj(account) || !isObj(period) || !isObj(c) || !isObj(pc) || !isObj(top)) return null;
  const login = str(account['login']);
  const providerName = str(payload['providerName']);
  const year = count(payload['year']);
  const total = count(c['total']);
  const label = str(c['label']);
  const caveat = c['caveat'] === null ? null : str(c['caveat']);
  const activeDays = count(c['activeDays']);
  const longestStreak = count(c['longestStreak']);
  if (login === null || providerName === null || year === null || total === null || label === null || activeDays === null || longestStreak === null) return null;
  if (c['caveat'] !== null && caveat === null) return null;
  if (typeof period['complete'] !== 'boolean' || typeof top['lowerBound'] !== 'boolean') return null;
  const value = (k: string): number | null => (isObj(pc[k]) ? count((pc[k] as Record<string, unknown>)['value']) : null);
  const commits = value('commits');
  const pullRequests = value('pullRequests');
  const reviews = value('reviews');
  const issues = value('issues');
  if (commits === null || pullRequests === null || reviews === null || issues === null) return null;
  if (!Array.isArray(top['items']) || !Array.isArray(c['byMonth'])) return null;
  const repositories: LookupCardData['repositories'] = [];
  for (const item of top['items'].slice(0, CARD_REPOS) as unknown[]) {
    const name = isObj(item) ? str(item['name']) : null;
    const n = isObj(item) ? count(item['commits']) : null;
    if (name === null || n === null) return null;
    repositories.push({ name, commits: n });
  }
  const months: number[] = [];
  for (const m of (c['byMonth'] as unknown[]).slice(0, 12)) {
    const n = isObj(m) ? count(m['count']) : null;
    if (n === null) return null;
    months.push(n);
  }
  return {
    login,
    providerName,
    year,
    complete: period['complete'],
    total,
    label,
    caveat,
    activeDays,
    longestStreak,
    counts: { commits, pullRequests, reviews, issues },
    repositories,
    partial: top['lowerBound'],
    months,
    ...(events !== undefined ? { events } : {}),
  };
}

const fmt = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Lays the card out at `size` in `theme`: a flat node list with resolved colours. */
export function layoutLookupCard(d: LookupCardData, opts: { size: ShareSize; theme: CardTheme }): CardNode[] {
  const { width: W, height: H } = SHARE_SIZES[opts.size];
  const p = cardPalette(opts.theme);
  const s = W / 1200;
  const pad = Math.round(48 * s);
  const colW = (W - 3 * pad) / 2;
  const x0 = pad;
  const x1 = 2 * pad + colW;
  const nodes: CardNode[] = [{ type: 'rect', x: 0, y: 0, w: W, h: H, fill: p.bg }];
  const text = (x: number, y: number, size: number, weight: CardWeight, fill: string, t: string, more: { anchor?: 'start' | 'end'; font?: 'mono' | 'display'; label?: string } = {}) =>
    nodes.push({ type: 'text', x, y, size, weight, anchor: more.anchor ?? 'start', fill, text: t, ...(more.font !== undefined ? { font: more.font } : {}), ...(more.label !== undefined ? { label: more.label } : {}) });

  // Header: wordmark and what this card is.
  text(x0, pad + 26 * s, 26 * s, 600, p.display, 'Open Developer Wrapped', { font: 'display' });
  const kind = d.events === undefined ? 'Fast report · public totals' : d.events.partial ? 'Fast report · public events · partial' : 'Fast report · public events';
  text(W - pad, pad + 24 * s, 18 * s, 500, p.label, kind, { anchor: 'end' });
  nodes.push({ type: 'line', x1: x0, y1: pad + 46 * s, x2: W - pad, y2: pad + 46 * s, stroke: p.rule, width: 2 * s });

  // Left column: who, which year, the provider's own total and its label.
  let y = pad + 112 * s;
  const handle = `@${d.login}`;
  const handleSize = fitSize(handle, 52 * s, colW, 600);
  text(x0, y, handleSize, 600, p.text, clipText(handle, handleSize, colW, 600));
  y += 40 * s;
  text(x0, y, 24 * s, 500, p.muted, d.complete ? String(d.year) : `${d.year} so far`);
  y += 104 * s;
  const totalText = fmt(d.total);
  text(x0, y, fitSize(totalText, 96 * s, colW, 600, 'mono'), 600, p.figure, totalText, { font: 'mono', label: `${totalText} ${d.label}` });
  y += 36 * s;
  const labelSize = fitSize(d.label, 22 * s, colW, 500);
  text(x0, y, labelSize, 500, p.label, clipText(d.label, labelSize, colW, 500));
  y += 78 * s;
  const half = colW / 2;
  for (const [i, [n, one, many]] of ([
    [d.activeDays, 'active day', 'active days'],
    [d.longestStreak, 'day longest streak', 'days longest streak'],
  ] as const).entries()) {
    text(x0 + i * half, y, 40 * s, 600, p.figure, fmt(n), { font: 'mono' });
    text(x0 + i * half, y + 26 * s, 16 * s, 400, p.muted, plural(n, one, many));
  }
  const leftEnd = y + 26 * s;

  // Right column: the provider's own counts, then the top public repositories.
  y = pad + 104 * s;
  const by = d.events === undefined ? `Counted by ${d.providerName}` : `Approximate, from ${d.providerName}'s public events`;
  text(x1, y, 18 * s, 600, p.label, clipText(by, 18 * s, colW, 600));
  const L = d.events?.countLabels;
  const grid: Array<[number, string, string]> = [
    [d.counts.commits, ...(L?.commits ?? ['commit', 'commits'])],
    [d.counts.pullRequests, ...(L?.pullRequests ?? ['pull request', 'pull requests'])],
    [d.counts.reviews, ...(L?.reviews ?? ['review', 'reviews'])],
    [d.counts.issues, ...(L?.issues ?? ['issue', 'issues'])],
  ];
  grid.forEach(([n, one, many], i) => {
    const gx = x1 + (i % 2) * half;
    const gy = y + 56 * s + Math.floor(i / 2) * 82 * s;
    text(gx, gy, 40 * s, 600, p.figure, fmt(n), { font: 'mono' });
    text(gx, gy + 26 * s, 16 * s, 400, p.muted, plural(n, one, many));
  });
  y += 56 * s + 82 * s + 26 * s + 54 * s;
  if (d.events === undefined && d.repositories.length > 0) {
    text(x1, y, 18 * s, 600, p.label, d.partial ? 'Top public repositories · partial list' : 'Top public repositories');
    for (const r of d.repositories) {
      y += 34 * s;
      const n = `${fmt(r.commits)} ${plural(r.commits, 'commit', 'commits')}`;
      const nW = textWidth(n, 18 * s, 400, 'mono') + 28 * s;
      text(x1, y, 20 * s, 500, p.text, clipText(r.name, 20 * s, colW - nW, 500));
      text(x1 + colW, y, 18 * s, 400, p.muted, n, { anchor: 'end', font: 'mono' });
    }
  }
  const rightEnd = y;

  // Footer: the provider's caveat, verbatim, on at most two lines.
  const footSize = 15 * s;
  const coverage = d.events?.coverageStart != null ? ` No data before ${d.events.coverageStart} (${d.events.retentionLabel}).` : '';
  const foot = d.caveat === null ? (coverage === '' ? null : coverage.trim()) : `${d.caveat}${coverage}`;
  const lines = foot === null ? [] : wrap(foot, footSize, W - 2 * pad, 2);
  const footTop = H - pad - (lines.length - 1) * 22 * s - footSize;
  lines.forEach((l, i) => text(x0, H - pad - (lines.length - 1 - i) * 22 * s, footSize, 400, p.muted, l));

  // Month bars in the space left between the columns and the footer (story and square sizes).
  const top = Math.max(leftEnd, rightEnd) + 56 * s;
  const bottom = footTop - 40 * s;
  const max = Math.max(0, ...d.months);
  if (d.months.length > 0 && bottom - top >= 80 * s && max > 0) {
    const gap = 8 * s;
    const bw = (W - 2 * pad - gap * (d.months.length - 1)) / d.months.length;
    text(x0, top, 18 * s, 600, p.label, d.events === undefined ? 'Contributions per month' : 'Public events per month');
    // Capped so tall sizes keep the bars at a readable proportion instead of filling the card.
    const room = Math.min(bottom - top - 24 * s, 320 * s);
    const base = top + 24 * s + room;
    d.months.forEach((m, i) => {
      const h = m === 0 ? 0 : Math.max(2 * s, (m / max) * room);
      nodes.push({ type: 'rect', x: x0 + i * (bw + gap), y: base - h, w: bw, h, fill: p.series[0] });
    });
    nodes.push({ type: 'line', x1: x0, y1: base, x2: W - pad, y2: base, stroke: p.grid, width: 2 * s });
  }
  return nodes;
}

function wrap(t: string, size: number, maxWidth: number, maxLines: number): string[] {
  const words = t.split(/\s+/).filter((w) => w !== '');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur === '' ? w : `${cur} ${w}`;
    if (cur !== '' && clipText(next, size, maxWidth) !== next) {
      lines.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur !== '') lines.push(cur);
  if (lines.length <= maxLines) return lines.map((l) => clipText(l, size, maxWidth));
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = clipText(`${kept[maxLines - 1]} ${lines.slice(maxLines).join(' ')}`, size, maxWidth);
  return kept;
}

/** The published lookup report's share card as a standalone SVG document. */
export function renderLookupCardSvg(d: LookupCardData, opts: { size: ShareSize; theme: CardTheme }): string {
  return cardToSvg(layoutLookupCard(d, opts), opts.size, opts.theme);
}
