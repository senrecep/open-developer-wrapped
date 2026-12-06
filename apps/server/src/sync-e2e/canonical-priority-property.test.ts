// Property: the stored canonical commit (activity date and stats) follows provider priority order (connection
// created_at, connection id, then repository id), whatever order observations were written in, and equals what the
// analytics `buildCanonical` derives from the same observations. Seeded permutations across 2-3 connections, written
// through the sync observation writer; a repair pass fixes rows written in write order and is idempotent. Deleting a
// connection's data rebuilds shared rows from the surviving observations in the same priority order.
// Synthetic data only.
import { buildCanonical } from '@odw/analytics';
import { disconnectConnection } from '@odw/db';
import type { ConnectionId, Sha } from '@odw/domain';
import { repairCanonicalCommits, Store, writeObservation, type Facet, type ObservationRow } from '@odw/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { seedConnection, seedRepo, seedSha, tempDatabase } from '../test-support/seed.js';
import { mulberry32 } from './fixtures/index.js';

const SEEDS = 40;
const CONNECTIONS = ['conn-a', 'conn-b', 'conn-c'] as const;
const KINDS = ['author', 'committer', 'unknown'] as const;
const LINE_REASONS = ['commit_not_found', 'access_lost', 'provider_does_not_support'] as const;

let open: ReturnType<typeof tempDatabase>[] = [];
afterEach(() => {
  for (const h of open) h.dispose();
  open = [];
});

type Rand = () => number;
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const instant = (r: Rand): string => new Date(Date.UTC(2026, 0, 1) + Math.floor(r() * 30) * 3_600_000).toISOString();

