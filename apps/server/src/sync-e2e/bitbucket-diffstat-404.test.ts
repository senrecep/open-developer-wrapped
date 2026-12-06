// A per-commit diffstat that answers 404 (a rewritten or pruned commit in a readable repository) settles that commit's
// line and file stats as unavailable 'commit_not_found': later syncs never ask for it again, and its canonical stats
// never downgrade stats another connection holds. An observation left unavailable as 'access_lost' stays selectable
// and heals once the diffstat answers again. Synthetic data only.
import { setConnectionOptIn } from '@odw/db';
import type { ConnectionId } from '@odw/domain';
import { recomputeCanonicalStats, Store, writeObservation, type ObservationRow } from '@odw/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { seedConnection, seedRepo, seedSha, tempDatabase } from '../test-support/seed.js';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bbSha, bitbucketWorld } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

const GONE = bbSha(0x102);
const notFound = (): Response =>
  new Response(JSON.stringify({ type: 'error', error: { message: 'Commit not found' } }), { status: 404, headers: { 'content-type': 'application/json' } });

interface StatsRow {
  sha: string;
  ls: string;
  lr: string | null;
  fs: string;
  fr: string | null;
}

let open: E2eHarness[] = [];
let dbs: ReturnType<typeof tempDatabase>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  for (const d of dbs) d.dispose();
  open = [];
  dbs = [];
});

const observationStats = (h: E2eHarness): StatsRow[] =>
  h.handle.sqlite
    .prepare('SELECT sha, lines_status AS ls, lines_reason AS lr, files_status AS fs, files_reason AS fr FROM commit_observation ORDER BY sha')
    .all() as StatsRow[];
const canonicalStats = (sqlite: E2eHarness['handle']['sqlite'], sha: string) =>
  sqlite
    .prepare(
      `SELECT stats_lines_status AS ls, stats_lines_reason AS lr, stats_additions AS a, stats_deletions AS d,
         stats_files_status AS fs, stats_files_reason AS fr, stats_changed_files AS f, stats_conflict AS conflict
       FROM canonical_commit WHERE sha = ?`,
    )
    .get(sha);

async function connected(intercept: (path: string) => Response | undefined) {
  const world = bbMainWorld();
  const server = bitbucketWorld(world);
  server.intercept = (path) => intercept(path);
  const h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
  open.push(h);
  const cookie = await h.signIn();
  const connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
  await h.engine.settled();
  const diffstats = (): string[] => server.calls.filter((c) => c.path.includes('/diffstat/')).map((c) => c.path.split('/').at(-1) as string);
  return { h, cookie, connection, diffstats };
}

describe('Bitbucket diffstat 404', () => {
  it('settles the commit as commit_not_found, never selects it again, and heals access_lost rows', async () => {
    const { h, cookie, connection, diffstats } = await connected((path) => (path.endsWith(`/diffstat/${GONE}`) ? notFound() : undefined));
    const put = await h.send('PUT', `/api/connections/${connection.id}/opt-ins/commitStats`, { enabled: true }, cookie);
    expect(put.status).toBe(200);
    await h.engine.settled();

    expect(diffstats().filter((s) => s === GONE)).toHaveLength(1);
    expect(observationStats(h).find((r) => r.sha === GONE)).toEqual({ sha: GONE, ls: 'unavailable', lr: 'commit_not_found', fs: 'unavailable', fr: 'commit_not_found' });
    expect(canonicalStats(h.handle.sqlite, GONE)).toMatchObject({ ls: 'unavailable', lr: 'commit_not_found', a: null, d: null, fs: 'unavailable', fr: 'commit_not_found', f: null });
    const pending = (await (await h.get(`/api/connections/${connection.id}/opt-ins`, cookie)).json()) as { optIns: Array<{ pendingItems: number }> };
    expect(pending.optIns[0]?.pendingItems).toBe(0);

    // A commit unavailable for a reason that can heal (access lost) is asked for again; the 404 commit is not.
    const HEALS = bbSha(0x103);
    h.handle.sqlite
      .prepare(
        `UPDATE commit_observation SET lines_status = 'unavailable', lines_reason = 'access_lost', additions = NULL, deletions = NULL,
           files_status = 'unavailable', files_reason = 'access_lost', changed_files = NULL WHERE sha = ?`,
      )
      .run(HEALS);
    const before = diffstats().length;
    const res = await h.post(`/api/connections/${connection.id}/sync`, {}, cookie);
    expect([200, 202]).toContain(res.status);
    await h.engine.settled();
    expect(diffstats().slice(before)).toEqual([HEALS]);
    expect(observationStats(h).find((r) => r.sha === HEALS)).toMatchObject({ ls: 'available', fs: 'available' });
    expect(canonicalStats(h.handle.sqlite, HEALS)).toMatchObject({ ls: 'available', a: 4, d: 0, fs: 'available', f: 1 });
    expect(h.unmatched).toEqual([]);
  }, 60_000);

  it('stops reading diffstats when the opt-in is turned off mid-batch: no next request, only the first page stored', async () => {
    let flip: (() => void) | undefined;
    const { h, cookie, connection, diffstats } = await connected((path) => {
      if (path.includes('/diffstat/') && flip !== undefined) {
        flip();
        flip = undefined;
      }
      return undefined;
    });
    flip = () => setConnectionOptIn(h.handle.db, connection.id as ConnectionId, 'commitStats', false, new Date().toISOString());
    const put = await h.send('PUT', `/api/connections/${connection.id}/opt-ins/commitStats`, { enabled: true }, cookie);
    expect(put.status).toBe(200);
    await h.engine.settled();

    expect(diffstats()).toHaveLength(1);
    const withLines = observationStats(h).filter((r) => r.ls === 'available');
    expect(withLines.map((r) => r.sha)).toEqual(diffstats());
    const stats = h.engine.view({ connectionId: connection.id }).jobs.filter((j) => j.type === 'commit.stats');
    expect(stats.length).toBeGreaterThan(0);
    expect(stats.every((j) => j.state === 'succeeded')).toBe(true);
    expect(h.unmatched).toEqual([]);
  }, 60_000);
});

