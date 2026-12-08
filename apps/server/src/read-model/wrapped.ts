// Wrapped snapshots (P5, §13.3): DB → AnalyticsInput + AnalyticsParams → WrappedViewModel, frozen in
// `report_snapshot`. Reads only the database: no engine call, no provider dependency, no outbound I/O.
//
// A snapshot stores the view model as JSON together with the normalized request (config_json), the view-model schema
// version and a digest. A read returns the frozen view unchanged and recomputes it from the stored request to tell the
// reader whether it has gone stale; it never rewrites the snapshot.
import { toInstantUtc, toLocalDate, type InstantUtc } from '@odw/domain';
import type { AnalyticsInput, AnalyticsParams } from '@odw/analytics';
import { buildWrapped, wrappedDigest, type WrappedViewModel } from '@odw/reports';
import {
  analyticsSettings,
  deleteReportSnapshotAsync,
  developersRepo,
  getReportSnapshot,
  insertReportSnapshot,
  listReportSnapshots,
  readModel,
  type DbExecutor,
  type OdwDatabase,
  type ReportKind,
  type ReportSnapshotDeleted,
} from '@odw/db';
import { availableYears, buildParams, developerTimezone } from './dashboard.js';
import { loadAnalyticsInput } from './load-input.js';
import { parseReportConfig, parseStoredReportConfig, type DashboardQuery, type ReportConfig } from './query.js';

export type { WrappedViewModel };

/** The view-model schema version this server writes and can recompute (WrappedViewModel.schemaVersion). */
export const WRAPPED_SCHEMA_VERSION = 2;

export interface WrappedBuildContext {
  displayName: string;
  scopeLabel: string;
  kind: ReportKind;
}
export type WrappedBuilder = (input: AnalyticsInput, params: AnalyticsParams, ctx: WrappedBuildContext) => WrappedViewModel;
export type WrappedDigester = (view: WrappedViewModel) => string;

export interface WrappedReadOptions {
  now: Date;
  /** Defaults to `buildWrapped` from @odw/reports; tests inject a recording fake. */
  build?: WrappedBuilder;
  /** Defaults to `wrappedDigest` from @odw/reports. */
  digest?: WrappedDigester;
}

export type StaleReason = 'data_changed' | 'schema_changed';
export interface StaleState {
  stale: boolean;
  reason: StaleReason | null;
}

export interface WrappedListItem {
  id: string;
  kind: 'wrapped';
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  createdAt: string;
}

export interface WrappedList {
  reports: WrappedListItem[];
  availableYears: number[];
  defaultYear: number | null;
}

export interface WrappedRead {
  meta: { id: string; kind: ReportKind; createdAt: string; config: unknown };
  view: WrappedViewModel;
  stale: StaleState;
}

export type CreateWrappedResult = { ok: true; id: string } | { ok: false; error: 'invalid_body' };

/**
 * The scope line of the welcome screen: the branch scope, whether per-repository overrides apply, and how many
 * connections the report covers when it is filtered. Provider-neutral by construction (counts only, no names).
 */
export function scopeLabel(params: AnalyticsParams, input: AnalyticsInput): string {
  const base = params.scope === 'default_branch' ? 'Default branch only' : 'All branches';
  const mixed = Object.values(params.repoScopeOverrides).some((s) => s !== params.scope);
  const parts = [mixed ? `${base}, with per-repository overrides` : base];
  if (params.connectionIds !== undefined) {
    const wanted = new Set<string>(params.connectionIds);
    const total = input.connections.length;
    const selected = input.connections.filter((c) => wanted.has(c.connectionId)).length;
    parts.push(`${selected} of ${total} ${total === 1 ? 'connection' : 'connections'}`);
  }
  return parts.join(' · ');
}

export interface ReportInputs {
  input: AnalyticsInput;
  params: AnalyticsParams;
  ctx: WrappedBuildContext;
}

/**
 * Input, parameters and builder context for a parsed request, read from one snapshot of the database. A report covers
 * activity up to its build instant: `asOf = now` leaves out commits, pull requests, reviews and comments dated after
 * it and undoes later merges, so a stored report recomputed as of its `createdAt` sees the same activity window.
 */
