// Raw SQL access for the engine. @odw/sync talks to SQLite through better-sqlite3's synchronous API on the drizzle
// handle's $client (no drizzle-orm dependency here). Every instant written is canonical InstantUtc from the injected
// clock; nothing awaits inside a transaction.
import { SETTING_KEYS, newId, type OdwDatabase } from '@odw/db';
import { DEFAULT_SENSITIVE_FIELD_SETTINGS, isValidTimeZone, type SensitiveFieldSettings } from '@odw/domain';

export type SqlClient = OdwDatabase['$client'];
interface Statement {
  get(...params: Param[]): unknown;
  all(...params: Param[]): unknown[];
  run(...params: Param[]): { changes: number };
}
export type Row = Record<string, unknown>;
export type Param = string | number | bigint | null | Buffer;

/** Statement cache plus small typed helpers around a better-sqlite3 connection. */
export class Store {
  /**
   * @param guard runs as the first statement of every outermost transaction of this store (lease-checked writes): it
   * throws to abort the transaction before anything is written. A plain `run` outside a transaction gets its own
   * guarded transaction. Without a guard (role `all`) the store behaves as before.
   */
  constructor(
    readonly sql: SqlClient,
    private readonly cache = new Map<string, Statement>(),
    private readonly guard?: () => void,
  ) {}

  /** The same connection and statement cache, with `guard` checked before the first write of each transaction. */
  withWriteGuard(guard: () => void): Store {
    return new Store(this.sql, this.cache, guard);
  }

  private stmt(q: string): Statement {
    let s = this.cache.get(q);
    if (s === undefined) {
      s = this.sql.prepare(q) as unknown as Statement;
      this.cache.set(q, s);
    }
    return s;
  }

  get<T = Row>(q: string, ...params: Param[]): T | undefined {
    return this.stmt(q).get(...params) as T | undefined;
  }

  all<T = Row>(q: string, ...params: Param[]): T[] {
    return this.stmt(q).all(...params) as T[];
  }

  run(q: string, ...params: Param[]): number {
    if (this.guard !== undefined && !this.sql.inTransaction) return this.tx(() => this.run(q, ...params));
    return this.stmt(q).run(...params).changes;
  }

  /** Runs `fn` in one transaction (nested calls become savepoints). `fn` must be synchronous. */
  tx<T>(fn: () => T): T {
    const guard = this.guard;
    if (guard === undefined || this.sql.inTransaction) return this.sql.transaction(fn)();
    return this.sql.transaction(() => {
      guard();
      return fn();
    })();
  }
}

/**
 * Most rows a sync handler writes in one transaction (S7 launch condition 3): a worker transaction stays near one
 * provider page, so the web process's short busy timeout is never exceeded while the worker writes.
 */
export const WRITE_CHUNK = 100;

/** Splits `items` into consecutive slices of at most `size`. */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function bool(v: unknown): boolean {
  return v === 1 || v === true || v === 1n;
}

export function num(v: unknown): number {
  return typeof v === 'bigint' ? Number(v) : (v as number);
}

export function str(v: unknown): string {
  return v as string;
}

export function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : (v as string);
}

export function id(clockMs: number): string {
  return newId(clockMs);
}

// ---------- settings ----------

function setting(store: Store, key: string): unknown {
  const r = store.get<{ v: string }>('SELECT value_json AS v FROM app_settings WHERE key = ?', key);
  if (!r) return undefined;
  try {
    return JSON.parse(r.v) as unknown;
  } catch {
    return undefined;
  }
}

/** Where a repository row came from, strongest first; coverage reports the strongest one (§12.6). */
const SOURCE_RANK = ['membership', 'installation', 'contributions', 'pr_search'];

export function primarySource(sourceJson: string): string {
  const sources = JSON.parse(sourceJson) as string[];
  return [...sources].sort((a, b) => SOURCE_RANK.indexOf(a) - SOURCE_RANK.indexOf(b))[0] ?? 'membership';
}

export interface CoverageItemInput {
  connectionId: string;
  fullName: string;
  /** Null when the provider named a repository without its id (a contributed repository that failed to load). */
  externalRepositoryId: string | null;
  source: string;
  status: 'reachable' | 'unreachable' | 'excluded';
  reason: string | null;
}

/**
 * Writes one coverage row (§12.6). Rows are keyed by name, so a renamed repository first drops the rows of the same
 * connection that carry its external id under another name; otherwise the report would count it twice and keep the
 * old name's status after the repository is lost. Call inside a transaction.
 */
export function upsertCoverageItem(store: Store, c: CoverageItemInput, now: string): void {
  if (c.externalRepositoryId !== null) {
    store.run(
      'DELETE FROM coverage_item WHERE connection_id = ? AND external_repository_id = ? AND full_name <> ?',
      c.connectionId,
      c.externalRepositoryId,
      c.fullName,
    );
  }
  store.run(
    `INSERT INTO coverage_item (connection_id, full_name, external_repository_id, source, status, reason, last_checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (connection_id, full_name) DO UPDATE SET
       external_repository_id = COALESCE(excluded.external_repository_id, coverage_item.external_repository_id),
       source = excluded.source, status = excluded.status, reason = excluded.reason, last_checked_at = excluded.last_checked_at`,
    c.connectionId,
    c.fullName,
    c.externalRepositoryId,
    c.source,
    c.status,
    c.reason,
    now,
  );
}

