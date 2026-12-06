// §10.4 retroactive attribution: after an alias change, reattribute() promotes stored graph rows, recomputes
// attribution and queues stats for the newly attributed commits, without a re-walk and without a provider call
// (rows stored before migration 0006 are the exception: packages/sync/src/seen-bot-flag.test.ts, P8-A29).
// Synthetic data only.
import { ProviderFailure, type CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from './test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

function by(n: number, parents: number[], userId: string, email: string): CommitDTO {
  const c = commit(n, parents, userId);
  return { ...c, author: { ...c.author, email } } as CommitDTO;
}

/**
 * main: c1 by the connected account; c2 by the viewer's (suggested) email; c3 by an email with no alias; c4 by an
 * email whose alias was rejected; c5 by a stranger. Stats exist for every commit.
 */
function setup(repoCount = 1): Harness {
  const graph = () => ({
    branches: [{ name: 'main', tipSha: sha(5) }],
    commits: [
      commit(1, [], 'ext-k1'),
      by(2, [1], 'someone-2', 'octo@example.test'),
      by(3, [2], 'someone-3', 'new@example.test'),
      by(4, [3], 'someone-4', 'old@example.test'),
      by(5, [4], 'stranger', 'stranger@example.test'),
    ],
  });
  const ns = Array.from({ length: repoCount }, (_, i) => i + 1);
  const x = createHarness({
    // With two repositories, both hold the same history (a fork or a mirror).
    repos: ns.map((n) => repo(n)),
    graphs: new Map(ns.map((n) => [`r${n}`, graph()])),
    stats: new Map([1, 2, 3, 4, 5].map((n) => [sha(n), [10 * n, n, 1] as [number, number, number]])),
  });
  x.addConnection('k1');
  x.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source)
       VALUES ('alias-old', 'dev-1', 'email', 'old@example.test', 'rejected', 'manual')`,
    )
    .run();
  return x;
}

async function sync(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const sql = (x: Harness, q: string, ...args: unknown[]) => x.handle.sqlite.prepare(q).all(...args);
const attributed = (x: Harness) =>
  (sql(x, "SELECT sha FROM commit_attribution WHERE developer_id = 'dev-1' ORDER BY sha") as Array<{ sha: string }>).map(
    (r) => r.sha,
  );
const observed = (x: Harness) =>
  (sql(x, 'SELECT sha FROM commit_observation ORDER BY sha') as Array<{ sha: string }>).map((r) => r.sha);
const confirm = (x: Harness, where: string, ...args: unknown[]) =>
  x.handle.sqlite
    .prepare(`UPDATE identity_alias SET status = 'confirmed', confirmed_at = '2026-06-01T00:00:00.000Z' WHERE ${where}`)
    .run(...args);

describe('reattribute', () => {
  it('after a full sync: the viewer email is suggested, the rejected and unknown authors are only seen', async () => {
    h = setup();
    await sync(h);
    expect(sql(h, "SELECT status FROM identity_alias WHERE email_norm = 'octo@example.test'")).toEqual([
      { status: 'suggested' },
    ]);
    // A suggested alias is fetched in full; rejected and unknown authors stay graph rows only.
    expect(observed(h)).toEqual([sha(1), sha(2)]);
    expect(attributed(h)).toEqual([sha(1)]);
  });

  it('(i) suggested → confirmed: nothing to promote, attribution grows, stats are queued', async () => {
    h = setup();
    await sync(h);
    confirm(h, "email_norm = 'octo@example.test'");
    expect(h.engine.reattribute()).toEqual({ attributed: 2, unattributed: 0, promoted: 0, statsJobsEnqueued: 1 });
    expect(attributed(h)).toEqual([sha(1), sha(2)]);
  });

  it('(ii) a never-seen email added as a confirmed alias promotes the stored row; (v) its stats arrive', async () => {
    h = setup();
    await sync(h);
    const runs = sql(h, 'SELECT id, finished_at, outcome FROM sync_run ORDER BY id');
    h.handle.sqlite
      .prepare(
        `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
         VALUES ('alias-new', 'dev-1', 'email', 'new@example.test', 'confirmed', 'manual', '2026-06-01T00:00:00.000Z')`,
      )
      .run();
    expect(h.engine.reattribute()).toEqual({ attributed: 2, unattributed: 0, promoted: 1, statsJobsEnqueued: 1 });
    expect(observed(h)).toEqual([sha(1), sha(2), sha(3)]);
    expect(sql(h, 'SELECT source_json FROM commit_observation WHERE sha = ?', sha(3))).toEqual([
      { source_json: JSON.stringify({ origin: 'promoted_from_seen', fields: 'graph' }) },
    ]);
    expect(attributed(h)).toEqual([sha(1), sha(3)]);

    await h.engine.settled();
    // (v) The stats of the newly attributed commit are fetched by the queued job.
    expect(sql(h, 'SELECT stats_lines_status, stats_additions, stats_deletions FROM canonical_commit WHERE sha = ?', sha(3))).toEqual([
      { stats_lines_status: 'available', stats_additions: 30, stats_deletions: 3 },
    ]);
    // The job ran outside any run: no sync_run was created or finalized by it.
    expect(sql(h, "SELECT state, priority, dedupe_key FROM sync_job WHERE type = 'commit.stats' AND run_id IS NULL")).toEqual([
      { state: 'succeeded', priority: 80, dedupe_key: `stats:${(sql(h, 'SELECT id FROM repository') as Array<{ id: string }>)[0]?.id}:${sha(3)}` },
    ]);
    expect(sql(h, 'SELECT id, finished_at, outcome FROM sync_run ORDER BY id')).toEqual(runs);
  });

  it('promotes a row whose only date is the provider date of unknown kind, never as a committer date', async () => {
    // Bitbucket-shaped commits: no author or committer date, one provider date of unknown kind.
    const undated = (c: CommitDTO): CommitDTO =>
      ({
        ...c,
        authorDate: { status: 'unavailable', reason: 'provider_does_not_support' },
        committerDate: { status: 'unavailable', reason: 'provider_does_not_support' },
        providerDateKind: 'unknown',
      }) as CommitDTO;
    const x = createHarness({
      repos: [repo(1)],
      graphs: new Map([
        [
          'r1',
          {
            branches: [{ name: 'main', tipSha: sha(2) }],
            commits: [undated(commit(1, [], 'ext-k1')), undated(by(2, [1], 'someone-2', 'late@example.test'))],
          },
        ],
      ]),
      stats: new Map([1, 2].map((n) => [sha(n), [10 * n, n, 1] as [number, number, number]])),
    });
    h = x;
    x.addConnection('k1');
    await sync(x);
    expect(observed(x)).toEqual([sha(1)]);
    expect(sql(x, 'SELECT provider_date_kind, committer_date FROM repo_seen_sha WHERE sha = ?', sha(2))).toEqual([
      { provider_date_kind: 'unknown', committer_date: null },
    ]);
    x.handle.sqlite
      .prepare(
        `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
         VALUES ('alias-late', 'dev-1', 'email', 'late@example.test', 'confirmed', 'manual', '2026-06-01T00:00:00.000Z')`,
      )
      .run();
    expect(x.engine.reattribute()).toMatchObject({ promoted: 1 });
    expect(attributed(x)).toEqual([sha(1), sha(2)]);
    const [row] = sql(
      x,
      'SELECT o.provider_date_kind, o.committer_date_status, o.author_date_status, o.provider_date = s.provider_date AS same FROM commit_observation o JOIN repo_seen_sha s ON s.repository_id = o.repository_id AND s.sha = o.sha WHERE o.sha = ?',
      sha(2),
    );
    expect(row).toEqual({ provider_date_kind: 'unknown', committer_date_status: 'unavailable', author_date_status: 'unavailable', same: 1 });
  });

  it('(iii) rejected → confirmed promotes the stored row', async () => {
    h = setup();
    await sync(h);
    confirm(h, "id = 'alias-old'");
    expect(h.engine.reattribute()).toEqual({ attributed: 2, unattributed: 0, promoted: 1, statsJobsEnqueued: 1 });
    expect(attributed(h)).toEqual([sha(1), sha(4)]);
    await h.engine.settled();
    expect(sql(h, 'SELECT stats_additions FROM canonical_commit WHERE sha = ?', sha(4))).toEqual([{ stats_additions: 40 }]);
  });

  it('(iv) makes zero provider calls, and a second call is a no-op', async () => {
    h = setup();
    await sync(h);
    h.script.adapterCalls = [];
    confirm(h, "email_norm = 'octo@example.test' OR id = 'alias-old'");
    const first = h.engine.reattribute();
    expect(h.script.adapterCalls).toEqual([]);
    expect(first).toEqual({ attributed: 3, unattributed: 0, promoted: 1, statsJobsEnqueued: 1 });
    // A repeat while the batch is still queued dedupes onto it.
    expect(h.engine.reattribute()).toEqual({ attributed: 3, unattributed: 0, promoted: 0, statsJobsEnqueued: 0 });
    expect(h.script.adapterCalls).toEqual([]);
    await h.engine.settled();
    // Only the queued stats job talked to the provider afterwards.
    expect(new Set(h.script.adapterCalls)).toEqual(new Set(['getCommitStats']));
  });

  it('promotes several rows across repositories in one call, one stats batch per repository', async () => {
    h = setup(2);
    await sync(h);
    confirm(h, "id = 'alias-old'");
    h.handle.sqlite
      .prepare(
        `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
         VALUES ('alias-new', 'dev-1', 'email', 'new@example.test', 'confirmed', 'manual', '2026-06-01T00:00:00.000Z')`,
      )
      .run();
    expect(h.engine.reattribute()).toEqual({ attributed: 3, unattributed: 0, promoted: 4, statsJobsEnqueued: 2 });
    expect(
      sql(h, 'SELECT COUNT(DISTINCT id) AS ids, COUNT(*) AS n FROM commit_observation WHERE sha IN (?, ?)', sha(3), sha(4)),
    ).toEqual([{ ids: 4, n: 4 }]);
    await h.engine.settled();
    expect(
      sql(
        h,
        `SELECT COUNT(*) AS n FROM commit_observation WHERE sha IN (?, ?) AND lines_status = 'available'`,
        sha(3),
        sha(4),
      ),
    ).toEqual([{ n: 4 }]);
  });

  it('un-confirming an alias unattributes its commits and keeps their observations', async () => {
    h = setup();
    await sync(h);
    confirm(h, "email_norm = 'octo@example.test'");
    h.engine.reattribute();
    h.handle.sqlite.prepare("UPDATE identity_alias SET status = 'rejected' WHERE email_norm = 'octo@example.test'").run();
    expect(h.engine.reattribute()).toEqual({ attributed: 1, unattributed: 1, promoted: 0, statsJobsEnqueued: 0 });
    expect(attributed(h)).toEqual([sha(1)]);
    expect(observed(h)).toEqual([sha(1), sha(2)]);
  });

  it('queues no stats when the connection reports commit stats as unavailable', async () => {
    h = setup();
    await sync(h);
    h.handle.sqlite
      .prepare('UPDATE provider_connection SET capabilities_json = ?')
      .run(JSON.stringify({ states: { commitStats: { support: 'unavailable' } } }));
    confirm(h, "id = 'alias-old'");
    expect(h.engine.reattribute()).toMatchObject({ promoted: 1, statsJobsEnqueued: 0 });
  });

  it('promotes a bot commit with its bot flag and never attributes it (§10.3), like a fresh sync would', async () => {
    // c2 is an app_user (bot) commit whose raw author email later becomes a confirmed alias of the developer.
    const bot = by(2, [1], 'app-bot', 'ci@example.test');
    const graph = () => ({
      branches: [{ name: 'main', tipSha: sha(2) }],
      commits: [commit(1, [], 'ext-k1'), { ...bot, author: { ...bot.author, isBot: true } }],
    });
    const aliasSql = `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
       VALUES ('alias-ci', 'dev-1', 'email', 'ci@example.test', 'confirmed', 'manual', '2026-06-01T00:00:00.000Z')`;
    h = createHarness({ repos: [repo(1)], graphs: new Map([['r1', graph()]]) });
    h.addConnection('k1');
    await sync(h);
    expect(sql(h, 'SELECT author_is_bot FROM repo_seen_sha WHERE sha = ?', sha(2))).toEqual([{ author_is_bot: 1 }]);
    h.handle.sqlite.prepare(aliasSql).run();
    expect(h.engine.reattribute()).toMatchObject({ attributed: 1, unattributed: 0, promoted: 1 });
    expect(sql(h, "SELECT author_is_bot, json_extract(source_json, '$.origin') AS origin FROM commit_observation WHERE sha = ?", sha(2))).toEqual([
      { author_is_bot: 1, origin: 'promoted_from_seen' },
    ]);
    expect(attributed(h)).toEqual([sha(1)]);
    // A later sync does not change the outcome.
    await sync(h);
    expect(attributed(h)).toEqual([sha(1)]);
    await h.engine.stop();
    h.close();

    // The same alias confirmed before the first sync: the observation pass fetches c2 in full, also unattributed.
    h = createHarness({ repos: [repo(1)], graphs: new Map([['r1', graph()]]) });
    h.addConnection('k1');
    h.handle.sqlite.prepare(aliasSql).run();
    await sync(h);
    expect(sql(h, 'SELECT author_is_bot FROM commit_observation WHERE sha = ?', sha(2))).toEqual([{ author_is_bot: 1 }]);
    expect(attributed(h)).toEqual([sha(1)]);
  });
});

describe('a promoted row equals the row a fresh sync writes (§12.4 step 4)', () => {
  /** Every observation column except the row id, the fetch time and the provenance (which says how it was built). */
  const COLUMNS = `sha, author_email_norm, author_user_id, author_date_status, author_date, author_date_raw, committer_date_status,
    committer_date, provider_date, parent_shas_json, message_mode, message_text, message_len, conventional_type,
    co_authors_status, co_authors_reason, co_authors_json, lines_status, lines_reason, additions, deletions, files_status,
    files_reason, changed_files, verification_status, verification_reason, verified, verified_reason`;

  /** The rejected author's commit c4 carries a message with a trailer, a signature and an offset author date. */
  function detailed(): Harness {
    const x = setup();
    const graph = x.script.graphs?.get('r1');
    const c4 = graph?.commits.find((c) => c.sha === sha(4));
    if (c4 === undefined) throw new Error('c4 missing');
    Object.assign(c4, {
      message: 'fix(core): keep the window\n\nLonger body.\n\nCo-authored-by: Pair <pair@example.test>',
      verification: { status: 'available', value: { verified: true, reason: 'valid' } },
      authorDateRaw: '2026-01-05T03:00:00+03:00',
    });
    return x;
  }

  const row = (x: Harness) => sql(x, `SELECT ${COLUMNS} FROM commit_observation WHERE sha = ?`, sha(4));
  const privacy = (x: Harness, commitMessage: 'store' | 'not_collected') =>
    x.handle.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES ('privacy.sensitive_fields', ?)")
      .run(JSON.stringify({ commitMessage, prTitle: 'not_collected', repoDescription: 'not_collected' }));

  for (const commitMessage of ['not_collected', 'store'] as const) {
    it(`alias confirmed after the sync, once its stats batch ran (commit messages: ${commitMessage})`, async () => {
      // Path Y: the alias is confirmed before the only sync.
      const y = detailed();
      privacy(y, commitMessage);
      confirm(y, "id = 'alias-old'");
      await sync(y);
      const fresh = row(y);
      await y.engine.stop();
      y.close();

      // Path X: synced while rejected, then confirmed and re-attributed.
      h = detailed();
      privacy(h, commitMessage);
      await sync(h);
      confirm(h, "id = 'alias-old'");
      expect(h.engine.reattribute()).toMatchObject({ promoted: 1, statsJobsEnqueued: 1 });
      // Right after the promotion the row is minimal.
      expect(row(h)).toEqual([expect.objectContaining({ message_mode: 'not_collected', co_authors_status: 'not_collected', verification_status: 'not_collected' })]);
      await h.engine.settled();

      expect(fresh).toEqual([
        expect.objectContaining({
          message_mode: commitMessage === 'store' ? 'stored' : 'not_collected',
          conventional_type: 'fix',
          co_authors_status: 'available',
          co_authors_json: JSON.stringify(['pair@example.test']),
          verification_status: 'available',
          verified: 1,
          verified_reason: 'valid',
          author_date_raw: '2026-01-05T03:00:00+03:00',
          lines_status: 'available',
        }),
      ]);
      expect(row(h)).toEqual(fresh);
    });
  }

  it('the detail never overwrites an observation that was already fetched in full', async () => {
    h = detailed();
    confirm(h, "id = 'alias-old'");
    await sync(h);
    const before = row(h);
    // A later stats batch for the same SHA (a re-queued batch) answers a different message.
    h.script.graphs?.get('r1')?.commits.forEach((c) => {
      if (c.sha === sha(4)) Object.assign(c, { message: 'chore: other', verification: { status: 'available', value: { verified: false, reason: 'unsigned' } } });
    });
    h.handle.sqlite.prepare("UPDATE commit_observation SET lines_status = 'not_collected', additions = NULL, deletions = NULL WHERE sha = ?").run(sha(4));
    h.engine.reattribute();
    await h.engine.settled();
    const after = row(h) as Array<Record<string, unknown>>;
    expect(after.map(({ message_len, conventional_type, co_authors_json, verified, verified_reason }) => ({ message_len, conventional_type, co_authors_json, verified, verified_reason }))).toEqual(
      (before as Array<Record<string, unknown>>).map(({ message_len, conventional_type, co_authors_json, verified, verified_reason }) => ({ message_len, conventional_type, co_authors_json, verified, verified_reason })),
    );
  });
});

describe('detached jobs parked in blocked_auth', () => {
  it('are requeued by the next sync request instead of being swallowed by the run that reuses their key', async () => {
    const stats = new Map<string, [number, number, number]>();
    h = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(3) }], commits: [commit(1, [], 'ext-k1'), commit(2, [1], 'ext-k1'), commit(3, [2], 'ext-k1')] }]]),
      stats,
    });
    h.addConnection('k1');
    h.engine.start();
    h.engine.requestSync('k1', 'manual');
    await h.engine.settled();
    const q = <T>(s: string) => h.handle.sqlite.prepare(s).all() as T[];

    // A non-refreshable auth failure parks the detached stats batch reattribute() queued.
    h.script.beforeStats = () => {
      throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    };
    h.engine.reattribute();
    await h.engine.settled();
    expect(q<{ state: string }>("SELECT state FROM sync_job WHERE type = 'commit.stats' AND run_id IS NULL")).toEqual([{ state: 'blocked_auth' }]);

    // The cause clears without a disconnect; the next Sync must run the parked job.
    delete h.script.beforeStats;
    for (const n of [1, 2, 3]) stats.set(sha(n), [1, 1, 1]);
    const run = h.engine.requestSync('k1', 'manual');
    expect(run.deduped).toBe(false);
    await h.engine.settled();
    expect(q<{ n: number }>("SELECT COUNT(*) AS n FROM sync_job WHERE state = 'blocked_auth'")).toEqual([{ n: 0 }]);
    expect(q<{ n: number }>("SELECT COUNT(*) AS n FROM commit_observation WHERE lines_status = 'available'")).toEqual([{ n: 3 }]);
  });
});
