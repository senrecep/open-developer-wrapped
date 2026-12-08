// Public pages (report §11.5): a published Wrapped snapshot served without a session at `/p/<slug>`, `/api/public/<slug>`
// and `/embed/<slug>/card.{svg,png}`. Every public surface is built from the same allow-list projection as the share
// card (readShare → buildShareViewModel) with the options stored at publish time; nothing else from the database is
// read into a public response. A slug that is malformed, unknown, revoked, stale, unreadable or stored with options
// that no longer parse is one answer: not found.
import { createHash } from 'node:crypto';
import { getLivePublicationBySlug, getReportSnapshot, isPublicationSlug, type DbExecutor, type PublicationRow } from '@odw/db';
import { MAX_REVEAL_ORDINAL, SHARE_KPI_LABELS, shareFigureText, sharePeriodText, type CardTheme, type ShareOptions, type ShareSize, type ShareViewModel } from '@odw/reports';
import { z } from 'zod';
import { readShare, type ShareRead, type ShareReadDeps } from './share.js';

/** Bumped whenever the card layout or raster changes, so an embed's ETag changes with the bytes it names. */
export const PUBLIC_RENDER_VERSION = 'card-2';

export const PUBLIC_SIZES: readonly ShareSize[] = Object.freeze(['landscape', 'square', 'story'] as const);
export const DEFAULT_EMBED_SIZE: ShareSize = 'landscape';
export const DEFAULT_EMBED_THEME: CardTheme = 'paper';

// ---------------------------------------------------------------------------------------------------------------
// Options: one strict parser for the PUT body and for the stored JSON.

const shareOptionsSchema = z
  .object({
    revealPrivateOrdinals: z.array(z.number().int().min(1).max(MAX_REVEAL_ORDINAL)).max(MAX_REVEAL_ORDINAL),
    hidePublicNames: z.boolean(),
    revealPrivateOrgs: z.boolean(),
    roundCounts: z.boolean(),
    activity: z.enum(['auto', 'show', 'hide']),
    initials: z.boolean(),
    hideProviders: z.boolean(),
  })
  .strict();

/**
 * Strict ShareOptions from untrusted JSON: every field present, no other key, ordinals 1..50 without repeats. Returns
 * the options with the ordinals sorted, or undefined.
 */
export function parseShareOptionsJson(value: unknown): ShareOptions | undefined {
  const parsed = shareOptionsSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const ordinals = [...parsed.data.revealPrivateOrdinals].sort((a, b) => a - b);
  if (new Set(ordinals).size !== ordinals.length) return undefined;
  return { ...parsed.data, revealPrivateOrdinals: ordinals };
}

/** Canonical JSON of parsed options (fixed key order, sorted ordinals): equal options always serialize alike. */
export function serializeShareOptions(o: ShareOptions): string {
  return JSON.stringify({
    revealPrivateOrdinals: [...o.revealPrivateOrdinals].sort((a, b) => a - b),
    hidePublicNames: o.hidePublicNames,
    revealPrivateOrgs: o.revealPrivateOrgs,
    roundCounts: o.roundCounts,
    activity: o.activity,
    initials: o.initials,
    hideProviders: o.hideProviders,
  });
}

