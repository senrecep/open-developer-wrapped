// Public users' claimed lookup reports (P2): the claim on their own lookup subject, the durable per-year copies of the
// allow-listed lookup view model, their publication slugs, and the self opt-out from the public lookup. Every
// statement that reads or changes a user's rows is keyed by that user's id; the caller derives the subject (external
// id) from the user's own sign-in account row, never from a request.
import type Database from 'better-sqlite3';
import type { LookupSubjectKey } from './lookup.js';
import type { ClaimReportSource } from './schema.js';

export interface ClaimSubject extends LookupSubjectKey {
  externalId: string;
}

export interface ClaimRow extends ClaimSubject {
  userId: string;
  login: string;
  createdAt: string;
}

export interface ClaimReportRow {
  year: number;
  source: ClaimReportSource;
  payloadJson: string;
  etag: string;
  fetchedAt: string;
  slug: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

export type ClaimResult =
  | { kind: 'claimed'; claim: ClaimRow; copied: number }
  /** Nothing to claim: no cached lookup report of this subject and no earlier claim. */
  | { kind: 'no_report' }
  /** The subject is claimed by another user (defensive: one sign-in account belongs to one user). */
  | { kind: 'taken' }
  /** The user already claimed a different subject. */
  | { kind: 'other_subject' };

export type SelfUnblockResult = 'unblocked' | 'not_blocked' | 'not_self';

export interface ClaimStore {
  get(userId: string): ClaimRow | null;
  /** Claims `subject` for `userId` and copies every cached lookup report of it (all years) into the claim. */
  claim(userId: string, subject: ClaimSubject, now: string): ClaimResult;
  /** Deletes the claim, its reports and their publications; false when there was none. */
  unclaim(userId: string): boolean;
  reports(userId: string): ClaimReportRow[];
  report(userId: string, year: number): ClaimReportRow | null;
  /**
   * Stores a report fetched with the user's own token (the claim must exist); updates the claim's login. The copy it
   * replaces is unpublished in the same transaction: own-token data is never published (see {@link publish}).
   */
  putOwnReport(userId: string, row: { year: number; login: string; payloadJson: string; etag: string; fetchedAt: string }, now: string): boolean;
  /**
   * Stores a report of an own-token-only lane (P4, Bitbucket: no public lookup, so nothing to claim from a cache):
   * claims `subject` for `userId` when the user has no claim yet, then stores the report like {@link putOwnReport}, in
   * one transaction. `other_subject`: the user's claim is another subject; `taken`: another user claimed `subject`.
   * The report is read long before it is stored, so the same transaction checks again what may have changed meanwhile:
   * `subject_blocked` when `subject` is now under an operator or subject-request block, `unclaimed` when the user (or
   * their claim, if `hadClaim` says they held one when the read began) is gone, `unlinked` when the user's sign-in
   * account of `subject` is no longer linked. Nothing is stored then.
   */
  putOwnLaneReport(
    userId: string,
    subject: ClaimSubject,
    row: { year: number; login: string; payloadJson: string; etag: string; fetchedAt: string },
    now: string,
    hadClaim: boolean,
  ): 'stored' | 'taken' | 'other_subject' | 'subject_blocked' | 'unclaimed' | 'unlinked';
  /**
   * Publishes the user's report for `year` under `slug` (kept when already published). Only a copy of the public lookup
   * (`source = 'lookup'`) can be published: a copy fetched with the user's own token may hold activity GitHub does not
   * show the public, which has not been measured (docs/spikes/OQ-GH1.md). `subject_blocked`: the account is under an
   * operator or subject-request block.
   */
  publish(userId: string, year: number, slug: string, now: string): { slug: string } | 'not_found' | 'own_token' | 'subject_blocked';
  /** Unpublishes; false when the report was not published. */
  unpublish(userId: string, year: number, now: string): boolean;
  /**
   * The published report behind `slug`, or null. Null as well for a copy that is not of the public lookup, and while
   * the claimed account is under an operator or subject-request block (an operator takedown; a `self` block keeps it).
   */
  published(slug: string): { payloadJson: string; etag: string } | null;
  /** The block on `subject`: null, `self` (lifted by the account holder) or `other` (operator or subject request). */
  blockState(subject: ClaimSubject): 'self' | 'other' | null;
  /** Lifts a block only when its reason is `self`. */
  selfUnblock(subject: ClaimSubject): SelfUnblockResult;
  /** True while the user's claimed account is under an operator or subject-request block. */
  claimBlocked(userId: string): boolean;
}

const REPORT_COLUMNS = `year, source, payload_json AS payloadJson, etag, fetched_at AS fetchedAt, slug, published_at AS publishedAt,
  updated_at AS updatedAt`;

export function createClaimStore(sqlite: Database.Database): ClaimStore {
  const getClaim = sqlite.prepare(
    `SELECT user_id AS userId, provider, instance, external_id AS externalId, login, created_at AS createdAt FROM lookup_claim WHERE user_id = ?`,
  );
  const subjectOwner = sqlite.prepare('SELECT user_id AS userId FROM lookup_claim WHERE provider = ? AND instance = ? AND external_id = ?');
  const snapshots = sqlite.prepare(
    `SELECT year, login, payload_json AS payloadJson, etag, fetched_at AS fetchedAt FROM lookup_snapshot
      WHERE provider = ? AND instance = ? AND external_id = ? AND scope = 'aggregate' ORDER BY fetched_at`,
  );
  const insertClaim = sqlite.prepare(
    'INSERT INTO lookup_claim (user_id, provider, instance, external_id, login, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const setLogin = sqlite.prepare('UPDATE lookup_claim SET login = ? WHERE user_id = ?');
  // A cached copy never replaces a newer one (a report the user fetched with their own token included).
  const upsertReport = sqlite.prepare(
    `INSERT INTO lookup_claim_report (user_id, year, source, payload_json, etag, fetched_at, updated_at)
     VALUES (@userId, @year, @source, @payloadJson, @etag, @fetchedAt, @now)
     ON CONFLICT (user_id, year) DO UPDATE SET source = excluded.source, payload_json = excluded.payload_json,
       etag = excluded.etag, fetched_at = excluded.fetched_at, updated_at = excluded.updated_at
     WHERE excluded.fetched_at > lookup_claim_report.fetched_at`,
  );
  const deleteClaim = sqlite.prepare('DELETE FROM lookup_claim WHERE user_id = ?');
  const listReports = sqlite.prepare(`SELECT ${REPORT_COLUMNS} FROM lookup_claim_report WHERE user_id = ? ORDER BY year DESC`);
  const getReport = sqlite.prepare(`SELECT ${REPORT_COLUMNS} FROM lookup_claim_report WHERE user_id = ? AND year = ?`);
  const setSlug = sqlite.prepare(
    `UPDATE lookup_claim_report SET slug = ?, published_at = ?, updated_at = ? WHERE user_id = ? AND year = ? AND slug IS NULL`,
  );
  const clearSlug = sqlite.prepare(
    `UPDATE lookup_claim_report SET slug = NULL, published_at = NULL, updated_at = ? WHERE user_id = ? AND year = ? AND slug IS NOT NULL`,
  );
  const unpublishOwn = sqlite.prepare(
    `UPDATE lookup_claim_report SET slug = NULL, published_at = NULL, updated_at = ? WHERE user_id = ? AND year = ? AND source <> 'lookup' AND slug IS NOT NULL`,
  );
  // No page while the claimed account is under a block other than the holder's own opt-out (operator takedown).
  const otherBlock = `EXISTS (SELECT 1 FROM lookup_block b WHERE b.provider = c.provider AND b.instance = c.instance
    AND b.external_id = c.external_id AND b.reason <> 'self')`;
  const bySlug = sqlite.prepare(
    `SELECT r.payload_json AS payloadJson, r.etag FROM lookup_claim_report r JOIN lookup_claim c ON c.user_id = r.user_id
      WHERE r.slug = ? AND r.published_at IS NOT NULL AND r.source = 'lookup' AND NOT ${otherBlock}`,
  );
  const claimBlocked = sqlite.prepare(`SELECT 1 FROM lookup_claim c WHERE c.user_id = ? AND ${otherBlock}`);
  const blockReason = sqlite.prepare('SELECT reason FROM lookup_block WHERE provider = ? AND instance = ? AND external_id = ?');
  const userExists = sqlite.prepare('SELECT 1 FROM "user" WHERE id = ?');
  const linkedAccount = sqlite.prepare('SELECT 1 FROM account WHERE user_id = ? AND provider_id = ? AND account_id = ?');
  const deleteSelfBlock = sqlite.prepare(`DELETE FROM lookup_block WHERE provider = ? AND instance = ? AND external_id = ? AND reason = 'self'`);

  const get = (userId: string): ClaimRow | null => (getClaim.get(userId) as ClaimRow | undefined) ?? null;

  return {
    get,
    claim: (userId, subject, now) =>
      sqlite
        .transaction((): ClaimResult => {
          const existing = get(userId);
          if (existing !== null && (existing.provider !== subject.provider || existing.instance !== subject.instance || existing.externalId !== subject.externalId)) {
            return { kind: 'other_subject' };
          }
          const owner = subjectOwner.get(subject.provider, subject.instance, subject.externalId) as { userId: string } | undefined;
          if (owner !== undefined && owner.userId !== userId) return { kind: 'taken' };
          const rows = snapshots.all(subject.provider, subject.instance, subject.externalId) as {
            year: number;
            login: string;
            payloadJson: string;
            etag: string;
            fetchedAt: string;
          }[];
          if (existing === null && rows.length === 0) return { kind: 'no_report' };
          if (existing === null) insertClaim.run(userId, subject.provider, subject.instance, subject.externalId, rows[rows.length - 1]!.login, now);
          else if (rows.length > 0) setLogin.run(rows[rows.length - 1]!.login, userId);
          let copied = 0;
          for (const r of rows) {
            copied += upsertReport.run({ userId, year: r.year, source: 'lookup', payloadJson: r.payloadJson, etag: r.etag, fetchedAt: r.fetchedAt, now }).changes;
          }
          return { kind: 'claimed', claim: get(userId)!, copied };
        })
        .immediate(),
    unclaim: (userId) => deleteClaim.run(userId).changes > 0,
    reports: (userId) => listReports.all(userId) as ClaimReportRow[],
    report: (userId, year) => (getReport.get(userId, year) as ClaimReportRow | undefined) ?? null,
    putOwnReport: (userId, row, now) =>
      sqlite
        .transaction(() => {
          if (get(userId) === null) return false;
          setLogin.run(row.login, userId);
          upsertReport.run({ userId, year: row.year, source: 'own_token', payloadJson: row.payloadJson, etag: row.etag, fetchedAt: row.fetchedAt, now });
          unpublishOwn.run(now, userId, row.year);
          return true;
        })
        .immediate(),
    putOwnLaneReport: (userId, subject, row, now, hadClaim) =>
      sqlite
        .transaction(() => {
          const block = blockReason.get(subject.provider, subject.instance, subject.externalId) as { reason: string } | undefined;
          if (block !== undefined && block.reason !== 'self') return 'subject_blocked' as const;
          const existing = get(userId);
          if (userExists.get(userId) === undefined || (hadClaim && existing === null)) return 'unclaimed' as const;
          if (existing !== null && (existing.provider !== subject.provider || existing.instance !== subject.instance || existing.externalId !== subject.externalId)) {
            return 'other_subject' as const;
          }
          const owner = subjectOwner.get(subject.provider, subject.instance, subject.externalId) as { userId: string } | undefined;
          if (owner !== undefined && owner.userId !== userId) return 'taken' as const;
          // The sign-in account the report was read with was unlinked during the read: nothing is stored.
          if (linkedAccount.get(userId, subject.provider, subject.externalId) === undefined) return 'unlinked' as const;
          if (existing === null) insertClaim.run(userId, subject.provider, subject.instance, subject.externalId, row.login, now);
          else setLogin.run(row.login, userId);
          upsertReport.run({ userId, year: row.year, source: 'own_token', payloadJson: row.payloadJson, etag: row.etag, fetchedAt: row.fetchedAt, now });
          unpublishOwn.run(now, userId, row.year);
          return 'stored' as const;
        })
        .immediate(),
    publish: (userId, year, slug, now) =>
      sqlite
        .transaction(() => {
          const r = getReport.get(userId, year) as ClaimReportRow | undefined;
          if (r === undefined) return 'not_found' as const;
          if (r.source !== 'lookup') return 'own_token' as const;
          if (claimBlocked.get(userId) !== undefined) return 'subject_blocked' as const;
          if (r.slug !== null) return { slug: r.slug };
          setSlug.run(slug, now, now, userId, year);
          return { slug };
        })
        .immediate(),
    unpublish: (userId, year, now) => clearSlug.run(now, userId, year).changes > 0,
    published: (slug) => (bySlug.get(slug) as { payloadJson: string; etag: string } | undefined) ?? null,
    blockState: (s) => {
      const r = blockReason.get(s.provider, s.instance, s.externalId) as { reason: string } | undefined;
      return r === undefined ? null : r.reason === 'self' ? 'self' : 'other';
    },
    selfUnblock: (s) => {
      const r = blockReason.get(s.provider, s.instance, s.externalId) as { reason: string } | undefined;
      if (r === undefined) return 'not_blocked';
      if (r.reason !== 'self') return 'not_self';
      deleteSelfBlock.run(s.provider, s.instance, s.externalId);
      return 'unblocked';
    },
    claimBlocked: (userId) => claimBlocked.get(userId) !== undefined,
  };
}