export function reportInputs(tx: DbExecutor, query: DashboardQuery, kind: ReportKind, now: Date): ReportInputs {
  const input = loadAnalyticsInput(tx, { now });
  const at = toInstantUtc(now);
  const params = { ...buildParams(query, input, analyticsSettings.get(tx), at), asOf: at };
  return { input, params, ctx: { displayName: input.developer.displayName, scopeLabel: scopeLabel(params, input), kind } };
}

/** The latest year with data that is not after the current year (developer time zone); null without data. */
export function defaultYear(years: readonly number[], now: InstantUtc, timezone: string): number | null {
  const current = Number(toLocalDate(now, timezone).slice(0, 4));
  const past = years.filter((y) => y <= current);
  return past.length > 0 ? (past[past.length - 1] as number) : null;
}

/**
 * Builds a Wrapped for the request body and stores it as a frozen snapshot. Runs in one write transaction: the
 * developer profile is created first when there is none yet (the snapshot's owner; this happens only before any
 * connection exists, and the view model then says 'no_data'), so the stored view, its config and its digest all come
 * from the same database state.
 */
export function createWrapped(db: DbExecutor, body: unknown, opts: WrappedReadOptions): CreateWrappedResult {
  const now = toInstantUtc(opts.now);
  const build = opts.build ?? buildWrapped;
  const digest = opts.digest ?? wrappedDigest;
  return db.transaction((tx): CreateWrappedResult => {
    const parsed = parseReportConfig(body, { timezone: developerTimezone(tx), now });
    if (!parsed.ok) return { ok: false, error: 'invalid_body' };
    const developerId = developersRepo.ensurePrimary(tx);
    const r = reportInputs(tx, parsed.query, 'wrapped', opts.now);
    const view = build(r.input, r.params, r.ctx);
    const { id } = insertReportSnapshot(tx, {
      developerId,
      kind: 'wrapped',
      periodStart: view.period.start,
      periodEnd: view.period.end,
      reportJson: JSON.stringify(view),
      configJson: JSON.stringify(parsed.config satisfies ReportConfig),
      schemaVersion: WRAPPED_SCHEMA_VERSION,
      digest: digest(view),
      createdAt: opts.now,
    });
    return { ok: true, id };
  });
}

/** The developer's stored Wrapped reports (newest first) and the years a new one can be made for. */
export function listWrapped(db: DbExecutor, opts: { now: Date }): WrappedList {
  const now = toInstantUtc(opts.now);
  return db.transaction((tx) => {
    const timezone = developerTimezone(tx);
    const years = availableYears(tx, timezone);
    const developer = readModel.primaryDeveloper(tx);
    const rows = developer === undefined ? [] : listReportSnapshots(tx, developer.id, { kind: 'wrapped' });
    return {
      reports: rows.map((r) => ({
        id: r.id,
        kind: 'wrapped' as const,
        periodLabel: r.periodLabel ?? `${r.periodStart} – ${r.periodEnd}`,
        periodStart: r.periodStart,
        periodEnd: r.periodEnd,
        createdAt: r.createdAt,
      })),
      availableYears: years,
      defaultYear: defaultYear(years, now, timezone),
    };
  });
}

/** The primary developer's id, when the profile exists (reads never create it). */
export function primaryDeveloperId(db: DbExecutor): string | undefined {
  return readModel.primaryDeveloper(db)?.id;
}

const SCHEMA_CHANGED: StaleState = { stale: true, reason: 'schema_changed' };