/** The developer's IANA time zone: developer row, then the app setting, then UTC. */
export function developerTimeZone(store: Store, developerId: string | null): string {
  if (developerId !== null) {
    const d = store.get<{ tz: string | null }>('SELECT timezone AS tz FROM developer WHERE id = ?', developerId);
    if (d?.tz && isValidTimeZone(d.tz)) return d.tz;
  }
  const tz = setting(store, SETTING_KEYS.timezone);
  return typeof tz === 'string' && isValidTimeZone(tz) ? tz : 'UTC';
}

/** §11.4 sensitive field settings; absent or malformed keys fall back to the domain defaults. */
export function sensitiveSettings(store: Store): SensitiveFieldSettings {
  const raw = setting(store, SETTING_KEYS.sensitiveFields);
  const out: SensitiveFieldSettings = { ...DEFAULT_SENSITIVE_FIELD_SETTINGS };
  if (raw !== null && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    for (const k of ['commitMessage', 'prTitle', 'repoDescription'] as const) {
      const v = r[k];
      if (v === 'store' || v === 'not_collected') out[k] = v;
    }
  }
  return out;
}

// ---------- issues ----------

export type IssueDetail = Record<string, string | number | boolean>;

export interface IssueInput {
  connectionId: string;
  repositoryId: string | null;
  runId: string | null;
  stream: string;
  code: string;
  detail?: IssueDetail;
}

/** The per-owner key of a connection-level issue (`detail.owner`, '' when absent); mirrors `sync_issue_conn_uq`. */
const OWNER_KEY = `coalesce(json_extract(detail_json, '$.owner'), '')`;

/**
 * Records (or refreshes) an open SyncIssue; one row per (connection, repository, stream, code), and for a
 * connection-level issue (repository null) also per `detail.owner` (e.g. one `workspace_scope` issue per owner).
 */