describe('canonical stats across connections', () => {
  function twoConnections() {
    const h = tempDatabase();
    dbs.push(h);
    const store = new Store(h.sqlite);
    for (const [i, c] of ['conn-a', 'conn-b'].entries()) {
      seedConnection(h, { id: c, login: `octocat-${i + 1}`, externalAccountId: `ext-${i + 1}` });
      h.sqlite.prepare('UPDATE provider_connection SET created_at = ? WHERE id = ?').run(`2026-01-0${i + 1}T00:00:00.000Z`, c);
      seedRepo(h.db, { id: `repo-${i + 1}`, connectionId: c, name: 'hello', canonicalId: 'c-hello', externalId: 'ext-hello' });
    }
    return { h, store };
  }

  const row = (connectionId: string, repositoryId: string, sha: string, lines: ObservationRow['lines'], files: ObservationRow['files']): ObservationRow => ({
    id: `obs-${connectionId}`,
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
    authorDate: { status: 'available', reason: null, value: '2026-03-01T09:00:00.000Z' },
    authorDateRaw: null,
    committerDate: { status: 'available', reason: null, value: '2026-03-01T09:00:00.000Z' },
    providerDate: '2026-03-01T09:00:00.000Z',
    providerDateKind: 'author',
    parentShas: [],
    message: { mode: 'not_collected', text: null, len: 0, conventionalType: null },
    coAuthors: { status: 'not_collected', reason: null, json: null },
    lines,
    files,
    verification: { status: 'not_collected', reason: null, verified: null, verifiedReason: null },
    source: { stream: 'commits' },
    fetchedAt: '2026-03-02T00:00:00.000Z',
  });
  const pendingLines: ObservationRow['lines'] = { status: 'not_collected', reason: null, additions: null, deletions: null };
  const pendingFiles: ObservationRow['files'] = { status: 'not_collected', reason: null, changedFiles: null };
  const notFoundCols = `lines_status = 'unavailable', lines_reason = 'commit_not_found', additions = NULL, deletions = NULL,
    files_status = 'unavailable', files_reason = 'commit_not_found', changed_files = NULL`;

  it('a 404 on the higher-priority connection never downgrades stats the other connection holds', () => {
    const { h, store } = twoConnections();
    const sha = seedSha(0xd1);
    store.tx(() => {
      writeObservation(store, row('conn-a', 'repo-1', sha, pendingLines, pendingFiles));
      writeObservation(store, row('conn-b', 'repo-2', sha, { status: 'available', reason: null, additions: 5, deletions: 1 }, { status: 'available', reason: null, changedFiles: 2 }));
    });
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'available', a: 5, d: 1, fs: 'available', f: 2, conflict: 0 });

    h.sqlite.prepare(`UPDATE commit_observation SET ${notFoundCols} WHERE connection_id = 'conn-a'`).run();
    recomputeCanonicalStats(store, sha);
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'available', a: 5, d: 1, fs: 'available', f: 2, conflict: 0 });

    // Every observation unavailable afterwards: the stored available stats still stay.
    h.sqlite.prepare(`UPDATE commit_observation SET ${notFoundCols} WHERE connection_id = 'conn-b'`).run();
    recomputeCanonicalStats(store, sha);
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'available', a: 5, d: 1, fs: 'available', f: 2 });
  });

  it('is unavailable only when every observation is, and the higher-priority available value wins with the conflict flagged', () => {
    const { h, store } = twoConnections();
    const sha = seedSha(0xd2);
    store.tx(() => {
      writeObservation(store, row('conn-a', 'repo-1', sha, pendingLines, pendingFiles));
      writeObservation(store, row('conn-b', 'repo-2', sha, pendingLines, pendingFiles));
    });
    h.sqlite.prepare(`UPDATE commit_observation SET ${notFoundCols} WHERE connection_id = 'conn-b'`).run();
    recomputeCanonicalStats(store, sha);
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'not_collected', a: null, fs: 'not_collected', f: null });

    h.sqlite.prepare(`UPDATE commit_observation SET ${notFoundCols} WHERE connection_id = 'conn-a'`).run();
    recomputeCanonicalStats(store, sha);
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'unavailable', lr: 'commit_not_found', fs: 'unavailable', fr: 'commit_not_found' });

    h.sqlite.prepare(`UPDATE commit_observation SET lines_status = 'available', lines_reason = NULL, additions = 3, deletions = 3 WHERE connection_id = 'conn-b'`).run();
    recomputeCanonicalStats(store, sha);
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'available', a: 3, d: 3, conflict: 0 });
    h.sqlite.prepare(`UPDATE commit_observation SET lines_status = 'available', lines_reason = NULL, additions = 9, deletions = 0 WHERE connection_id = 'conn-a'`).run();
    recomputeCanonicalStats(store, sha);
    expect(canonicalStats(h.sqlite, sha)).toMatchObject({ ls: 'available', a: 9, d: 0, conflict: 1 });
  });
});
