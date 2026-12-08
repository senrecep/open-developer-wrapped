// Frozen report snapshots (P5, §8 `report_snapshot`): a Wrapped is stored as its view-model JSON plus the request it
// was built from (`config_json`), the view-model schema version and a digest, so it survives later access loss and a
// read can tell whether the stored data has moved on since. This module stores bytes only: it never parses
// `report_json`, and it knows nothing about the view model (that lives in @odw/reports).
import { randomUUID } from 'node:crypto';
import { toInstantUtc } from '@odw/domain';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { DbExecutor, OdwDatabase } from './database.js';
import { reportSnapshot } from './schema.js';
import { checkpointTruncate, checkpointTruncateAsync, walCheckpointStatus, type WalCheckpointResult, type WalCheckpointStatus } from './wal-checkpoint.js';

/**
 * Report kinds a snapshot may hold. Validated here rather than by a SQLite CHECK: adding a CHECK to an existing table
 * needs a table rebuild, and migration 0004 only adds columns.
 */
export const REPORT_KINDS = Object.freeze(['wrapped', 'monthly'] as const);
export type ReportKind = (typeof REPORT_KINDS)[number];

export function isReportKind(v: unknown): v is ReportKind {
  return typeof v === 'string' && (REPORT_KINDS as readonly string[]).includes(v);
}

export interface NewReportSnapshot {
  developerId: string;
  kind: ReportKind;
  periodStart: string;
  periodEnd: string;
  /** The serialized view model, stored byte for byte. */
  reportJson: string;
  /** The serialized normalized request. Default '{}'. */
  configJson?: string;
  /** Default 1. */
  schemaVersion?: number;
  /** Default ''. */
  digest?: string;
  /** Creation instant; defaults to the system clock. */
  createdAt?: Date;
}

export interface ReportSnapshotSummary {
  id: string;
  kind: ReportKind;
  periodStart: string;
  periodEnd: string;
  /** `period.label` read from the stored view model; null when the JSON has none. */
  periodLabel: string | null;
  createdAt: string;
}

export interface ReportSnapshotRow {
  id: string;
  developerId: string;
  kind: ReportKind;
  periodStart: string;
  periodEnd: string;
  reportJson: string;
  configJson: string;
  schemaVersion: number;
  digest: string;
  createdAt: string;
}

/** Stores a snapshot under a fresh random UUID; returns the id and the stored creation instant. */
export function insertReportSnapshot(db: DbExecutor, s: NewReportSnapshot): { id: string; createdAt: string } {
  if (!isReportKind(s.kind)) throw new TypeError('invalid report kind');
  const schemaVersion = s.schemaVersion ?? 1;
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) throw new RangeError('invalid report schema version');
  const id = randomUUID();
  const createdAt: string = toInstantUtc(s.createdAt ?? new Date());
  db.insert(reportSnapshot)
    .values({
      id,
      developerId: s.developerId,
      kind: s.kind,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      reportJson: s.reportJson,
      configJson: s.configJson ?? '{}',
      schemaVersion,
      digest: s.digest ?? '',
      createdAt,
    })
    .run();
  return { id, createdAt };
}

/**
 * The developer's snapshots, newest first (creation instant, then insertion order for snapshots created in the same
 * millisecond). Rows whose kind is not a known report kind are left out. Only `period.label` is read from the JSON.
 */
export function listReportSnapshots(db: DbExecutor, developerId: string, opts: { kind?: ReportKind } = {}): ReportSnapshotSummary[] {
  const where =
    opts.kind === undefined
      ? eq(reportSnapshot.developerId, developerId)
      : and(eq(reportSnapshot.developerId, developerId), eq(reportSnapshot.kind, opts.kind));
  const rows = db
    .select({
      id: reportSnapshot.id,
      kind: reportSnapshot.kind,
      periodStart: reportSnapshot.periodStart,
      periodEnd: reportSnapshot.periodEnd,
      // json_valid first: json_extract raises on malformed JSON, and one bad row must not hide the others.
      periodLabel: sql<unknown>`case when json_valid(${reportSnapshot.reportJson}) then json_extract(${reportSnapshot.reportJson}, '$.period.label') end`,
      createdAt: reportSnapshot.createdAt,
    })
    .from(reportSnapshot)
    .where(where)
    .orderBy(desc(reportSnapshot.createdAt), desc(sql`${reportSnapshot}.rowid`))
    .all();
  const out: ReportSnapshotSummary[] = [];
  for (const r of rows) {
    if (!isReportKind(r.kind)) continue;
    out.push({
      id: r.id,
      kind: r.kind,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      periodLabel: typeof r.periodLabel === 'string' ? r.periodLabel : null,
      createdAt: r.createdAt,
    });
  }
  return out;
}

/** One snapshot of this developer; undefined for an unknown id, another developer's id or an unknown kind. */
export function getReportSnapshot(db: DbExecutor, developerId: string, id: string): ReportSnapshotRow | undefined {
  const row = db
    .select()
    .from(reportSnapshot)
    .where(and(eq(reportSnapshot.id, id), eq(reportSnapshot.developerId, developerId)))
    .get();
  if (row === undefined || !isReportKind(row.kind)) return undefined;
  return { ...row, kind: row.kind };
}

/** Outcome of `deleteReportSnapshot` when a snapshot was deleted. */
export interface ReportSnapshotDeleted {
  /** `pending` when another connection's read snapshot kept the WAL checkpoint from finishing (see below). */
  walCheckpoint: WalCheckpointStatus;
  checkpoint: WalCheckpointResult;
}

/**
 * Deletes one of the developer's snapshots; false when there is none with this id (unknown or another developer's
 * id). Takes the database itself, not a transaction: after a delete the WAL is checkpointed with TRUNCATE (retried
 * briefly while busy; the backoff blocks the thread, so request paths use `deleteReportSnapshotAsync`), so the zeroed pages (secure_delete is set by openDatabase) reach the database file and the -wal
 * file no longer holds the deleted report JSON or digest. When a reader keeps blocking it, `walCheckpoint` is
 * `pending` and the old pages stay until a later checkpoint (next delete, daily maintenance or a restart).
 */
export function deleteReportSnapshot(db: OdwDatabase, developerId: string, id: string): ReportSnapshotDeleted | false {
  if (!deleteSnapshotRow(db, developerId, id)) return false;
  const checkpoint = checkpointTruncate(db.$client);
  return { walCheckpoint: walCheckpointStatus(checkpoint), checkpoint };
}

/**
 * `deleteReportSnapshot` for request paths: the checkpoint retries wait on a timer (`checkpointTruncateAsync`), so the
 * event loop keeps running and an in-process reader (e.g. a streaming export) can finish in between.
 */
export async function deleteReportSnapshotAsync(db: OdwDatabase, developerId: string, id: string): Promise<ReportSnapshotDeleted | false> {
  if (!deleteSnapshotRow(db, developerId, id)) return false;
  const checkpoint = await checkpointTruncateAsync(db.$client);
  return { walCheckpoint: walCheckpointStatus(checkpoint), checkpoint };
}

function deleteSnapshotRow(db: OdwDatabase, developerId: string, id: string): boolean {
  const res = db
    .delete(reportSnapshot)
    .where(and(eq(reportSnapshot.id, id), eq(reportSnapshot.developerId, developerId)))
    .run();
  return res.changes > 0;
}
