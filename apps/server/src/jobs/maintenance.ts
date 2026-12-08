// Daily maintenance (report §11.6): VACUUM INTO backup with retention, pruning of finished sync jobs, expired
// sign-in/registration challenges and expired step-up tokens, a WAL checkpoint (finishes an erase a reader blocked), and a database size warning. Scheduled with croner like the sync scheduler; each run holds the MaintenanceLock so it never overlaps
// "Delete everything".
import { basename } from 'node:path';
import {
  backupTo,
  checkpointTruncate,
  pruneBackups,
  pruneExpiredStepUpTokens,
  pruneExpiredVerifications,
  pruneFinishedSyncJobs,
  walCheckpointStatus,
  type DatabaseHandle,
  type WalCheckpointStatus,
} from '@odw/db';
import type { RedactingLogger } from '@odw/provider-sdk';
import { Cron } from 'croner';
import type { MaintenanceLock } from './maintenance-lock.js';

export const DEFAULT_MAINTENANCE_CRON = '30 3 * * *';
export const DEFAULT_BACKUP_RETENTION_DAYS = 7;
export const DEFAULT_DB_SIZE_WARN_MB = 2048;
/** Finished (terminal) sync jobs older than this are deleted by the maintenance run. */
export const FINISHED_SYNC_JOB_RETENTION_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface MaintenanceOptions {
  cron: string;
  timezone?: string;
  handle: Pick<DatabaseHandle, 'sqlite'>;
  /** ODW_BACKUP_DIR; null skips the backup step. */
  backupDir: string | null;
  retentionDays: number;
  /** 0 disables the size warning. */
  sizeWarnMb: number;
  lock: MaintenanceLock;
  logger: RedactingLogger;
  now: () => Date;
}

export interface MaintenanceRunResult {
  skipped: boolean;
  backup: { file: string; bytes: number } | null;
  prunedBackups: string[];
  prunedSyncJobs: number;
  /** Expired passkey challenge rows (`verification`) deleted. */
  prunedVerifications: number;
  /** Expired step-up tokens (`step_up_token`) deleted; logged as `prunedStepUps` (the log redacts keys naming a token). */
  prunedStepUpTokens: number;
  /** `wal_checkpoint(TRUNCATE)` after the prunes; it also finishes an earlier delete whose checkpoint a reader blocked. */
  walCheckpoint: WalCheckpointStatus;
  dbBytes: number;
  sizeWarning: boolean;
}

export interface Maintenance {
  /** One maintenance run (the cron callback; exposed for tests and manual triggering). */
  run(): MaintenanceRunResult;
  /** Next planned run, or null after stop(). */
  nextRun(): Date | null;
  stop(): void;
}

/** Bytes used by the main database file (page_count x page_size); the WAL is checkpointed separately by SQLite. */
export function databaseBytes(handle: Pick<DatabaseHandle, 'sqlite'>): number {
  const pages = handle.sqlite.pragma('page_count', { simple: true }) as number;
  const size = handle.sqlite.pragma('page_size', { simple: true }) as number;
  return pages * size;
}

