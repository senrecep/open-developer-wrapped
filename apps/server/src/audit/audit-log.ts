// The audit log (plan §11): one append-only row per security-relevant action. Fail-closed: `begin` writes a
// `started` row before the action runs and throws AuditUnavailableError when it cannot, so the caller answers 503
// and does nothing; `finish` records the outcome afterwards and never throws (the action already happened).
import { createHmac, randomBytes } from 'node:crypto';
import {
  anonymiseAuditAccounts,
  finishAuditEvent,
  insertAuditEvent,
  listAuditEvents,
  newId,
  type AuditEventRow,
  type AuditOutcome,
  type DatabaseHandle,
  type ListAuditEventsQuery,
} from '@odw/db';
import type { Context, MiddlewareHandler } from 'hono';
import { isSqliteBusy } from '../db-busy.js';
import type { Logger } from '../logger.js';
import { auditDetailJson, auditTargetId, type AuditAction, type AuditTargetKind } from './actions.js';
import { currentAuditContext, type AuditActor } from './context.js';

/** The audit row could not be written: the action must not run. Answered as 503 `audit_unavailable`. */
export class AuditUnavailableError extends Error {
  constructor() {
    super('audit log unavailable');
    this.name = 'AuditUnavailableError';
  }
}

/** Seconds a client waits before retrying after `audit_unavailable`. */
export const AUDIT_RETRY_AFTER_S = 2;

/** The 503 answer when the audit row could not be written. */
export function auditUnavailableResponse(c: Context): Response {
  c.header('Retry-After', String(AUDIT_RETRY_AFTER_S));
  return c.json({ error: 'audit_unavailable' }, 503);
}

/** Keyed, non-reversible hashes: client addresses (`ip_hash`) and erased account ids (tombstones). */
export interface AuditKeys {
  ipHash(ip: string): string;
  tombstone(accountId: string): string;
}

const HASH_HEX_LENGTH = 32;

/** HMAC-SHA256 keys, truncated to 128 bits of hex. Production derives both from the master key (bootstrap.ts). */
export function hmacAuditKeys(ipKey: Buffer, tombstoneKey: Buffer): AuditKeys {
  const mac = (key: Buffer, value: string) => createHmac('sha256', key).update(value, 'utf8').digest('hex').slice(0, HASH_HEX_LENGTH);
  return { ipHash: (ip) => mac(ipKey, ip), tombstone: (id) => mac(tombstoneKey, id) };
}

/** Random keys for tests and for code paths that store no address: hashes are not comparable across restarts. */
export function ephemeralAuditKeys(): AuditKeys {
  return hmacAuditKeys(randomBytes(32), randomBytes(32));
}

export type AuditFinalOutcome = Exclude<AuditOutcome, 'started'>;

export interface AuditBegin {
  action: AuditAction;
  target?: { kind: AuditTargetKind; id?: string | null | undefined };
  /** Filtered through the action's allow-list (actions.ts); other keys are dropped. */
  detail?: Readonly<Record<string, unknown>>;
}

export interface AuditEntry {
  readonly id: string;
  /** Records the outcome. `fill` names the actor or target when the action discovered them (a login). Never throws. */
  finish(outcome: AuditFinalOutcome, fill?: { actor?: AuditActor | null; targetId?: string | null }): void;
}

export interface AuditLog {
  /**
   * False with ODW_AUDIT=off (the self-host default): `begin` writes nothing and never throws, so every audited action
   * runs as in v1.2.5, and `GET /api/owner/audit` is not served. Erasure (`anonymiseAccount`) still works on rows a
   * previous run with the log on left behind.
   */
  readonly enabled: boolean;
  /**
   * Writes the `started` row. Throws AuditUnavailableError when it cannot be written, or the SQLITE_BUSY error itself
   * when another process holds the write lock.
   */
  begin(input: AuditBegin): AuditEntry;
  /** Replaces one account's id (or every account's, `null`) with its tombstone on every row. */
  anonymiseAccount(userId: string | null): number;
  /** The tombstone of an account id (for "Delete everything", which anonymises inside its own transaction). */
  tombstone(accountId: string): string;
  list(query: ListAuditEventsQuery): AuditEventRow[];
}

export interface AuditLogDeps {
  sqlite: DatabaseHandle['sqlite'];
  logger: Logger;
  now?: () => Date;
  /** ODW_AUDIT: false makes `begin` a no-op (see {@link AuditLog.enabled}). Default true. */
  enabled?: boolean;
  /** ODW_AUDIT_RAW_IP: also keep the raw client address (audit_ip_raw, purged after 30 days). Default false. */
  rawIp?: boolean;
  keys?: AuditKeys;
}

/** What `begin` returns with the audit log off: nothing was written, so there is nothing to finish. */
const DISABLED_ENTRY: AuditEntry = { id: '', finish: () => undefined };

