// The author bot flag on repo_seen_sha (§10.3, §10.4): the real page upsert (storePage) never erases a collected flag,
// and a row stored before migration 0006 (`author_is_bot_pending`) is never promoted, so a bot commit walked by a
// pre-0006 build stays unattributed after an upgrade exactly as on a fresh install. Synthetic data only.
import type { CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { storePage } from './handlers/commit-rows.js';
import { Store } from './store.js';
import { commit, createHarness, repo, sha, type Harness } from './test-support/index.js';

let h: Harness | undefined;
afterEach(async () => {
  if (h !== undefined) {
    await h.engine.stop();
    h.close();
    h = undefined;
  }
});

async function sync(x: Harness): Promise<void> {
  x.engine.start();
  x.engine.requestSync('k1', 'manual');
  await x.engine.settled();
}

const sql = <T>(x: Harness, q: string, ...args: unknown[]) => x.handle.sqlite.prepare(q).all(...args) as T[];
const attributed = (x: Harness) =>
  sql<{ sha: string }>(x, "SELECT sha FROM commit_attribution WHERE developer_id = 'dev-1' ORDER BY sha").map((r) => r.sha);
const confirmEmail = (x: Harness, email: string) =>
  x.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
       VALUES ('alias-upgrade', 'dev-1', 'email', ?, 'confirmed', 'manual', '2026-06-01T00:00:00.000Z')`,
    )
    .run(email);
/** Every observation_unavailable issue (one row per repository), with its detail and whether it is resolved. */
const unavailableIssues = (x: Harness) =>
  sql<{ d: string; resolved: number }>(
    x,
    "SELECT detail_json AS d, resolved_at IS NOT NULL AS resolved FROM sync_issue WHERE code = 'observation_unavailable'",
  );
/** What migration 0006 leaves on a row a pre-0006 build stored: no flag, and marked as never collected. */
const asStoredBefore0006 = (x: Harness) =>
  x.handle.sqlite.prepare('UPDATE repo_seen_sha SET author_is_bot = NULL, author_is_bot_pending = 1').run();

function authoredBy(c: CommitDTO, email: string, isBot: boolean | undefined): CommitDTO {
  const { isBot: _drop, ...author } = c.author;
  return { ...c, author: { ...author, email, ...(isBot === undefined ? {} : { isBot }) } } as CommitDTO;
}

describe('storePage keeps the collected bot flag', () => {
  it('a page without the flag never erases it, a page with it replaces it, and any listing clears the pending mark', async () => {
    const c2 = commit(2, [1], 'app-bot');
    h = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(2) }], commits: [commit(1, [], 'ext-k1'), authoredBy(c2, 'ci@example.test', true)] }]]),
    });
    h.addConnection('k1');
    await sync(h);
    const x = h;
    const repoId = sql<{ id: string }>(x, 'SELECT id FROM repository')[0]!.id;
    const runId = sql<{ id: string }>(x, 'SELECT id FROM sync_run ORDER BY started_at LIMIT 1')[0]!.id;
    const flag = () =>
      sql<{ author_is_bot: number | null; author_is_bot_pending: number }>(
        x,
        'SELECT author_is_bot, author_is_bot_pending FROM repo_seen_sha WHERE sha = ?',
        sha(2),
      );
    const ctx = { store: new Store(x.handle.sqlite), runId };
    expect(flag()).toEqual([{ author_is_bot: 1, author_is_bot_pending: 0 }]);

    storePage(ctx, repoId, [authoredBy(c2, 'ci@example.test', undefined)]);
    expect(flag()).toEqual([{ author_is_bot: 1, author_is_bot_pending: 0 }]);

    storePage(ctx, repoId, [authoredBy(c2, 'ci@example.test', false)]);
    expect(flag()).toEqual([{ author_is_bot: 0, author_is_bot_pending: 0 }]);

    // A pre-0006 row listed again: its flag is collected now, even when the provider gives none.
    asStoredBefore0006(x);
    storePage(ctx, repoId, [authoredBy(c2, 'ci@example.test', undefined)]);
    expect(flag()).toEqual([{ author_is_bot: null, author_is_bot_pending: 0 }]);
    asStoredBefore0006(x);
    storePage(ctx, repoId, [authoredBy(c2, 'ci@example.test', true)]);
    expect(flag()).toEqual([{ author_is_bot: 1, author_is_bot_pending: 0 }]);
  });
});

describe('rows stored before migration 0006 (§10.3 after an upgrade)', () => {
  /** c1 by the connected account; c2 by `ci@example.test`, flagged `isBot` by the provider. */
  function upgraded(isBot: boolean): Harness {
    const c2 = authoredBy(commit(2, [1], 'app-bot'), 'ci@example.test', isBot);
    const x = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(2) }], commits: [commit(1, [], 'ext-k1'), c2] }]]),
    });
    x.addConnection('k1');
    return x;
  }

  it('reattribute does not promote a never-collected bot row; the queued walk observes it in full and it stays unattributed', async () => {
    h = upgraded(true);
    await sync(h);
    asStoredBefore0006(h);
    confirmEmail(h, 'ci@example.test');
    expect(h.engine.reattribute()).toMatchObject({ promoted: 0 });
    // The queued repo.commits runs (no requestSync): its observation pass fetches c2 with the provider's flag.
    await h.engine.settled();
    expect(
      sql(h, "SELECT author_is_bot, json_extract(source_json, '$.origin') AS origin FROM commit_observation WHERE sha = ?", sha(2)),
    ).toEqual([{ author_is_bot: 1, origin: null }]);
    expect(attributed(h)).toEqual([sha(1)]);
    // Later syncs (tip unchanged) keep the outcome.
    await sync(h);
    await sync(h);
    expect(attributed(h)).toEqual([sha(1)]);
  });

  it('a never-collected human row is attributed once the queued walk observes it, as on a fresh install', async () => {
    h = upgraded(false);
    await sync(h);
    asStoredBefore0006(h);
    confirmEmail(h, 'ci@example.test');
    expect(h.engine.reattribute()).toMatchObject({ promoted: 0 });
    await h.engine.settled();
    expect(
      sql(h, "SELECT author_is_bot, json_extract(source_json, '$.origin') AS origin FROM commit_observation WHERE sha = ?", sha(2)),
    ).toEqual([{ author_is_bot: 0, origin: null }]);
    expect(attributed(h)).toEqual([sha(1), sha(2)]);
  });

  it('a starved (walk cost cap) pass leaves a never-collected bot row observation_unavailable instead of promoting it', async () => {
    // 20 linear commits by someone else; c1 is a bot commit whose raw author email becomes a confirmed alias.
    const commits: CommitDTO[] = Array.from({ length: 20 }, (_, i) => commit(i + 1, i === 0 ? [] : [i], 'someone-else'));
    commits[0] = authoredBy({ ...commits[0]!, author: { ...commits[0]!.author, externalUserId: 'app-bot' } }, 'dev@example.com', true);
    const x = createHarness({
      repos: [repo(1)],
      capabilities: { semantics: { branchExclude: true, walkCostCap: { defaultMaxPages: 2 } } },
      commitQueries: [],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(20) }], commits }]]),
    });
    h = x;
    x.addConnection('k1');
    // A pre-0006 build walked the whole history (no alias yet, so nothing was observed).
    for (let i = 0; i < 15; i++) await sync(x);
    expect(sql(x, 'SELECT COUNT(*) AS n FROM repo_seen_sha WHERE closed = 1')).toEqual([{ n: 20 }]);
    asStoredBefore0006(x);
    confirmEmail(x, 'dev@example.com');
    for (let i = 0; i < 3; i++) await sync(x);
    expect(sql(x, 'SELECT COUNT(*) AS n FROM commit_observation WHERE sha = ?', sha(1))).toEqual([{ n: 0 }]);
    expect(attributed(x)).toEqual([]);
    expect(
      sql(x, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'observation_unavailable' AND resolved_at IS NULL"),
    ).toEqual([{ n: 1 }]);
    // While the row stays unavailable, every run keeps the one issue open (refreshing it, never duplicating it).
    for (let i = 0; i < 2; i++) await sync(x);
    expect(unavailableIssues(x)).toEqual([{ d: JSON.stringify({ count: 1 }), resolved: 0 }]);
    // Once its flag is collected (a later page lists it; here: as a non-bot), the starved pass promotes it and the
    // first run that leaves no row unavailable resolves the issue.
    x.handle.sqlite.prepare('UPDATE repo_seen_sha SET author_is_bot = 0, author_is_bot_pending = 0 WHERE sha = ?').run(sha(1));
    await sync(x);
    expect(sql(x, 'SELECT COUNT(*) AS n FROM commit_observation WHERE sha = ?', sha(1))).toEqual([{ n: 1 }]);
    expect(unavailableIssues(x)).toEqual([{ d: JSON.stringify({ count: 1 }), resolved: 1 }]);
  });

  it('a filtered repository reports never-collected own rows outside its walk window as observation_unavailable', async () => {
    // 10 linear commits; c7-c10 predate the analysis range, so the filtered walk (own commits since rangeStart - 30 d)
    // never lists them. c8 is by another account with an email the provider reports as the developer's (confirmed below).
    const dated = (n: number, authorId: string, iso: string, email?: string): CommitDTO => {
      const c = commit(n, n === 1 ? [] : [n - 1], authorId);
      return {
        ...c,
        author: { ...c.author, ...(email !== undefined ? { email } : {}) },
        authorDate: { status: 'available', value: iso },
        committerDate: { status: 'available', value: iso },
        providerDate: iso,
      } as CommitDTO;
    };
    const commits = Array.from({ length: 10 }, (_, i) =>
      dated(
        i + 1,
        (i + 1) % 2 === 1 ? 'ext-k1' : 'ext-other',
        i + 1 >= 7 ? '2024-06-01T00:00:00.000Z' : '2026-03-01T00:00:00.000Z',
        i + 1 === 8 ? 'octo@example.test' : undefined,
      ),
    );
    const x = createHarness(
      {
        repos: [repo(1)],
        capabilities: { semantics: { branchExclude: true, authorFilteredWalk: true } },
        commitQueries: [],
        graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(10) }], commits }]]),
      },
      { commitWalk: { filteredThresholdPerYear: 3 } },
    );
    h = x;
    x.addConnection('k1');
    await sync(x);
    expect(sql(x, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'filtered_mode' AND resolved_at IS NULL")).toEqual([{ n: 1 }]);
    asStoredBefore0006(x);
    x.handle.sqlite.prepare("UPDATE identity_alias SET status = 'confirmed' WHERE source = 'provider_email_api'").run();
    x.engine.reattribute();
    await x.engine.settled();
    await sync(x);
    // Never promoted (§10.3) and never observed: the gap is reported, and coverage reads the repository as incomplete.
    expect(sql(x, 'SELECT COUNT(*) AS n FROM commit_observation WHERE sha = ?', sha(8))).toEqual([{ n: 0 }]);
    expect(attributed(x)).not.toContain(sha(8));
    expect(
      sql(x, "SELECT detail_json AS d FROM sync_issue WHERE code = 'observation_unavailable' AND resolved_at IS NULL"),
    ).toEqual([{ d: JSON.stringify({ count: 3 }) }]);
    expect(sql(x, "SELECT status FROM sync_checkpoint WHERE stream = 'commits' AND repository_id IS NOT NULL")).toEqual([
      { status: 'partial' },
    ]);

    // The filtered count is of never-collected rows (wantedShas(…, true)): one collected, two left, the issue stays
    // open with the new count.
    const collect = (...ns: number[]) =>
      x.handle.sqlite
        .prepare('UPDATE repo_seen_sha SET author_is_bot = 0, author_is_bot_pending = 0 WHERE sha IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(ns.map((n) => sha(n))));
    collect(7);
    await sync(x);
    expect(unavailableIssues(x)).toEqual([{ d: JSON.stringify({ count: 2 }), resolved: 0 }]);
    // None left: the next filtered run resolves it, and the repository's commits checkpoint is no longer 'partial'.
    collect(8, 9);
    await sync(x);
    expect(unavailableIssues(x)).toEqual([{ d: JSON.stringify({ count: 2 }), resolved: 1 }]);
    expect(sql(x, "SELECT status FROM sync_checkpoint WHERE stream = 'commits' AND repository_id IS NOT NULL")).toEqual([
      { status: 'idle' },
    ]);
  });
});
