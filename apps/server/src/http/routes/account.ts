// `/api/account` (report §11.6): "Export my data" and "Delete everything". Both require the admin's password again.
import {
  checkpointTruncateNoWait,
  deleteEverything,
  domainExportChunks,
  listBackups,
  openDatabase,
  WIPE_SCOPES,
  WipeIncompleteError,
  type DatabaseHandle,
  type WipeScope,
} from '@odw/db';
import { Hono, type Context } from 'hono';
import type { MaintenanceLock } from '../../jobs/maintenance-lock.js';
import type { Logger } from '../../logger.js';
import type { SetupToken } from '../../setup-token.js';
import type { ApiEnv } from '../env.js';
import { INVALID_BODY, readReauthBody, reauthFailureResponse, isReauthFailure, type VerifyReauth } from '../reauth.js';

/** The exact confirmation phrase "Delete everything" requires. */
export const DELETE_CONFIRMATION = 'DELETE EVERYTHING';
/**
 * Second phrase a whole-instance wipe needs while other (public) users have accounts: their accounts go too (P1.5-e).
 * An owner-only instance needs only {@link DELETE_CONFIRMATION}, as in v1.2.5.
 */
export const INSTANCE_DELETE_CONFIRMATION = 'DELETE ALL ACCOUNTS';
/** Sync job states that block a wipe: work that could write rows back while (or after) the tables are emptied. */
export const WIPE_BLOCKING_JOB_STATES = ['queued', 'running', 'waiting', 'retry_scheduled'] as const;

export interface AccountRouteDeps {
  handle: DatabaseHandle;
  verifyReauth: VerifyReauth;
  setupToken: SetupToken;
  /** Names of every auth cookie (secure or plain), expired after a wipe. */
  authCookieNames: readonly string[];
  /** True over https: the expired cookies carry Secure like the originals. */
  secureCookies: boolean;
  /** ODW_BACKUP_DIR (null when unset): a wipe reports whether dated backups still exist there. */
  backupDir: string | null;
  lock: MaintenanceLock;
  /** Keyed hash that replaces account ids in the audit log, which "Delete everything" keeps (plan §11). */
  auditTombstone?: (accountId: string) => string;
  logger: Logger;
  now: () => Date;
  /** Drops in-memory state tied to the deleted data (pending OAuth flows). */
  onWiped?: () => void;
}

/**
 * The connection the export reads from: a read-only snapshot connection for file databases, else the live one. The
 * export is registered with the maintenance lock for as long as it is open (its read snapshot would keep a wipe's
 * checkpoint from overwriting the deleted pages); `close` releases it. The caller has already checked `beginExport`.
 * Closing a dedicated snapshot also runs one non-blocking WAL checkpoint on the main connection: a delete made while
 * the export was open (disconnect, Wrapped delete) could not finish its checkpoint, and this one erases its pages now
 * instead of at the next maintenance run.
 */
function exportSource(
  handle: DatabaseHandle,
  release: () => void,
  logger: Logger,
): { source: Pick<DatabaseHandle, 'sqlite'>; close(): void; dedicated: boolean } {
  if (handle.sqlite.memory) return { source: handle, close: release, dedicated: false };
  let ro: DatabaseHandle;
  try {
    ro = openDatabase(handle.sqlite.name, { readonly: true });
    // One read transaction for the whole export: every table comes from the same snapshot.
    ro.sqlite.exec('BEGIN');
  } catch (err) {
    release();
    throw err;
  }
  return {
    source: ro,
    dedicated: true,
    close: () => {
      try {
        if (ro.sqlite.open && ro.sqlite.inTransaction) ro.sqlite.exec('COMMIT');
        ro.close();
        checkpointAfterExport(handle, logger);
      } finally {
        release();
      }
    },
  };
}

/** One `wal_checkpoint(TRUNCATE)` that never waits; a failure or a busy result is logged, never thrown. */
function checkpointAfterExport(handle: DatabaseHandle, logger: Logger): void {
  try {
    const r = checkpointTruncateNoWait(handle.sqlite);
    if (!r.ok) {
      logger.warn(
        { event: 'db.wal_checkpoint_pending', reason: 'export_closed', busy: r.busy, log: r.log, checkpointed: r.checkpointed, attempts: 1 },
        'another database reader blocked the WAL checkpoint after the export; it is retried by the daily maintenance run or a restart',
      );
    }
  } catch (err) {
    logger.error({ event: 'db.wal_checkpoint_failed', reason: 'export_closed', err }, 'WAL checkpoint after the export failed');
  }
}