export function createAuditLog(deps: AuditLogDeps): AuditLog {
  const now = deps.now ?? (() => new Date());
  const keys = deps.keys ?? ephemeralAuditKeys();
  const rawIp = deps.rawIp === true;
  const enabled = deps.enabled !== false;
  const { sqlite, logger } = deps;

  return {
    enabled,
    begin(input) {
      if (!enabled) return DISABLED_ENTRY;
      const ctx = currentAuditContext();
      const id = newId();
      const ip = ctx?.ip;
      try {
        insertAuditEvent(sqlite, {
          id,
          ts: now().toISOString(),
          actorKind: ctx === undefined ? 'system' : (ctx.actor?.kind ?? 'anonymous'),
          actorId: ctx?.actor?.id ?? null,
          action: input.action,
          targetKind: input.target?.kind ?? null,
          targetId: auditTargetId(input.target?.id),
          outcome: 'started',
          finishedAt: null,
          requestId: ctx?.requestId ?? null,
          ipHash: ip === undefined ? null : keys.ipHash(ip),
          userAgentClass: ctx?.userAgentClass ?? 'unknown',
          detailJson: auditDetailJson(input.action, input.detail),
          rawIp: rawIp && ip !== undefined ? ip : null,
        });
      } catch (err) {
        // A busy database keeps its own answer (503 `busy` with role web, like any other write); the action still
        // does not run.
        if (isSqliteBusy(err)) throw err;
        logger.error({ event: 'audit.unavailable', action: input.action, err }, 'audit row could not be written; the action was refused');
        throw new AuditUnavailableError();
      }
      return {
        id,
        finish(outcome, fill) {
          try {
            const done = finishAuditEvent(sqlite, id, {
              outcome,
              finishedAt: now().toISOString(),
              ...(fill?.actor !== undefined ? { actor: fill.actor } : {}),
              ...(fill?.targetId !== undefined ? { targetId: auditTargetId(fill.targetId) } : {}),
            });
            if (!done) logger.warn({ event: 'audit.finish_missed', action: input.action }, 'audit row was already final or missing');
          } catch (err) {
            logger.error({ event: 'audit.finish_failed', action: input.action, err }, 'audit outcome could not be recorded');
          }
        },
      };
    },
    anonymiseAccount: (userId) => anonymiseAuditAccounts(sqlite, userId, keys.tombstone),
    tombstone: (accountId) => keys.tombstone(accountId),
    list: (query) => listAuditEvents(sqlite, query),
  };
}

/** 2xx/3xx: ok; 4xx: denied; 5xx: error. */
export function outcomeForStatus(status: number): AuditFinalOutcome {
  if (status >= 500) return 'error';
  return status >= 400 ? 'denied' : 'ok';
}

/**
 * Route middleware: begins the audit row before the handler runs (503 `audit_unavailable`, handler not run, when it
 * cannot be written) and finishes it with the response status, or `error` when the handler threw.
 */
export function auditRoute(audit: AuditLog, input: AuditBegin | ((c: Context) => AuditBegin)): MiddlewareHandler {
  return async (c, next) => {
    let entry: AuditEntry;
    try {
      entry = audit.begin(typeof input === 'function' ? input(c) : input);
    } catch (err) {
      if (err instanceof AuditUnavailableError) return auditUnavailableResponse(c);
      throw err;
    }
    try {
      await next();
    } catch (err) {
      entry.finish('error');
      throw err;
    }
    // Hono turns a handler's exception into the error handler's response and sets `c.error`.
    entry.finish(c.error !== undefined ? 'error' : outcomeForStatus(c.res.status));
    return undefined;
  };
}

/**
 * Inline form of {@link auditRoute}: begins the row (503 `audit_unavailable` without running `run` when it cannot be
 * written), runs `run`, and finishes with its response status. `fill` reads the actor or target from the response.
 */
export async function audited(
  c: Context,
  audit: AuditLog,
  input: AuditBegin,
  run: () => Promise<Response>,
  fill?: (res: Response) => Promise<{ actor?: AuditActor | null; targetId?: string | null } | undefined>,
): Promise<Response> {
  let entry: AuditEntry;
  try {
    entry = audit.begin(input);
  } catch (err) {
    if (err instanceof AuditUnavailableError) return auditUnavailableResponse(c);
    throw err;
  }
  let res: Response;
  try {
    res = await run();
  } catch (err) {
    entry.finish('error');
    throw err;
  }
  let filled: { actor?: AuditActor | null; targetId?: string | null } | undefined;
  try {
    filled = fill !== undefined && res.ok ? await fill(res) : undefined;
  } catch {
    filled = undefined;
  }
  entry.finish(outcomeForStatus(res.status), filled);
  return res;
}
