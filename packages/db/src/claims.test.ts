// Claim store (P2): claims are keyed by user, never move between users, survive the lookup cache's pruning, and are
// deleted with the user; a self opt-out survives the user's deletion and only a `self` block can be lifted by them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createClaimStore } from './claims.js';
import { openDatabase, runMigrations, type DatabaseHandle } from './database.js';
import { createLookupStore, type LookupSnapshotRow } from './lookup.js';
import { deleteUserAccount } from './wipe.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function fresh(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'odw-claims-'));
  const handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => handle.close());
  for (const id of ['user-a', 'user-b']) {
    handle.sqlite.prepare(`INSERT INTO "user" (id, name, email, role) VALUES (?, ?, ?, 'user')`).run(id, id, `${id}@example.test`);
  }
  return handle;
}

const KEY = { provider: 'example', instance: 'https://api.example.test' };
const A = { ...KEY, externalId: '583231' };
const B = { ...KEY, externalId: '9919' };
const T0 = '2026-06-01T00:00:00.000Z';
const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();
const SLUG = 'AAAAAAAAAAAAAAAAAAAAAA';
/** Links a sign-in account of `externalId` (provider KEY) to `userId`, as an own-token-only lane's sign-in does. */
function link(h: DatabaseHandle, userId: string, externalId: string): void {
  h.sqlite
    .prepare('INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)')
    .run(`acct-${userId}-${externalId}`, externalId, KEY.provider, userId);
}

function snapshot(over: Partial<LookupSnapshotRow> = {}): LookupSnapshotRow {
  return {
    ...A,
    year: 2026,
    scope: 'aggregate',
    login: 'octocat',
    schemaVersion: 1,
    payloadJson: '{"v":1}',
    etag: '"abc"',
    fetchedAt: T0,
    freshUntil: at(6 * 3600_000),
    staleUntil: at(24 * 3600_000),
    ...over,
  };
}

