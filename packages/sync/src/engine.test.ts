import { ProviderFailure } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { backoffMs, MAX_ATTEMPTS } from './engine.js';
import { commit, createHarness, pullRequest, repo, sha, type Harness, type Script } from './test-support/harness.js';
import { SyncRequestError } from './types.js';

let h: Harness;
afterEach(() => h.close());

const SYNC_TABLES = ['owner', 'canonical_repository', 'repository', 'identity_alias', 'coverage_item', 'sync_issue'];
const counts = (x: Harness) => Object.fromEntries(SYNC_TABLES.map((t) => [t, x.count(t)]));
const q = <T>(x: Harness, sql: string, ...p: unknown[]) => x.handle.sqlite.prepare(sql).get(...p) as T;

describe('sync engine', () => {
  it('runs an initial sync: repositories, coverage, suggested email alias, run ok', async () => {
    h = createHarness();
    h.addConnection('k1');
    const e = h.newEngine();
    e.start();
    const { runId, deduped } = e.requestSync('k1', 'initial');
    expect(deduped).toBe(false);
    await e.settled();
    const run = e.view({ connectionId: 'k1' }).runs[0];
    expect(run).toMatchObject({ runId, outcome: 'ok', trigger: 'initial' });
    expect(run?.jobCounts.succeeded).toBe(5); // discover, coverage.check, two repo.commits, prs
    expect(h.count('repository')).toBe(2);
    expect(e.coverage('k1')).toMatchObject({
      reachableCount: 2,
      excludedCount: 0,
      unreachable: [],
      writeCapable: false,
    });
    expect(
      q<{ n: number }>(
        h,
        "SELECT COUNT(*) AS n FROM identity_alias WHERE kind = 'email' AND status = 'suggested' AND email_norm = 'octo@example.test'",
      ).n,
    ).toBe(1);
    expect(q<{ n: number }>(h, "SELECT COUNT(*) AS n FROM identity_alias WHERE email_norm = 'x@example.test'").n).toBe(
      0,
    );
    expect(q<{ status: string }>(h, "SELECT status FROM provider_connection WHERE id = 'k1'").status).toBe('active');
    await e.stop();
  });

  it('keeps repository descriptions only when the privacy setting stores them', async () => {
    h = createHarness();
    h.addConnection('k1');
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(
      q<{ n: number }>(h, "SELECT COUNT(*) AS n FROM canonical_repository WHERE description_status = 'available'").n,
    ).toBe(2);
    h.handle.sqlite.prepare("INSERT INTO app_settings (key, value_json) VALUES ('privacy.sensitive_fields', ?)").run(
      JSON.stringify({
        commitMessage: 'not_collected',
        prTitle: 'store',
        repoDescription: 'not_collected',
      }),
    );
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(q<{ n: number }>(h, 'SELECT COUNT(*) AS n FROM canonical_repository WHERE description IS NOT NULL').n).toBe(
      0,
    );
    await e.stop();
  });

  it('dedupes a request while a run is open and rejects unknown or disabled connections', async () => {
    h = createHarness();
    h.addConnection('k1');
    h.addConnection('k2');
    h.handle.sqlite.prepare("UPDATE provider_connection SET status = 'disabled' WHERE id = 'k2'").run();
    const e = h.newEngine();
    const a = e.requestSync('k1', 'manual');
    const b = e.requestSync('k1', 'scheduled');
    expect(b).toEqual({ runId: a.runId, deduped: true });
    expect(() => e.requestSync('k2', 'manual')).toThrow(SyncRequestError);
    expect(() => e.requestSync('nope', 'manual')).toThrow(SyncRequestError);
  });

  it('parks a rate-limited job until the reset and refunds the attempt', async () => {
    h = createHarness();
    h.addConnection('k1');
    let calls = 0;
    h.script.beforeViewer = () => {
      calls++;
      if (calls === 1)
        throw new ProviderFailure({
          kind: 'RateLimited',
          retryAfterMs: 120_000,
          scope: 'primary',
        });
    };
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    const v = e.view({ connectionId: 'k1' });
    expect(v.jobs[0]).toMatchObject({
      state: 'waiting',
      attempt: 0,
      lastErrorCode: 'rate_limited',
    });
    expect(v.runs[0]?.waitingUntil).toBe('2026-06-01T00:02:00.000Z');
    expect(q<{ status: string }>(h, "SELECT status FROM provider_connection WHERE id = 'k1'").status).toBe(
      'rate_limited',
    );
    h.clock.advance(120_000);
    await new Promise((r) => setImmediate(r));
    await e.settled();
    expect(e.view({ connectionId: 'k1' }).runs[0]?.outcome).toBe('ok');
    expect(q<{ status: string }>(h, "SELECT status FROM provider_connection WHERE id = 'k1'").status).toBe('active');
    await e.stop();
  });

  it('retries transient errors with deterministic backoff and fails after the max attempts', async () => {
    h = createHarness();
    h.addConnection('k1');
    h.script.beforeViewer = () => {
      throw new ProviderFailure({
        kind: 'Transient',
        status: 503,
        retryable: true,
      });
    };
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      await e.settled();
      expect(e.view({}).jobs[0]).toMatchObject({
        state: 'retry_scheduled',
        attempt,
      });
      h.clock.advance(backoffMs(attempt));
      await new Promise((r) => setImmediate(r));
    }
    await e.settled();
    expect(e.view({}).jobs[0]).toMatchObject({
      state: 'failed',
      attempt: MAX_ATTEMPTS,
    });
    expect(e.view({}).runs[0]?.outcome).toBe('failed');
    expect(e.view({}).issues.map((i) => i.code)).toEqual(['transient_error']);
    expect(q<{ status: string }>(h, "SELECT status FROM provider_connection WHERE id = 'k1'").status).toBe('error');
    expect(backoffMs(30)).toBe(15 * 60_000);
    await e.stop();
  });

  it('a transient error that a retry recovers from leaves no user-visible issue (§12.7)', async () => {
    h = createHarness();
    h.addConnection('k1');
    let calls = 0;
    h.script.beforeViewer = () => {
      if (calls++ === 0) throw new ProviderFailure({ kind: 'Transient', status: 503, retryable: true });
    };
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(e.view({}).jobs.find((j) => j.state === 'retry_scheduled')).toBeDefined();
    expect(e.view({}).issues).toEqual([]);
    h.clock.advance(backoffMs(1));
    await new Promise((r) => setImmediate(r));
    await e.settled();
    expect(e.view({}).runs[0]?.outcome).toBe('ok');
    expect(e.view({}).issues).toEqual([]);
    expect(q<{ n: number }>(h, 'SELECT COUNT(*) AS n FROM sync_issue').n).toBe(0);
    expect(q<{ status: string }>(h, "SELECT status FROM provider_connection WHERE id = 'k1'").status).toBe('active');
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(e.view({}).runs.map((r) => r.outcome)).toEqual(['ok', 'ok']);
    expect(e.view({}).issues).toEqual([]);
    await e.stop();
  });

  it('a final transient failure is resolved by the next successful attempt of the same stream and repository', async () => {
    h = createHarness({
      repos: [repo(1), repo(2)],
      graphs: new Map(
        ['r1', 'r2'].map((r, i) => [
          r,
          { branches: [{ name: 'main', tipSha: sha(i + 1) }], commits: [commit(i + 1, [], 'ext-k1')] },
        ]),
      ),
    });
    h.addConnection('k1');
    let failing = true;
    h.script.beforeCommitsPage = (info) => {
      if (failing && info.repo === 'r1') throw new ProviderFailure({ kind: 'Transient', status: 502, retryable: true });
    };
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await e.settled();
      h.clock.advance(backoffMs(attempt));
      await new Promise((r) => setImmediate(r));
    }
    await e.settled();
    expect(e.view({}).runs[0]?.outcome).toBe('partial');
    // Exactly one issue for the repository whose stream failed on its last attempt; the other repository's
    // successful walk does not resolve it.
    expect(e.view({}).issues.map((i) => [i.code, i.stream, i.repoFullName])).toEqual([
      ['transient_error', 'repo.commits', 'octocat/repo-1'],
    ]);
    failing = false;
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(e.view({}).runs[0]?.outcome).toBe('ok');
    expect(e.view({}).issues).toEqual([]);
    await e.stop();
  });

  it('a sibling job of the same stream and repository succeeding in the same run keeps a final transient failure open', async () => {
    // 101 developer commits make two commit.stats batches for one repository (100 + 1).
    const commits = Array.from({ length: 101 }, (_, i) => commit(i + 1, i === 0 ? [] : [i], 'ext-k1'));
    h = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(101) }], commits }]]),
      stats: new Map(commits.map((c) => [c.sha, [1, 1, 1] as [number, number, number]])),
    });
    h.addConnection('k1');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.script.beforeStats = async (shas) => {
      if (shas.length > 1) throw new ProviderFailure({ kind: 'Transient', status: 503, retryable: true });
      await gate; // the small batch succeeds only after the large one has failed for good
    };
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    const statsJobs = () => e.view({}).jobs.filter((j) => j.type === 'commit.stats');
    const tick = () => new Promise((r) => setImmediate(r));
    for (let i = 0; i < 200 && !statsJobs().some((j) => j.state === 'failed'); i++) {
      h.clock.advance(15 * 60_000);
      await tick();
    }
    expect(statsJobs().map((j) => j.state).sort()).toEqual(['failed', 'running']);
    release();
    await e.settled();
    expect(statsJobs().map((j) => j.state).sort()).toEqual(['failed', 'succeeded']);
    expect(e.view({}).issues.map((i) => [i.code, i.stream, i.repoFullName])).toEqual([
      ['transient_error', 'commit.stats', 'octocat/repo-1'],
    ]);
    await e.stop();
  });

  it('blocks on expired auth and requeues the job when a sync is requested again', async () => {
    h = createHarness();
    h.addConnection('k1');
    let expired = true;
    h.script.beforeViewer = () => {
      if (expired) throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
    };
    const e = h.newEngine();
    e.start();
    const first = e.requestSync('k1', 'manual');
    await e.settled();
    expect(e.view({}).jobs[0]?.state).toBe('blocked_auth');
    expect(e.view({}).runs[0]?.finishedAt).toBeNull();
    expect(q<{ status: string }>(h, "SELECT status FROM provider_connection WHERE id = 'k1'").status).toBe(
      'needs_reauth',
    );
    expired = false;
    expect(e.requestSync('k1', 'manual')).toEqual({
      runId: first.runId,
      deduped: true,
    });
    await e.settled();
    expect(e.view({}).runs[0]?.outcome).toBe('ok');
    await e.stop();
  });

  it('cancels a running run', async () => {
    h = createHarness();
    h.addConnection('k1');
    h.script.beforeViewer = (_c, signal) =>
      new Promise((_r, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      );
    const e = h.newEngine();
    e.start();
    const { runId } = e.requestSync('k1', 'manual');
    await new Promise((r) => setImmediate(r));
    expect(await e.cancelRun(runId)).toBe(true);
    expect(await e.cancelRun(runId)).toBe(false);
    expect(e.view({}).runs[0]?.outcome).toBe('cancelled');
    expect(e.view({}).jobs[0]?.state).toBe('cancelled');
    await e.stop();
  });

  it('respects maxParallel and maxPerConnection', async () => {
    h = createHarness();
    for (const id of ['k1', 'k2', 'k3']) h.addConnection(id);
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    h.script.beforeViewer = () => {
      active++;
      peak = Math.max(peak, active);
      return new Promise<void>((r) =>
        gates.push(() => {
          active--;
          r();
        }),
      );
    };
    const e = h.newEngine({ maxParallel: 2, maxPerConnection: 1 });
    e.start();
    for (const id of ['k1', 'k2', 'k3']) e.requestSync(id, 'manual');
    await new Promise((r) => setImmediate(r));
    expect(e.view({}).jobs.filter((j) => j.state === 'running')).toHaveLength(2);
    while (gates.length > 0 || active > 0) {
      gates.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    await e.settled();
    expect(peak).toBe(2);
    expect(e.view({}).runs.every((r) => r.outcome === 'ok')).toBe(true);
    await e.stop();
  });

  it('kill-and-resume and run-twice leave identical row counts', async () => {
    h = createHarness({ repos: [repo(1), repo(2), repo(3)] });
    h.addConnection('k1');
    let block = true;
    h.script.beforeViewer = (_c, signal) =>
      block
        ? new Promise((_r, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            }),
          )
        : undefined;
    const e1 = h.newEngine();
    e1.start();
    e1.requestSync('k1', 'initial');
    await new Promise((r) => setImmediate(r));
    await e1.stop(); // the process dies mid-job
    // Simulate a hard crash too: a job left `running` is requeued at boot.
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'running'").run();
    h.reopen();
    block = false;
    const e2 = h.newEngine();
    e2.start();
    await e2.settled();
    expect(e2.view({}).runs[0]?.outcome).toBe('ok');
    const afterResume = counts(h);
    e2.requestSync('k1', 'manual');
    await e2.settled();
    expect(counts(h)).toEqual(afterResume);
    expect(afterResume).toMatchObject({ repository: 3, coverage_item: 3 });
    await e2.stop();
  });

  it('EC8: a kill after commit pages were stored resumes to the same rows as an uninterrupted sync', async () => {
    const ME = 'ext-k1';
    const script = (): Script => ({
      repos: [repo(1), repo(2)],
      graphs: new Map([
        [
          'r1',
          {
            branches: [
              { name: 'feat', tipSha: sha(9) },
              { name: 'main', tipSha: sha(7) },
            ],
            commits: [
              commit(1, [], ME),
              ...[2, 3, 4, 5, 6, 7].map((i) => commit(i, [i - 1], i % 2 === 0 ? ME : 'someone-else')),
              commit(8, [4], ME),
              commit(9, [8, 6], ME),
            ],
          },
        ],
        ['r2', { branches: [{ name: 'main', tipSha: sha(22) }], commits: [commit(20, [], ME), commit(21, [20], ME), commit(22, [21], 'someone-else')] }],
      ]),
      prs: [pullRequest(1, 1, ME, 10), pullRequest(2, 2, ME, 20)],
      prDetails: new Map([[1, { shas: [sha(3)], reviews: [], comments: [] }]]),
    });
    const COMPARED = [
      'owner', 'canonical_repository', 'repository', 'identity_alias', 'coverage_item', 'sync_issue', 'repo_seen_sha',
      'commit_observation', 'canonical_commit', 'commit_attribution', 'sync_checkpoint', 'pull_request',
      'canonical_pull_request', 'pr_commit', 'review', 'review_comment',
    ];
    // Natural keys only: surrogate ids, references to them and run ids differ between two databases.
    const SURROGATE = /^(id|.*run_id|repository_id|canonical_repository_id|canonical_pull_request_id|owner_id|pull_request_id)$/;
    const snapshot = (x: Harness) =>
      Object.fromEntries(
        COMPARED.map((t) => {
          const cols = (x.handle.sqlite.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>)
            .map((c) => c.name)
            // The harness inserts the connected-account alias with wall-clock defaults.
            .filter((c) => !SURROGATE.test(c) && !(t === 'identity_alias' && /^(created|updated)_at$/.test(c)));
          const rows = x.handle.sqlite.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM ${t}`).all();
          return [t, rows.map((r) => JSON.stringify(r)).sort()];
        }),
      );

    const ref = createHarness(script());
    ref.addConnection('k1');
    const e0 = ref.newEngine();
    e0.start();
    e0.requestSync('k1', 'initial');
    await e0.settled();
    const expected = snapshot(ref);
    const total = ref.count('repo_seen_sha');
    // A second sync switches the PR stream to its incremental query; the reference takes the same step.
    e0.requestSync('k1', 'manual');
    await e0.settled();
    await e0.stop();
    const expectedAfterRerun = snapshot(ref);
    ref.close();
    // Apart from the PR checkpoint's switch to its incremental query, a second sync changes nothing.
    const withoutPrCheckpoint = (x: Record<string, string[]>) => ({
      ...x,
      sync_checkpoint: (x['sync_checkpoint'] ?? []).filter((r) => !r.includes('"stream":"prs"')),
    });
    expect(withoutPrCheckpoint(expectedAfterRerun)).toEqual(withoutPrCheckpoint(expected));

    h = createHarness(script());
    h.addConnection('k1');
    let block = true;
    let reached!: () => void;
    const atPage = new Promise<void>((r) => (reached = r));
    h.script.beforeCommitsPage = (info, signal) => {
      if (!block || info.repo !== 'r1' || info.fields !== 'graph' || info.page !== 1) return undefined;
      reached();
      return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const e1 = h.newEngine();
    e1.start();
    e1.requestSync('k1', 'initial');
    await atPage;
    // Data was written before the kill: some commits, not all of them.
    const stored = h.count('repo_seen_sha');
    expect(stored).toBeGreaterThan(0);
    expect(stored).toBeLessThan(total);
    await e1.stop(); // the process dies mid-walk
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'running' WHERE state = 'queued'").run();
    h.reopen();
    block = false;
    const e2 = h.newEngine();
    e2.start();
    await e2.settled();
    expect(e2.view({}).runs[0]?.outcome).toBe('ok');
    expect(snapshot(h)).toEqual(expected);
    // Run twice: a second sync lands where the uninterrupted reference's second sync does.
    e2.requestSync('k1', 'manual');
    await e2.settled();
    await e2.stop();
    expect(snapshot(h)).toEqual(expectedAfterRerun);
  });
});

describe('coverage report across repository renames (§12.6)', () => {
  const coverageRows = (x: Harness) =>
    x.handle.sqlite
      .prepare('SELECT full_name, external_repository_id, status FROM coverage_item ORDER BY full_name')
      .all() as { full_name: string; external_repository_id: string | null; status: string }[];
  const renamed = () => repo(1, { name: 'renamed', fullName: 'octocat/renamed' });

  async function syncTwice(x: Harness, between: () => void): Promise<void> {
    x.addConnection('k1');
    const e = x.newEngine();
    e.start();
    e.requestSync('k1', 'initial');
    await e.settled();
    expect(e.coverage('k1').reachableCount).toBe(2);
    between();
    e.requestSync('k1', 'manual');
    await e.settled();
    await e.stop();
  }

  it('a repository renamed between syncs is counted once, under its new name', async () => {
    h = createHarness({ repos: [repo(1), repo(2)] });
    await syncTwice(h, () => {
      h.script.repos[0] = renamed();
    });
    expect(h.count('repository')).toBe(2);
    expect(coverageRows(h)).toEqual([
      { full_name: 'octocat/renamed', external_repository_id: 'r1', status: 'reachable' },
      { full_name: 'octocat/repo-2', external_repository_id: 'r2', status: 'reachable' },
    ]);
    expect(h.newEngine().coverage('k1')).toMatchObject({ reachableCount: 2, excludedCount: 0, unreachable: [] });
  });

  it('does not report a repository as unreachable when a sibling connection of the same account reaches it', () => {
    h = createHarness({ repos: [] });
    h.addConnection('k1');
    h.addConnection('k2', { externalAccountId: 'ext-k1', credentialScopeKey: 'fg:octocat:example-org' });
    h.addConnection('k3', { externalAccountId: 'someone-else' });
    const row = h.handle.sqlite.prepare(
      `insert into coverage_item (connection_id, full_name, source, status, reason, last_checked_at) values (?, ?, 'membership', ?, ?, '2026-01-01T00:00:00.000Z')`,
    );
    row.run('k1', 'example-org/app', 'unreachable', 'not_found_or_no_access');
    row.run('k1', 'example-org/lost', 'unreachable', 'not_found_or_no_access');
    row.run('k2', 'example-org/app', 'reachable', null);
    // Another account reaching a repository does not cover it.
    row.run('k3', 'example-org/lost', 'reachable', null);
    expect(h.engine.coverage('k1').unreachable.map((u) => u.fullName)).toEqual(['example-org/lost']);
  });

  it('still reports a repository as unreachable when the only sibling reaching it no longer syncs', () => {
    h = createHarness({ repos: [] });
    h.addConnection('k1');
    h.addConnection('k2', { externalAccountId: 'ext-k1', credentialScopeKey: 'fg:octocat:example-org' });
    const row = h.handle.sqlite.prepare(
      `insert into coverage_item (connection_id, full_name, source, status, reason, last_checked_at) values (?, ?, 'membership', ?, ?, '2026-01-01T00:00:00.000Z')`,
    );
    row.run('k1', 'example-org/app', 'unreachable', 'not_found_or_no_access');
    row.run('k2', 'example-org/app', 'reachable', null);
    const setStatus = h.handle.sqlite.prepare('update provider_connection set status = ? where id = ?');
    for (const status of ['disabled', 'needs_reauth', 'pending_approval']) {
      setStatus.run(status, 'k2');
      expect(h.engine.coverage('k1').unreachable.map((u) => u.fullName)).toEqual(['example-org/app']);
    }
    // A sibling held back by a failed or rate-limited sync still holds its credential and keeps covering it.
    for (const status of ['error', 'rate_limited', 'active']) {
      setStatus.run(status, 'k2');
      expect(h.engine.coverage('k1').unreachable).toEqual([]);
    }
  });

  it('a renamed repository that is then lost reports only its new name as unreachable', async () => {
    h = createHarness({ repos: [repo(1), repo(2)] });
    await syncTwice(h, () => {
      h.script.repos[0] = renamed();
      h.script.notFound = new Set(['r1']);
    });
    expect(coverageRows(h)).toEqual([
      { full_name: 'octocat/renamed', external_repository_id: 'r1', status: 'unreachable' },
      { full_name: 'octocat/repo-2', external_repository_id: 'r2', status: 'reachable' },
    ]);
    expect(h.newEngine().coverage('k1')).toMatchObject({
      reachableCount: 1,
      unreachable: [{ fullName: 'octocat/renamed', reason: 'not_found_or_no_access' }],
    });
  });

  it('a new repository that takes a renamed repository\'s old name keeps its own row', async () => {
    h = createHarness({ repos: [repo(1), repo(2)] });
    await syncTwice(h, () => {
      h.script.repos[0] = renamed();
      h.script.repos.push(repo(3, { name: 'repo-1', fullName: 'octocat/repo-1' }));
    });
    expect(coverageRows(h)).toEqual([
      { full_name: 'octocat/renamed', external_repository_id: 'r1', status: 'reachable' },
      { full_name: 'octocat/repo-1', external_repository_id: 'r3', status: 'reachable' },
      { full_name: 'octocat/repo-2', external_repository_id: 'r2', status: 'reachable' },
    ]);
    expect(h.newEngine().coverage('k1').reachableCount).toBe(3);
  });
});