function parseObject(json: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(json) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One stored report with its staleness. The view is returned exactly as frozen. `schema_changed`: the snapshot was
 * written with another view-model schema version, or carries no usable config or digest (rows from before P5), so it
 * cannot be recomputed. Otherwise the report is recomputed from the stored config with the current data and settings,
 * as of the snapshot's `createdAt` (so the clock alone never makes it stale), and `data_changed` means the digests
 * differ. Commits, pull requests, reviews and comments dated after the `createdAt` instant (also later the same day)
 * lie outside the frozen report and do not mark it stale; neither does a merge or close dated after it. Data without
 * an instant can still mark it stale when it changes: contribution-calendar day counts (including `createdAt`'s own
 * day), languages, coverage, and pull-request fields updated in place. Undefined for an unknown id, another
 * developer's id, or a row whose JSON is unreadable.
 */
export function readWrapped(db: DbExecutor, developerId: string, id: string, opts: WrappedReadOptions): WrappedRead | undefined {
  const build = opts.build ?? buildWrapped;
  const digest = opts.digest ?? wrappedDigest;
  const read = db.transaction((tx) => {
    const row = getReportSnapshot(tx, developerId, id);
    if (row === undefined) return undefined;
    const view = parseObject(row.reportJson);
    if (view === undefined) return undefined;
    const config = parseObject(row.configJson) ?? {};
    const meta = { id: row.id, kind: row.kind, createdAt: row.createdAt, config };
    const frozen = view as unknown as WrappedViewModel;
    if (row.schemaVersion !== WRAPPED_SCHEMA_VERSION || view.schemaVersion !== WRAPPED_SCHEMA_VERSION || row.digest === '') {
      return { meta, view: frozen, stale: SCHEMA_CHANGED };
    }
    // The snapshot's own clock, not the read time: the view model carries clock-only fields (throughDate, heatmap
    // length, elapsed-week ratios, sync staleness), so recomputing "as of now" would flag a current-period report as
    // changed every day. Recomputing as of createdAt compares the same period with the data as it is now.
    const createdAt = new Date(row.createdAt);
    if (Number.isNaN(createdAt.getTime())) return { meta, view: frozen, stale: SCHEMA_CHANGED };
    const stored = parseStoredReportConfig(row.configJson, { timezone: developerTimezone(tx), now: toInstantUtc(createdAt) });
    if (!stored.ok) return { meta, view: frozen, stale: SCHEMA_CHANGED };
    return { meta, view: frozen, recompute: reportInputs(tx, stored.query, row.kind, createdAt), digest: row.digest };
  });
  if (read === undefined) return undefined;
  if (!('recompute' in read)) return read;
  const { input, params, ctx } = read.recompute;
  const changed = digest(build(input, params, ctx)) !== read.digest;
  return { meta: read.meta, view: read.view, stale: changed ? { stale: true, reason: 'data_changed' } : { stale: false, reason: null } };
}

/** A stored snapshot loaded for a recompute (the share view, P6): its row facts and the inputs as of its `createdAt`. */
export type SnapshotInputs =
  | { status: 'missing' }
  | { status: 'unreadable' }
  | { status: 'ok'; id: string; kind: ReportKind; createdAt: Date; digest: string; inputs: ReportInputs };

/**
 * One stored report, loaded for a recompute in one read transaction, with the same checks `readWrapped` applies.
 * `missing`: no row with this id for the developer. `unreadable`: the view JSON does not parse, the view-model schema
 * version differs or the digest is empty (rows from before P5), `createdAt` is not an instant, or the stored config
 * does not parse. Otherwise the inputs the report is recomputed from, as of its `createdAt`, and the stored digest.
 */
export function loadSnapshotInputs(db: DbExecutor, developerId: string, id: string): SnapshotInputs {
  return db.transaction((tx): SnapshotInputs => {
    const row = getReportSnapshot(tx, developerId, id);
    if (row === undefined) return { status: 'missing' };
    const view = parseObject(row.reportJson);
    if (view === undefined || row.schemaVersion !== WRAPPED_SCHEMA_VERSION || view.schemaVersion !== WRAPPED_SCHEMA_VERSION || row.digest === '') {
      return { status: 'unreadable' };
    }
    const createdAt = new Date(row.createdAt);
    if (Number.isNaN(createdAt.getTime())) return { status: 'unreadable' };
    const stored = parseStoredReportConfig(row.configJson, { timezone: developerTimezone(tx), now: toInstantUtc(createdAt) });
    if (!stored.ok) return { status: 'unreadable' };
    return { status: 'ok', id: row.id, kind: row.kind, createdAt, digest: row.digest, inputs: reportInputs(tx, stored.query, row.kind, createdAt) };
  });
}

/**
 * Deletes one of the developer's stored reports; false when there is none with this id. Needs the database, not a
 * transaction: the delete is followed by a WAL checkpoint so the deleted JSON leaves odw.db-wal (deleteReportSnapshotAsync, retried on a timer so the event loop keeps running);
 * `walCheckpoint: 'pending'` when another reader kept that checkpoint from finishing.
 */
export function deleteWrapped(db: OdwDatabase, developerId: string, id: string): Promise<ReportSnapshotDeleted | false> {
  return deleteReportSnapshotAsync(db, developerId, id);
}
