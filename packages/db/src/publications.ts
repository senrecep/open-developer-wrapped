// Public pages (`publication`): an opt-in, revocable public link to one Wrapped snapshot. This module stores bytes
// only: `options_json` is written and read as text (the strict ShareOptions parser lives with the server read model).
// A slug is never reused: revoking stamps `revoked_at` and keeps the row, and a new publish creates a new row.
import { randomBytes, randomUUID } from 'node:crypto';
import { toInstantUtc } from '@odw/domain';
import { and, eq, isNull } from 'drizzle-orm';
import type { DbExecutor } from './database.js';
import { publication } from './schema.js';

/** 16 random bytes as base64url: 22 characters, 128 bits. */
export const PUBLICATION_SLUG_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function isPublicationSlug(v: unknown): v is string {
  return typeof v === 'string' && PUBLICATION_SLUG_PATTERN.test(v);
}

/** A fresh slug from the system CSPRNG (16 bytes, base64url, no padding). */
export function newPublicationSlug(): string {
  return randomBytes(16).toString('base64url');
}

export interface PublicationRow {
  id: string;
  developerId: string;
  reportSnapshotId: string;
  slug: string;
  optionsJson: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface NewPublication {
  developerId: string;
  reportSnapshotId: string;
  optionsJson: string;
  /** Defaults to the system clock. */
  now?: Date;
  /** Slug source (tests). Defaults to {@link newPublicationSlug}; the result must match the slug pattern. */
  slug?: () => string;
}

/**
 * Creates the live publication of a snapshot. Throws when the snapshot already has one (the partial unique index), so
 * callers update instead. A slug collision (2^-128 per pair) is retried with a fresh slug.
 */
export function createPublication(db: DbExecutor, p: NewPublication): PublicationRow {
  const at = toInstantUtc(p.now ?? new Date());
  const mint = p.slug ?? newPublicationSlug;
  for (let attempt = 0; ; attempt++) {
    const slug = mint();
    if (!isPublicationSlug(slug)) throw new RangeError('invalid publication slug');
    if (getPublicationBySlug(db, slug) !== undefined) {
      if (attempt >= 3) throw new Error('could not mint a unique publication slug');
      continue;
    }
    const row: PublicationRow = {
      id: randomUUID(),
      developerId: p.developerId,
      reportSnapshotId: p.reportSnapshotId,
      slug,
      optionsJson: p.optionsJson,
      createdAt: at,
      updatedAt: at,
      revokedAt: null,
    };
    db.insert(publication).values(row).run();
    return row;
  }
}

/** Any publication with this slug, live or revoked (slug uniqueness checks). */
function getPublicationBySlug(db: DbExecutor, slug: string): PublicationRow | undefined {
  return db.select().from(publication).where(eq(publication.slug, slug)).get();
}

/** The live publication of one of this developer's snapshots. */
export function getLivePublicationByReport(db: DbExecutor, developerId: string, reportSnapshotId: string): PublicationRow | undefined {
  return db
    .select()
    .from(publication)
    .where(and(eq(publication.developerId, developerId), eq(publication.reportSnapshotId, reportSnapshotId), isNull(publication.revokedAt)))
    .get();
}

/** The live publication behind a public slug. A malformed slug is refused before any query. */
export function getLivePublicationBySlug(db: DbExecutor, slug: string): PublicationRow | undefined {
  if (!isPublicationSlug(slug)) return undefined;
  return db
    .select()
    .from(publication)
    .where(and(eq(publication.slug, slug), isNull(publication.revokedAt)))
    .get();
}

/** Replaces the options of a live publication (the slug stays). Returns the updated row, or undefined when none. */
export function updatePublicationOptions(db: DbExecutor, id: string, optionsJson: string, now: Date = new Date()): PublicationRow | undefined {
  const at = toInstantUtc(now);
  const res = db
    .update(publication)
    .set({ optionsJson, updatedAt: at })
    .where(and(eq(publication.id, id), isNull(publication.revokedAt)))
    .run();
  if (res.changes === 0) return undefined;
  return db.select().from(publication).where(eq(publication.id, id)).get();
}

/** Revokes the live publication of a snapshot; false when there is none. The row and its slug stay, never reused. */
export function revokePublication(db: DbExecutor, developerId: string, reportSnapshotId: string, now: Date = new Date()): boolean {
  const at = toInstantUtc(now);
  const res = db
    .update(publication)
    .set({ revokedAt: at, updatedAt: at })
    .where(and(eq(publication.developerId, developerId), eq(publication.reportSnapshotId, reportSnapshotId), isNull(publication.revokedAt)))
    .run();
  return res.changes > 0;
}