export function recordIssue(store: Store, i: IssueInput, now: string): void {
  const detail = JSON.stringify(i.detail ?? {});
  const owner = i.detail?.['owner'];
  const existing =
    i.repositoryId === null
      ? store.get<{ id: string }>(
          `SELECT id FROM sync_issue WHERE connection_id = ? AND repository_id IS NULL AND stream = ? AND code = ?
             AND ${OWNER_KEY} = ?`,
          i.connectionId,
          i.stream,
          i.code,
          typeof owner === 'string' ? owner : '',
        )
      : store.get<{ id: string }>(
          'SELECT id FROM sync_issue WHERE connection_id = ? AND repository_id = ? AND stream = ? AND code = ?',
          i.connectionId,
          i.repositoryId,
          i.stream,
          i.code,
        );
  if (existing) {
    store.run(
      'UPDATE sync_issue SET detail_json = ?, run_id = ?, last_seen_at = ?, resolved_at = NULL WHERE id = ?',
      detail,
      i.runId,
      now,
      existing.id,
    );
    return;
  }
  store.run(
    `INSERT INTO sync_issue (id, connection_id, repository_id, run_id, stream, code, detail_json, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id(Date.parse(now)),
    i.connectionId,
    i.repositoryId,
    i.runId,
    i.stream,
    i.code,
    detail,
    now,
    now,
  );
}

/**
 * Marks open issues resolved; `codes` empty means every code of the stream. `exceptOwners` keeps the issues whose
 * `detail.owner` is listed open (per-owner issues such as `workspace_scope`).
 */
export function resolveIssues(
  store: Store,
  q: {
    connectionId: string;
    repositoryId: string | null;
    stream: string;
    codes?: readonly string[];
    exceptOwners?: readonly string[];
  },
  now: string,
): void {
  const repoClause = q.repositoryId === null ? 'repository_id IS NULL' : 'repository_id = ?';
  const params: Param[] = [now, q.connectionId];
  if (q.repositoryId !== null) params.push(q.repositoryId);
  params.push(q.stream);
  let codeClause = '';
  if (q.codes !== undefined && q.codes.length > 0) {
    codeClause = ` AND code IN (${q.codes.map(() => '?').join(',')})`;
    params.push(...q.codes);
  }
  if (q.exceptOwners !== undefined && q.exceptOwners.length > 0) {
    codeClause += ` AND ${OWNER_KEY} NOT IN (${q.exceptOwners.map(() => '?').join(',')})`;
    params.push(...q.exceptOwners);
  }
  store.run(
    `UPDATE sync_issue SET resolved_at = ? WHERE connection_id = ? AND ${repoClause} AND stream = ?${codeClause} AND resolved_at IS NULL`,
    ...params,
  );
}

// ---------- checkpoints ----------

export interface Checkpoint {
  id: string;
  connectionId: string;
  repositoryId: string | null;
  stream: string;
  cursor: string | null;
  queryHash: string;
  /** Filtered commit walk (§12.4): sha256 of the author filter; non-NULL on the 'commits' checkpoint while filtered. */
  authorFilterHash: string | null;
  highWatermark: string | null;
  maxObservedDate: string | null;
  lastTipSha: string | null;
  rangeStart: string;
  lastCompletedAt: string | null;
  /** Filtered commit walk (§12.4): when the last weekly reachability re-walk completed. */
  lastReconciledAt: string | null;
  status: 'idle' | 'in_progress' | 'partial' | 'failed';
  walkMode: 'default' | 'excluded' | 'include_only' | null;
  restartCount: number;
  incompleteRuns: number;
}

const CHECKPOINT_COLS = `id, connection_id AS connectionId, repository_id AS repositoryId, stream, cursor, query_hash AS queryHash,
  author_filter_hash AS authorFilterHash, high_watermark AS highWatermark, max_observed_date AS maxObservedDate,
  last_tip_sha AS lastTipSha, range_start AS rangeStart, last_completed_at AS lastCompletedAt,
  last_reconciled_at AS lastReconciledAt, status, walk_mode AS walkMode, restart_count AS restartCount,
  incomplete_runs AS incompleteRuns`;

export function getCheckpoint(
  store: Store,
  connectionId: string,
  repositoryId: string | null,
  stream: string,
): Checkpoint | undefined {
  const r =
    repositoryId === null
      ? store.get<Checkpoint>(
          `SELECT ${CHECKPOINT_COLS} FROM sync_checkpoint WHERE connection_id = ? AND repository_id IS NULL AND stream = ?`,
          connectionId,
          stream,
        )
      : store.get<Checkpoint>(
          `SELECT ${CHECKPOINT_COLS} FROM sync_checkpoint WHERE connection_id = ? AND repository_id = ? AND stream = ?`,
          connectionId,
          repositoryId,
          stream,
        );
  return r === undefined
    ? undefined
    : {
        ...r,
        restartCount: num(r.restartCount),
        incompleteRuns: num(r.incompleteRuns),
      };
}

export type CheckpointPatch = Partial<Omit<Checkpoint, 'id' | 'connectionId' | 'repositoryId' | 'stream'>>;

const PATCH_COLUMNS: Record<keyof CheckpointPatch, string> = {
  cursor: 'cursor',
  queryHash: 'query_hash',
  authorFilterHash: 'author_filter_hash',
  highWatermark: 'high_watermark',
  maxObservedDate: 'max_observed_date',
  lastTipSha: 'last_tip_sha',
  rangeStart: 'range_start',
  lastCompletedAt: 'last_completed_at',
  lastReconciledAt: 'last_reconciled_at',
  status: 'status',
  walkMode: 'walk_mode',
  restartCount: 'restart_count',
  incompleteRuns: 'incomplete_runs',
};

/**
 * Creates the checkpoint (rangeStart and queryHash required then) or applies `patch` to it. An undefined patch field is
 * left as it is; null clears a nullable column.
 */
export function upsertCheckpoint(
  store: Store,
  key: { connectionId: string; repositoryId: string | null; stream: string },
  patch: CheckpointPatch,
  now: string,
): Checkpoint {
  const existing = getCheckpoint(store, key.connectionId, key.repositoryId, key.stream);
  if (existing === undefined) {
    if (patch.rangeStart === undefined) throw new Error('a new checkpoint needs rangeStart');
    store.run(
      `INSERT INTO sync_checkpoint (id, connection_id, repository_id, stream, cursor, query_hash, author_filter_hash, high_watermark,
         max_observed_date, last_tip_sha, range_start, last_completed_at, last_reconciled_at, status, walk_mode, restart_count,
         incomplete_runs, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id(Date.parse(now)),
      key.connectionId,
      key.repositoryId,
      key.stream,
      patch.cursor ?? null,
      patch.queryHash ?? '',
      patch.authorFilterHash ?? null,
      patch.highWatermark ?? null,
      patch.maxObservedDate ?? null,
      patch.lastTipSha ?? null,
      patch.rangeStart,
      patch.lastCompletedAt ?? null,
      patch.lastReconciledAt ?? null,
      patch.status ?? 'idle',
      patch.walkMode ?? null,
      patch.restartCount ?? 0,
      patch.incompleteRuns ?? 0,
      now,
    );
  } else {
    const sets: string[] = [];
    const params: Param[] = [];
    for (const [k, col] of Object.entries(PATCH_COLUMNS) as Array<[keyof CheckpointPatch, string]>) {
      if (!(k in patch)) continue;
      const v = patch[k];
      if (v === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(v as Param);
    }
    sets.push('updated_at = ?');
    params.push(now, existing.id);
    store.run(`UPDATE sync_checkpoint SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  const after = getCheckpoint(store, key.connectionId, key.repositoryId, key.stream);
  if (after === undefined) throw new Error('checkpoint write did not persist');
  return after;
}