/** The stored options of a publication; undefined for a row whose JSON no longer parses (served as not found). */
export function storedOptions(row: Pick<PublicationRow, 'optionsJson'>): ShareOptions | undefined {
  try {
    return parseShareOptionsJson(JSON.parse(row.optionsJson) as unknown);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// URLs

/** Public URLs of a slug under the configured public origin (ODW_PUBLIC_URL). The slug is base64url: no escaping. */
export function publicUrls(origin: string, slug: string) {
  const base = origin.replace(/\/+$/, '');
  const card = (ext: 'svg' | 'png', size: ShareSize = DEFAULT_EMBED_SIZE, theme?: CardTheme) =>
    `${base}/embed/${slug}/card.${ext}?size=${size}${theme !== undefined && theme !== DEFAULT_EMBED_THEME ? `&theme=${theme}` : ''}`;
  return {
    page: `${base}/p/${slug}`,
    svg: (size?: ShareSize, theme?: CardTheme) => card('svg', size, theme),
    png: (size?: ShareSize, theme?: CardTheme) => card('png', size, theme),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reads

export interface PublicShare {
  publication: PublicationRow;
  options: ShareOptions;
  share: ShareViewModel;
  /** Creation instant of the snapshot (card provenance; deterministic renders). */
  snapshotCreatedAt: string;
  /** Stored digest of the snapshot. */
  digest: string;
}

export type PublicRead = { status: 'ok'; value: PublicShare } | { status: 'not_found' };

const NOT_FOUND: PublicRead = { status: 'not_found' };

/** How long a recomputed public share is reused; a data change (sync) shows on public surfaces within this window. */
export const PUBLIC_SHARE_TTL_MS = 60_000;
export const PUBLIC_SHARE_CACHE_ENTRIES = 256;

/**
 * Bounded, short-lived memo of readShare for public requests (one page view is about a dozen reads). The key is the
 * publication state (id, updatedAt, options) and the snapshot (id, digest); the live lookup still runs on every
 * request, so a revoke, an options change or a deleted snapshot takes effect at once. Expiry uses the request's `now`.
 */
export class PublicShareCache {
  readonly #entries = new Map<string, { at: number; read: ShareRead }>();

  constructor(
    readonly ttlMs: number = PUBLIC_SHARE_TTL_MS,
    readonly max: number = PUBLIC_SHARE_CACHE_ENTRIES,
  ) {}

  get size(): number {
    return this.#entries.size;
  }

  get(key: string, nowMs: number): ShareRead | undefined {
    const hit = this.#entries.get(key);
    if (hit === undefined) return undefined;
    this.#entries.delete(key);
    if (nowMs < hit.at || nowMs - hit.at >= this.ttlMs) return undefined;
    this.#entries.set(key, hit);
    return hit.read;
  }

  set(key: string, read: ShareRead, nowMs: number): void {
    this.#entries.delete(key);
    this.#entries.set(key, { at: nowMs, read });
    while (this.#entries.size > this.max) {
      const first = this.#entries.keys().next();
      if (first.done) break;
      this.#entries.delete(first.value);
    }
  }
}

/**
 * The share view of a live publication. Checks the slug shape before any query; every failure (no row, revoked, bad
 * stored options, snapshot missing, stale or unreadable) is `not_found`, so a visitor learns nothing about why.
 */
export function readPublicShare(db: DbExecutor, slug: string, now: Date, deps: ShareReadDeps = {}, cache?: PublicShareCache): PublicRead {
  if (!isPublicationSlug(slug)) return NOT_FOUND;
  const publication = getLivePublicationBySlug(db, slug);
  if (publication === undefined) return NOT_FOUND;
  const options = storedOptions(publication);
  if (options === undefined) return NOT_FOUND;
  const snapshot = getReportSnapshot(db, publication.developerId, publication.reportSnapshotId);
  if (snapshot === undefined) return NOT_FOUND;
  const key = JSON.stringify([publication.id, publication.updatedAt, publication.optionsJson, snapshot.id, snapshot.digest]);
  let read = cache?.get(key, now.getTime());
  if (read === undefined) {
    read = readShare(db, publication.reportSnapshotId, options, now, deps);
    cache?.set(key, read, now.getTime());
  }
  if (read.status !== 'ok') return NOT_FOUND;
  return { status: 'ok', value: { publication, options, share: read.body.share, snapshotCreatedAt: snapshot.createdAt, digest: snapshot.digest } };
}

/** Period for PNG provenance: ASCII only (tEXt chunks are Latin-1): `2025`, `2025-03`, `2025-01-01..2025-06-30`. */
export function asciiPeriod(period: ShareViewModel['period']): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = (d: { year: number; month: number; day: number }) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
  if (period.kind === 'year') return String(period.start.year);
  if (period.kind === 'month') return `${period.start.year}-${pad(period.start.month)}`;
  return `${day(period.start)}..${day(period.end)}`;
}

/** Strong ETag of one embed rendering: the share itself, the snapshot digest, options, size, theme and render version. */
export function embedEtag(p: Pick<PublicShare, 'share' | 'digest' | 'options'>, size: ShareSize, theme: CardTheme, ext: 'svg' | 'png'): string {
  const h = createHash('sha256');
  for (const part of [PUBLIC_RENDER_VERSION, ext, size, theme, p.digest, serializeShareOptions(p.options), JSON.stringify(p.share)]) {
    h.update(part);
    h.update('\u0000');
  }
  return `"${h.digest('base64url').slice(0, 32)}"`;
}

/** Title and description of a public page for link previews: allow-listed fields and fixed templates only. */
export function publicPageMeta(share: ShareViewModel): { title: string; description: string; imageAlt: string } {
  const who = share.identity.text;
  const period = sharePeriodText(share.period);
  const commits = share.kpis.find((k) => k.id === 'commits');
  const title = `${who} · ${period} · Developer Wrapped`;
  const description =
    commits === undefined
      ? `A Developer Wrapped for ${period}, published from Open Developer Wrapped.`
      : `${shareFigureText(commits.figure)} ${SHARE_KPI_LABELS.commits.toLowerCase()} in ${period}. Published from Open Developer Wrapped.`;
  return { title, description, imageAlt: `Developer Wrapped card for ${who}, ${period}` };
}