function shuffle<T>(r: Rand, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function dateFacet(r: Rand): Facet & { value: string | null } {
  return r() < 0.5 ? { status: 'available', reason: null, value: instant(r) } : { status: 'unavailable', reason: 'provider_does_not_support', value: null };
}

function linesFacet(r: Rand): ObservationRow['lines'] {
  const x = r();
  if (x < 0.4) return { status: 'available', reason: null, additions: Math.floor(r() * 3), deletions: Math.floor(r() * 3) };
  if (x < 0.7) return { status: 'unavailable', reason: pick(r, LINE_REASONS), additions: null, deletions: null };
  return { status: 'not_collected', reason: null, additions: null, deletions: null };
}

function filesFacet(r: Rand): ObservationRow['files'] {
  const x = r();
  if (x < 0.4) return { status: 'available', reason: null, changedFiles: Math.floor(r() * 3) };
  if (x < 0.7) return { status: 'unavailable', reason: pick(r, LINE_REASONS), changedFiles: null };
  return { status: 'not_collected', reason: null, changedFiles: null };
}

function observation(r: Rand, connectionId: string, repositoryId: string, sha: string, n: number): ObservationRow {
  return {
    id: `obs-${connectionId}-${repositoryId}-${n}`,
    connectionId,
    repositoryId,
    sha,
    authorName: 'Octocat',
    authorEmailNorm: 'octocat@example.com',
    authorUserId: null,
    authorLogin: null,
    authorDisplayName: null,
    authorIsBot: 0,
    committerUserId: null,
    committerEmailNorm: null,
    authorDate: dateFacet(r),
    authorDateRaw: null,
    committerDate: dateFacet(r),
    providerDate: instant(r),
    providerDateKind: pick(r, KINDS),
    parentShas: [],
    message: { mode: 'not_collected', text: null, len: 0, conventionalType: null },
    coAuthors: { status: 'not_collected', reason: null, json: null },
    lines: linesFacet(r),
    files: filesFacet(r),
    verification: { status: 'not_collected', reason: null, verified: null, verifiedReason: null },
    source: { stream: 'commits' },
    fetchedAt: '2026-02-01T00:00:00.000Z',
  };
}

interface CanonicalRow {
  sha: string;
  activity_at: string;
  activity_at_kind: string;
  stats_lines_status: string;
  stats_additions: number | null;
  stats_deletions: number | null;
  stats_files_status: string;
  stats_changed_files: number | null;
}

/** A world of 2-3 connections (some sharing created_at, so the id breaks the tie), each with 1-2 repositories. */
function world(seed: number) {
  const r = mulberry32(seed);
  const h = tempDatabase();
  open.push(h);
  const store = new Store(h.sqlite);
  const conns = CONNECTIONS.slice(0, 2 + Math.floor(r() * 2));
  const pairs: { connectionId: string; repositoryId: string }[] = [];
  for (const [i, c] of conns.entries()) {
    seedConnection(h, { id: c, login: `octocat-${i + 1}`, externalAccountId: `ext-${i + 1}` });
    const createdAt = new Date(Date.UTC(2026, 0, 1, Math.floor(r() * 2))).toISOString();
    h.sqlite.prepare('UPDATE provider_connection SET created_at = ? WHERE id = ?').run(createdAt, c);
    for (let k = 0; k < 1 + Math.floor(r() * 2); k++) {
      const repositoryId = `repo-${i + 1}-${k}`;
      seedRepo(h.db, { id: repositoryId, connectionId: c, name: `hello-${k}`, canonicalId: `c-hello-${k}`, externalId: `ext-hello-${k}` });
      pairs.push({ connectionId: c, repositoryId });
    }
  }
  const rows: ObservationRow[] = [];
  const shaCount = 1 + Math.floor(r() * 4);
  for (let s = 0; s < shaCount; s++) {
    const sha = seedSha(0xc0 + s);
    const holders = shuffle(r, pairs).slice(0, 1 + Math.floor(r() * pairs.length));
    for (const p of holders) rows.push(observation(r, p.connectionId, p.repositoryId, sha, s));
  }
  return { h, store, conns, rows: shuffle(r, rows) };
}

const canonicalRows = (h: ReturnType<typeof tempDatabase>): CanonicalRow[] =>
  h.sqlite
    .prepare(
      `SELECT sha, activity_at, activity_at_kind, stats_lines_status, stats_additions, stats_deletions, stats_files_status,
         stats_changed_files FROM canonical_commit ORDER BY sha`,
    )
    .all() as CanonicalRow[];

/** Every stored canonical column the rebuild and the repair write, reasons and the conflict flag included. */
const fullRows = (h: ReturnType<typeof tempDatabase>): unknown[] =>
  h.sqlite
    .prepare(
      `SELECT sha, activity_at, activity_at_kind, stats_lines_status, stats_lines_reason, stats_additions, stats_deletions,
         stats_files_status, stats_files_reason, stats_changed_files, stats_conflict FROM canonical_commit ORDER BY sha`,
    )
    .all();

/** The stored canonical rows equal analytics buildCanonical: activity always, stats wherever an observation has them. */
function expectMatchesAnalytics(h: ReturnType<typeof tempDatabase>, seed: number): void {
  const built = buildCanonical(loadAnalyticsInput(h.db), { dateBasis: 'author' }).commits;
  const stored = canonicalRows(h);
  expect(stored.length, `seed ${seed}`).toBe(built.size);
  for (const row of stored) {
    const c = built.get(row.sha as Sha);
    expect(c, `seed ${seed} ${row.sha}`).toBeDefined();
    if (c === undefined) continue;
    expect([row.activity_at, row.activity_at_kind], `seed ${seed} ${row.sha} activity`).toEqual([c.activityAt, c.activityAtKind]);
    const add = c.stats.additions;
    const del = c.stats.deletions;
    if (add.status === 'available' && del.status === 'available') {
      expect([row.stats_lines_status, row.stats_additions, row.stats_deletions], `seed ${seed} ${row.sha} lines`).toEqual(['available', add.value, del.value]);
    } else {
      expect(row.stats_lines_status, `seed ${seed} ${row.sha} lines`).not.toBe('available');
    }
    const files = c.stats.changedFiles;
    if (files.status === 'available') {
      expect([row.stats_files_status, row.stats_changed_files], `seed ${seed} ${row.sha} files`).toEqual(['available', files.value]);
    } else {
      expect(row.stats_files_status, `seed ${seed} ${row.sha} files`).not.toBe('available');
    }
  }
}

describe('canonical commit priority (property)', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('seed %i: write order never decides the canonical row', (seed) => {
    const { h, store, rows } = world(seed);
    store.tx(() => {
      for (const o of rows) writeObservation(store, o);
    });
    expectMatchesAnalytics(h, seed);

    // The same observations written in the reverse order end in the same canonical rows.
    const again = world(seed);
    again.store.tx(() => {
      for (const o of [...again.rows].reverse()) writeObservation(again.store, o);
    });
    expect(canonicalRows(again.h)).toEqual(canonicalRows(h));
  });

  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('seed %i: repair puts write-order rows back into priority order, idempotently', (seed) => {
    const { h, store, rows } = world(seed);
    store.tx(() => {
      for (const o of rows) writeObservation(store, o);
    });
    // What a write-order writer leaves: the last observation's provider date and no stats.
    for (const o of rows) {
      h.sqlite
        .prepare(
          `UPDATE canonical_commit SET activity_at = ?, activity_at_kind = ?, stats_lines_status = 'not_collected',
             stats_additions = NULL, stats_deletions = NULL, stats_files_status = 'not_collected', stats_changed_files = NULL
           WHERE sha = ?`,
        )
        .run(o.providerDate, o.providerDateKind, o.sha);
    }
    store.tx(() => repairCanonicalCommits(store));
    expectMatchesAnalytics(h, seed);
    const once = canonicalRows(h);
    store.tx(() => repairCanonicalCommits(store));
    expect(canonicalRows(h)).toEqual(once);
  });

  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('seed %i: deleting a connection rebuilds shared rows in priority order', (seed) => {
    const { h, store, conns, rows } = world(seed);
    store.tx(() => {
      for (const o of rows) writeObservation(store, o);
    });
    disconnectConnection(h.db, conns[seed % conns.length] as ConnectionId, 'delete_data');
    expectMatchesAnalytics(h, seed);
    // The next sync run's repair finds nothing to change: the rebuild already wrote the priority-order row.
    const rebuilt = fullRows(h);
    store.tx(() => repairCanonicalCommits(store));
    expect(fullRows(h), `seed ${seed}`).toEqual(rebuilt);
  });

  it('deleting the connection that held the only author date and stats leaves the survivor\'s values', () => {
    const h = tempDatabase();
    open.push(h);
    const store = new Store(h.sqlite);
    for (const [i, c] of ['conn-a', 'conn-b'].entries()) {
      seedConnection(h, { id: c, login: `octocat-${i + 1}`, externalAccountId: `ext-${i + 1}` });
      h.sqlite.prepare('UPDATE provider_connection SET created_at = ? WHERE id = ?').run(`2026-01-0${i + 1}T00:00:00.000Z`, c);
      seedRepo(h.db, { id: `repo-${i + 1}`, connectionId: c, name: 'hello', canonicalId: 'c-hello', externalId: 'ext-hello' });
    }
    const sha = seedSha(0xd0);
    const r = mulberry32(7);
    const a: ObservationRow = {
      ...observation(r, 'conn-a', 'repo-1', sha, 0),
      authorDate: { status: 'available', reason: null, value: '2026-01-03T10:00:00.000Z' },
      lines: { status: 'available', reason: null, additions: 5, deletions: 2 },
      files: { status: 'available', reason: null, changedFiles: 3 },
    };
    const b: ObservationRow = {
      ...observation(r, 'conn-b', 'repo-2', sha, 0),
      authorDate: { status: 'unavailable', reason: 'provider_does_not_support', value: null },
      committerDate: { status: 'available', reason: null, value: '2026-01-04T10:00:00.000Z' },
      providerDate: '2026-01-05T10:00:00.000Z',
      providerDateKind: 'committer',
      lines: { status: 'unavailable', reason: 'commit_not_found', additions: null, deletions: null },
      files: { status: 'not_collected', reason: null, changedFiles: null },
    };
    store.tx(() => {
      writeObservation(store, b);
      writeObservation(store, a);
    });
    expect(fullRows(h)).toEqual([
      expect.objectContaining({ activity_at: '2026-01-03T10:00:00.000Z', activity_at_kind: 'author', stats_lines_status: 'available', stats_additions: 5 }),
    ]);
    disconnectConnection(h.db, 'conn-a' as ConnectionId, 'delete_data');
    expect(fullRows(h)).toEqual([
      {
        sha,
        activity_at: '2026-01-05T10:00:00.000Z',
        activity_at_kind: 'committer',
        stats_lines_status: 'unavailable',
        stats_lines_reason: 'commit_not_found',
        stats_additions: null,
        stats_deletions: null,
        stats_files_status: 'not_collected',
        stats_files_reason: null,
        stats_changed_files: null,
        stats_conflict: 0,
      },
    ]);
    expectMatchesAnalytics(h, 0);
  });
});