describe('claim store', () => {
  it('claims only with a cached report, copies every year, and keeps the copies after the cache is pruned', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    const claims = createClaimStore(h.sqlite);
    expect(claims.claim('user-a', A, T0)).toEqual({ kind: 'no_report' });
    lookup.putSnapshot(snapshot());
    lookup.putSnapshot(snapshot({ year: 2025, payloadJson: '{"v":2025}' }));
    const r = claims.claim('user-a', A, T0);
    expect(r).toMatchObject({ kind: 'claimed', copied: 2, claim: { userId: 'user-a', externalId: A.externalId, login: 'octocat' } });
    lookup.prune(at(40 * 86400_000));
    expect(h.sqlite.prepare('SELECT count(*) AS n FROM lookup_snapshot').get()).toEqual({ n: 0 });
    expect(claims.reports('user-a').map((x) => [x.year, x.source, x.slug])).toEqual([
      [2026, 'lookup', null],
      [2025, 'lookup', null],
    ]);
  });

  it('never moves a claim to another user and refuses a second subject', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    const claims = createClaimStore(h.sqlite);
    lookup.putSnapshot(snapshot());
    lookup.putSnapshot(snapshot({ externalId: B.externalId, login: 'example-org' }));
    expect(claims.claim('user-a', A, T0).kind).toBe('claimed');
    expect(claims.claim('user-b', A, T0)).toEqual({ kind: 'taken' });
    expect(claims.claim('user-a', B, T0)).toEqual({ kind: 'other_subject' });
    expect(claims.reports('user-b')).toEqual([]);
    expect(claims.get('user-b')).toBeNull();
  });

  it('publishes per user and year, keeps the slug while published, and unpublishes at once', () => {
    const h = fresh();
    createLookupStore(h.sqlite).putSnapshot(snapshot());
    const claims = createClaimStore(h.sqlite);
    claims.claim('user-a', A, T0);
    expect(claims.publish('user-b', 2026, SLUG, T0)).toBe('not_found');
    expect(claims.publish('user-a', 2024, SLUG, T0)).toBe('not_found');
    expect(claims.publish('user-a', 2026, SLUG, T0)).toEqual({ slug: SLUG });
    expect(claims.publish('user-a', 2026, 'BBBBBBBBBBBBBBBBBBBBBB', T0)).toEqual({ slug: SLUG });
    expect(claims.published(SLUG)).toEqual({ payloadJson: '{"v":1}', etag: '"abc"' });
    expect(claims.unpublish('user-b', 2026, T0)).toBe(false);
    expect(claims.unpublish('user-a', 2026, T0)).toBe(true);
    expect(claims.published(SLUG)).toBeNull();
  });

  it('a report fetched with the own token is not replaced by an older cached copy', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    lookup.putSnapshot(snapshot());
    const claims = createClaimStore(h.sqlite);
    claims.claim('user-a', A, T0);
    expect(claims.putOwnReport('user-b', { year: 2026, login: 'x', payloadJson: '{}', etag: '"z"', fetchedAt: at(1000) }, at(1000))).toBe(false);
    expect(claims.putOwnReport('user-a', { year: 2026, login: 'octocat', payloadJson: '{"own":1}', etag: '"own"', fetchedAt: at(1000) }, at(1000))).toBe(true);
    claims.claim('user-a', A, at(2000));
    expect(claims.report('user-a', 2026)).toMatchObject({ source: 'own_token', payloadJson: '{"own":1}' });
  });

  it('an own-token refresh unpublishes the page, and an own-token copy can never be published', () => {
    const h = fresh();
    createLookupStore(h.sqlite).putSnapshot(snapshot());
    const claims = createClaimStore(h.sqlite);
    claims.claim('user-a', A, T0);
    expect(claims.publish('user-a', 2026, SLUG, T0)).toEqual({ slug: SLUG });
    expect(claims.published(SLUG)).toEqual({ payloadJson: '{"v":1}', etag: '"abc"' });
    // The own-token answer differs from the public one: it must never reach the published page.
    claims.putOwnReport('user-a', { year: 2026, login: 'octocat', payloadJson: '{"own":1}', etag: '"own"', fetchedAt: at(1000) }, at(1000));
    expect(claims.published(SLUG)).toBeNull();
    expect(claims.report('user-a', 2026)).toMatchObject({ source: 'own_token', slug: null, publishedAt: null });
    expect(claims.publish('user-a', 2026, 'BBBBBBBBBBBBBBBBBBBBBB', at(2000))).toBe('own_token');
    expect(claims.report('user-a', 2026)).toMatchObject({ slug: null });
    // Even a slug written behind the store's back serves nothing for an own-token copy.
    h.sqlite.prepare(`UPDATE lookup_claim_report SET slug = ?, published_at = ? WHERE user_id = 'user-a'`).run(SLUG, T0);
    expect(claims.published(SLUG)).toBeNull();
  });

  it('an own-token-only lane claims its subject with the first report, never another user\'s, never a second subject', () => {
    const h = fresh();
    const claims = createClaimStore(h.sqlite);
    const U = { ...KEY, externalId: '{00000000-0000-4000-8000-000000000001}' };
    const row = { year: 2026, login: 'example-user', payloadJson: '{"own":1}', etag: '"o"', fetchedAt: T0 };
    link(h, 'user-a', U.externalId);
    expect(claims.putOwnLaneReport('user-a', U, row, T0, false)).toBe('stored');
    expect(claims.get('user-a')).toMatchObject({ externalId: U.externalId, login: 'example-user' });
    expect(claims.report('user-a', 2026)).toMatchObject({ source: 'own_token', payloadJson: '{"own":1}' });
    // A rename updates the login; the subject stays the UUID.
    expect(claims.putOwnLaneReport('user-a', U, { ...row, login: 'example-user-renamed', fetchedAt: at(1000) }, at(1000), true)).toBe('stored');
    expect(claims.get('user-a')?.login).toBe('example-user-renamed');
    // Another user can never hold the same subject; the first user can never switch subject.
    expect(claims.putOwnLaneReport('user-b', U, row, T0, false)).toBe('taken');
    expect(claims.get('user-b')).toBeNull();
    expect(claims.putOwnLaneReport('user-a', A, row, T0, true)).toBe('other_subject');
    // Never publishable.
    expect(claims.publish('user-a', 2026, SLUG, T0)).toBe('own_token');
    expect(claims.published(SLUG)).toBeNull();
  });

  it('an own-token-only lane report read while the user unclaimed, was blocked, was deleted or unlinked the account is not stored', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    const claims = createClaimStore(h.sqlite);
    const U = { ...KEY, externalId: '{00000000-0000-4000-8000-000000000001}' };
    const row = { year: 2026, login: 'example-user', payloadJson: '{"own":1}', etag: '"o"', fetchedAt: T0 };
    link(h, 'user-a', U.externalId);
    expect(claims.putOwnLaneReport('user-a', U, row, T0, false)).toBe('stored');
    // The claim was removed while the next read ran: the claim and the report are not created again.
    expect(claims.unclaim('user-a')).toBe(true);
    expect(claims.putOwnLaneReport('user-a', U, row, at(1000), true)).toBe('unclaimed');
    expect(claims.get('user-a')).toBeNull();
    expect(claims.reports('user-a')).toEqual([]);
    // An operator block placed while the read ran: nothing stored; the holder's own opt-out does not stop it.
    lookup.block(KEY, U.externalId, 'self', T0);
    expect(claims.putOwnLaneReport('user-a', U, row, at(2000), false)).toBe('stored');
    expect(lookup.block(KEY, U.externalId, 'operator', at(3000))).toBe(true);
    expect(claims.putOwnLaneReport('user-a', U, { ...row, year: 2025 }, at(4000), true)).toBe('subject_blocked');
    expect(claims.report('user-a', 2025)).toBeNull();
    // A user deleted while the read ran: nothing stored (and no foreign key failure).
    lookup.unblock(KEY, U.externalId);
    h.sqlite.prepare(`DELETE FROM "user" WHERE id = 'user-b'`).run();
    expect(claims.putOwnLaneReport('user-b', { ...U, externalId: '{00000000-0000-4000-8000-000000000002}' }, row, at(5000), false)).toBe('unclaimed');
    // The sign-in account was unlinked while the read ran: nothing stored, the claim and its other years stay as they were.
    const before = claims.reports('user-a');
    h.sqlite.prepare(`DELETE FROM account WHERE user_id = 'user-a'`).run();
    expect(claims.putOwnLaneReport('user-a', U, { ...row, year: 2024 }, at(6000), true)).toBe('unlinked');
    expect(claims.report('user-a', 2024)).toBeNull();
    expect(claims.reports('user-a')).toEqual(before);
  });

  it('an operator block takes the published page down and refuses a new publish; a self block keeps it', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    lookup.putSnapshot(snapshot());
    const claims = createClaimStore(h.sqlite);
    claims.claim('user-a', A, T0);
    claims.publish('user-a', 2026, SLUG, T0);
    // The holder's own opt-out keeps their page.
    lookup.block(KEY, A.externalId, 'self', T0);
    expect(claims.published(SLUG)).not.toBeNull();
    expect(claims.claimBlocked('user-a')).toBe(false);
    // An operator block (as `odw lookup block` writes it) replaces the self block: the holder cannot lift it.
    expect(lookup.block(KEY, A.externalId, 'operator', at(1000))).toBe(true);
    expect(claims.blockState(A)).toBe('other');
    expect(claims.selfUnblock(A)).toBe('not_self');
    expect(claims.published(SLUG)).toBeNull();
    expect(claims.claimBlocked('user-a')).toBe(true);
    expect(claims.publish('user-a', 2026, 'BBBBBBBBBBBBBBBBBBBBBB', at(2000))).toBe('subject_blocked');
    // A later self block never weakens it.
    expect(lookup.block(KEY, A.externalId, 'self', at(3000))).toBe(false);
    expect(claims.blockState(A)).toBe('other');
    // Lifted by the operator, the page is back under its slug.
    lookup.unblock(KEY, A.externalId);
    expect(claims.published(SLUG)).toEqual({ payloadJson: '{"v":1}', etag: '"abc"' });
  });

  it('deleting the user deletes the claim, its reports and publications, but keeps a self opt-out', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    lookup.putSnapshot(snapshot());
    const claims = createClaimStore(h.sqlite);
    claims.claim('user-a', A, T0);
    claims.publish('user-a', 2026, SLUG, T0);
    lookup.block(KEY, A.externalId, 'self', T0);
    expect(deleteUserAccount(h, 'user-a')).toBe(true);
    for (const t of ['lookup_claim', 'lookup_claim_report']) {
      expect(h.sqlite.prepare(`SELECT count(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    }
    expect(claims.published(SLUG)).toBeNull();
    expect(claims.blockState(A)).toBe('self');
  });

  it('lifts only a self block', () => {
    const h = fresh();
    const lookup = createLookupStore(h.sqlite);
    const claims = createClaimStore(h.sqlite);
    expect(claims.selfUnblock(A)).toBe('not_blocked');
    lookup.block(KEY, A.externalId, 'operator', T0);
    expect(claims.blockState(A)).toBe('other');
    expect(claims.selfUnblock(A)).toBe('not_self');
    expect(lookup.isBlocked(KEY, A.externalId)).toBe(true);
    lookup.unblock(KEY, A.externalId);
    lookup.block(KEY, A.externalId, 'self', T0);
    expect(claims.selfUnblock(A)).toBe('unblocked');
    expect(lookup.isBlocked(KEY, A.externalId)).toBe(false);
  });

  it('the rebuilt block table still refuses an unknown reason', () => {
    const h = fresh();
    expect(() =>
      h.sqlite.prepare('INSERT INTO lookup_block (provider, instance, external_id, reason, created_at) VALUES (?, ?, ?, ?, ?)').run('p', 'i', '1', 'other', T0),
    ).toThrow(/CHECK/);
  });
});
