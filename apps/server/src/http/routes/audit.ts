// `GET /api/owner/audit` (plan §11): the audit log, newest first, for the instance owner. Keyset-paginated with an
// opaque cursor; filters by action, outcome and a time range. Raw client addresses (ODW_AUDIT_RAW_IP) are never
// returned: only the keyed `ipHash`.
import { AUDIT_OUTCOMES, type AuditEventRow, type AuditOutcome } from '@odw/db';
import { Hono } from 'hono';
import { AUDIT_ACTIONS } from '../../audit/actions.js';
import type { AuditLog } from '../../audit/audit-log.js';
import type { ApiEnv } from '../env.js';

export const AUDIT_PAGE_DEFAULT = 50;
export const AUDIT_PAGE_MAX = 200;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ROW_ID = /^[0-9A-Z]{26}$/;

/** Normalises an ISO-8601 UTC instant to the stored form (millisecond precision); undefined when invalid. */
function instant(v: string): string | undefined {
  if (!INSTANT.test(v)) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function encodeCursor(row: Pick<AuditEventRow, 'ts' | 'id'>): string {
  return Buffer.from(`${row.ts}|${row.id}`, 'utf8').toString('base64url');
}

function decodeCursor(v: string): { ts: string; id: string } | undefined {
  const [ts, id, ...rest] = Buffer.from(v, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || ts === undefined || id === undefined || !ROW_ID.test(id)) return undefined;
  const normal = instant(ts);
  return normal === ts ? { ts, id } : undefined;
}

function detailOf(json: string | null): Record<string, unknown> | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function view(row: AuditEventRow) {
  return {
    id: row.id,
    ts: row.ts,
    actor: { kind: row.actorKind, id: row.actorId, tombstone: row.actorTombstone },
    action: row.action,
    target: row.targetKind === null ? null : { kind: row.targetKind, id: row.targetId, tombstone: row.targetTombstone },
    outcome: row.outcome,
    finishedAt: row.finishedAt,
    requestId: row.requestId,
    ipHash: row.ipHash,
    userAgentClass: row.userAgentClass,
    detail: detailOf(row.detailJson),
  };
}

export function auditRoutes(audit: AuditLog): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();

  r.get('/', (c) => {
    const q = (k: string) => c.req.query(k);
    const invalid: string[] = [];

    let limit = AUDIT_PAGE_DEFAULT;
    const rawLimit = q('limit');
    if (rawLimit !== undefined) {
      const n = /^\d{1,4}$/.test(rawLimit) ? Number(rawLimit) : NaN;
      if (Number.isInteger(n) && n >= 1 && n <= AUDIT_PAGE_MAX) limit = n;
      else invalid.push('limit');
    }
    const action = q('action');
    if (action !== undefined && !(AUDIT_ACTIONS as readonly string[]).includes(action)) invalid.push('action');
    const outcome = q('outcome');
    if (outcome !== undefined && !(AUDIT_OUTCOMES as readonly string[]).includes(outcome)) invalid.push('outcome');
    const rawFrom = q('from');
    const from = rawFrom === undefined ? undefined : instant(rawFrom);
    if (rawFrom !== undefined && from === undefined) invalid.push('from');
    const rawTo = q('to');
    const to = rawTo === undefined ? undefined : instant(rawTo);
    if (rawTo !== undefined && to === undefined) invalid.push('to');
    const rawCursor = q('cursor');
    const before = rawCursor === undefined ? undefined : decodeCursor(rawCursor);
    if (rawCursor !== undefined && before === undefined) invalid.push('cursor');
    if (invalid.length > 0) return c.json({ error: 'validation', fields: invalid }, 400);

    const rows = audit.list({
      limit: limit + 1,
      ...(action !== undefined ? { action } : {}),
      ...(outcome !== undefined ? { outcome: outcome as AuditOutcome } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(before !== undefined ? { before } : {}),
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return c.json({ events: page.map(view), nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null });
  });

  return r;
}