export function createMaintenance(o: MaintenanceOptions): Maintenance {
  function run(): MaintenanceRunResult {
    const result: MaintenanceRunResult = { skipped: false, backup: null, prunedBackups: [], prunedSyncJobs: 0, prunedVerifications: 0, prunedStepUpTokens: 0, walCheckpoint: 'done', dbBytes: 0, sizeWarning: false };
    const release = o.lock.tryAcquire('maintenance');
    if (release === null) {
      o.logger.info({ event: 'maintenance.skipped', reason: o.lock.holder() ?? 'locked' }, 'maintenance skipped: another maintenance task is running');
      return { ...result, skipped: true };
    }
    try {
      const now = o.now();
      if (o.backupDir !== null) {
        try {
          const b = backupTo(o.handle, o.backupDir, now);
          result.backup = { file: basename(b.path), bytes: b.bytes };
          o.logger.info({ event: 'backup.created', file: result.backup.file, bytes: b.bytes }, 'database backup written');
          result.prunedBackups = pruneBackups(o.backupDir, o.retentionDays, now);
          if (result.prunedBackups.length > 0) {
            o.logger.info({ event: 'backup.pruned', removed: result.prunedBackups.length, retentionDays: o.retentionDays }, 'old backups removed');
          }
        } catch (err) {
          o.logger.error({ event: 'backup.failed', err }, 'database backup failed');
        }
      }
      try {
        result.prunedSyncJobs = pruneFinishedSyncJobs(o.handle, new Date(now.getTime() - FINISHED_SYNC_JOB_RETENTION_DAYS * DAY_MS));
        if (result.prunedSyncJobs > 0) {
          o.logger.info({ event: 'maintenance.sync_jobs_pruned', count: result.prunedSyncJobs }, 'finished sync jobs pruned');
        }
      } catch (err) {
        o.logger.error({ event: 'maintenance.prune_failed', err }, 'pruning finished sync jobs failed');
      }
      try {
        result.prunedVerifications = pruneExpiredVerifications(o.handle, now);
        if (result.prunedVerifications > 0) {
          o.logger.info({ event: 'maintenance.verifications_pruned', count: result.prunedVerifications }, 'expired auth challenges pruned');
        }
      } catch (err) {
        o.logger.error({ event: 'maintenance.verification_prune_failed', err }, 'pruning expired auth challenges failed');
      }
      try {
        result.prunedStepUpTokens = pruneExpiredStepUpTokens(o.handle, now);
        if (result.prunedStepUpTokens > 0) {
          o.logger.info({ event: 'maintenance.step_up_tokens_pruned', count: result.prunedStepUpTokens }, 'expired step-up tokens pruned');
        }
      } catch (err) {
        o.logger.error({ event: 'maintenance.step_up_prune_failed', err }, 'pruning expired step-up tokens failed');
      }
      try {
        const checkpoint = checkpointTruncate(o.handle.sqlite);
        result.walCheckpoint = walCheckpointStatus(checkpoint);
        if (!checkpoint.ok) {
          const { busy, log, checkpointed, attempts } = checkpoint;
          o.logger.warn(
            { event: 'db.wal_checkpoint_pending', reason: 'maintenance', busy, log, checkpointed, attempts },
            'another database reader blocked the WAL checkpoint; it is retried on the next maintenance run or restart',
          );
        }
      } catch (err) {
        result.walCheckpoint = 'pending';
        o.logger.error({ event: 'maintenance.wal_checkpoint_failed', err }, 'WAL checkpoint failed');
      }
      result.dbBytes = databaseBytes(o.handle);
      if (o.sizeWarnMb > 0 && result.dbBytes > o.sizeWarnMb * 1024 * 1024) {
        result.sizeWarning = true;
        o.logger.warn({ event: 'db.size_warning', bytes: result.dbBytes, thresholdMb: o.sizeWarnMb }, 'the database is larger than ODW_DB_SIZE_WARN_MB');
      }
      o.logger.info({ event: 'maintenance.completed', backup: result.backup !== null, prunedSyncJobs: result.prunedSyncJobs, prunedVerifications: result.prunedVerifications, prunedStepUps: result.prunedStepUpTokens }, 'maintenance run finished');
      return result;
    } finally {
      release();
    }
  }

  const job = new Cron(
    o.cron,
    {
      protect: true,
      unref: true,
      catch: (err: unknown) => o.logger.error({ event: 'maintenance.run_failed', err }, 'maintenance run failed'),
      ...(o.timezone !== undefined ? { timezone: o.timezone } : {}),
    },
    () => {
      run();
    },
  );

  return {
    run,
    nextRun: () => job.nextRun(),
    stop: () => job.stop(),
  };
}