function exportResponse(handle: DatabaseHandle, now: Date, release: () => void, logger: Logger): Response {
  const { source, close, dedicated } = exportSource(handle, release, logger);
  const encoder = new TextEncoder();
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="odw-export-${now.toISOString().slice(0, 10)}.json"`,
    'Cache-Control': 'no-store',
  };
  if (!dedicated) {
    // The live connection must not keep an open statement across awaits: drain it synchronously.
    const parts: string[] = [];
    try {
      for (const chunk of domainExportChunks(source, now)) parts.push(chunk);
    } finally {
      close();
    }
    return new Response(parts.join(''), { status: 200, headers });
  }
  const chunks = domainExportChunks(source, now);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      try {
        const next = chunks.next();
        if (next.done === true) {
          close();
          controller.close();
        } else {
          controller.enqueue(encoder.encode(next.value));
        }
      } catch (err) {
        close();
        controller.error(err);
      }
    },
    cancel() {
      try {
        chunks.return(undefined);
      } finally {
        close();
      }
    },
  });
  return new Response(stream, { status: 200, headers });
}

function expireCookie(c: Context<ApiEnv>, name: string, secure: boolean): void {
  c.header('Set-Cookie', `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`, { append: true });
}

export function accountRoutes(deps: AccountRouteDeps): Hono<ApiEnv> {
  const { handle, logger } = deps;
  const r = new Hono<ApiEnv>();

  r.post('/export', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    // A wipe runs synchronously and never across an await, so this can only be null if a wipe is mid-flight in theory.
    const release = deps.lock.beginExport();
    if (release === null) return c.json({ error: 'maintenance_running' }, 409);
    logger.info({ event: 'data.exported' }, 'data export started');
    return exportResponse(handle, deps.now(), release, logger);
  });

  r.post('/delete-everything', async (c) => {
    const body = await readReauthBody(c);
    if (isReauthFailure(body)) return reauthFailureResponse(c, body);
    const confirm = body.body['confirm'];
    if (confirm !== undefined && typeof confirm !== 'string') return reauthFailureResponse(c, INVALID_BODY);
    const rawScope = body.body['scope'];
    if (rawScope !== undefined && !(WIPE_SCOPES as readonly unknown[]).includes(rawScope)) return reauthFailureResponse(c, INVALID_BODY);
    const scope: WipeScope = (rawScope as WipeScope | undefined) ?? 'instance';
    const verdict = await deps.verifyReauth(c, body.password);
    if (verdict !== 'ok') return reauthFailureResponse(c, verdict);
    if (confirm !== DELETE_CONFIRMATION) return c.json({ error: 'confirm_required' }, 400);
    if (scope === 'instance' && body.body['confirmInstance'] !== INSTANCE_DELETE_CONFIRMATION) {
      const others = handle.sqlite.prepare('SELECT 1 FROM "user" WHERE role <> \'owner\' LIMIT 1').get();
      if (others !== undefined) return c.json({ error: 'confirm_instance_required' }, 400);
    }

    // From here to the wipe there is no await: no request or job can start in between.
    const placeholders = WIPE_BLOCKING_JOB_STATES.map(() => '?').join(',');
    const busy = handle.sqlite.prepare(`SELECT 1 FROM sync_job WHERE state IN (${placeholders}) LIMIT 1`).get(...WIPE_BLOCKING_JOB_STATES);
    if (busy !== undefined) return c.json({ error: 'sync_running' }, 409);
    // An open export holds a read snapshot: the wipe's checkpoint could not overwrite the deleted pages.
    if (deps.lock.openExports() > 0) return c.json({ error: 'export_running' }, 409);
    const release = deps.lock.tryAcquire('wipe');
    if (release === null) return c.json({ error: 'maintenance_running' }, 409);
    // A worker process (process role `worker`) may have claimed a job between the check above and the lock; once the
    // lock is held it claims nothing more, so this second look is final. In one process it never finds anything new.
    if (handle.sqlite.prepare(`SELECT 1 FROM sync_job WHERE state IN (${placeholders}) LIMIT 1`).get(...WIPE_BLOCKING_JOB_STATES) !== undefined) {
      release();
      return c.json({ error: 'sync_running' }, 409);
    }
    let tablesCleared: number;
    let complete = true;
    try {
      tablesCleared = deleteEverything(handle, { scope, ...(deps.auditTombstone !== undefined ? { auditTombstone: deps.auditTombstone } : {}) }).tablesCleared;
    } catch (err) {
      // The rows (and the admin) are gone, so the instance must still return to setup; only the erase is unfinished.
      if (!(err instanceof WipeIncompleteError)) throw err;
      tablesCleared = err.tablesCleared;
      complete = false;
    } finally {
      release();
    }
    deps.onWiped?.();
    const backupsRemainAfterData = deps.backupDir !== null && listBackups(deps.backupDir).length > 0;
    if (scope === 'data') {
      // The accounts stay: nobody is signed out and the instance does not return to setup.
      if (!complete) {
        logger.error({ event: 'data.delete_incomplete', tablesCleared, backupsRemain: backupsRemainAfterData }, 'synced data deleted, but another connection kept the database file from being rewritten; restart the server to finish erasing');
        return c.json({ error: 'wipe_incomplete', backupsRemain: backupsRemainAfterData }, 500);
      }
      logger.warn({ event: 'data.deleted_data', tablesCleared, backupsRemain: backupsRemainAfterData }, 'synced data deleted; accounts and settings were kept');
      return c.json({ status: 'deleted', scope, backupsRemain: backupsRemainAfterData });
    }
    const expiresAt = deps.setupToken.issue();
    logger.warn(
      { event: 'setup.token_issued', path: deps.setupToken.path, expiresAt: expiresAt.toISOString() },
      'all data deleted: a new one-time setup token was written to the setup-token file in the data directory',
    );
    for (const name of deps.authCookieNames) expireCookie(c, name, deps.secureCookies);
    const backupsRemain = deps.backupDir !== null && listBackups(deps.backupDir).length > 0;
    if (!complete) {
      logger.error(
        { event: 'data.delete_incomplete', tablesCleared, backupsRemain },
        'every table was emptied, but another connection kept the database file from being rewritten; restart the server to finish erasing',
      );
      return c.json({ error: 'wipe_incomplete', backupsRemain }, 500);
    }
    logger.warn({ event: 'data.deleted_everything', tablesCleared, backupsRemain }, 'every table was emptied; the key file was kept');
    return c.json({ status: 'deleted', backupsRemain });
  });

  return r;
}
