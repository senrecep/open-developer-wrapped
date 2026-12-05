// commit.detail (contract 1.1.0 `getCommitDetails`): a promoted observation gets the message, verification and raw
// author date it was written without, independent of the stats gate, never overwriting stored values. Synthetic data only.
import type { CommitDTO, CommitDetailDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from './test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

const C2_DETAIL: CommitDetailDTO = {
  message: 'fix(core): keep the window\n\nCo-authored-by: Pair <pair@example.test>',
  verification: { status: 'available', value: { verified: true, reason: 'valid' } },
  authorDateRaw: '2026-01-03T03:00:00+03:00',
};

function by(n: number, parents: number[], userId: string, email: string): CommitDTO {
  const c = commit(n, parents, userId);
  return { ...c, author: { ...c.author, email } } as CommitDTO;
}

/** main: c1 by the connected account, c2 by an email whose alias is rejected; no getCommitStats, getCommitDetails set. */
function setup(): Harness {
  const x = createHarness({
    repos: [repo(1)],
    graphs: new Map([
      ['r1', { branches: [{ name: 'main', tipSha: sha(2) }], commits: [commit(1, [], 'ext-k1'), by(2, [1], 'someone-2', 'old@example.test')] }],
    ]),
    details: new Map([[sha(2), C2_DETAIL]]),
    detailRequests: [],
  });
  x.addConnection('k1');
  x.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source)
       VALUES ('alias-old', 'dev-1', 'email', 'old@example.test', 'rejected', 'manual')`,
    )
    .run();
  x.handle.sqlite
    .prepare("INSERT INTO app_settings (key, value_json) VALUES ('privacy.sensitive_fields', ?)")
    .run(JSON.stringify({ commitMessage: 'store', prTitle: 'not_collected', repoDescription: 'not_collected' }));
  return x;
}

async function sync(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const sql = <T>(x: Harness, q: string, ...args: unknown[]) => x.handle.sqlite.prepare(q).all(...args) as T[];
const confirmOld = (x: Harness) =>
  x.handle.sqlite
    .prepare("UPDATE identity_alias SET status = 'confirmed', confirmed_at = '2026-06-01T00:00:00.000Z' WHERE id = 'alias-old'")
    .run();
const c2 = (x: Harness) =>
  sql<Record<string, unknown>>(
    x,
    `SELECT message_mode, message_text, conventional_type, co_authors_status, co_authors_json, verification_status, verified,
            verified_reason, author_date_raw FROM commit_observation WHERE sha = ?`,
    sha(2),
  )[0];
const detailJobs = (x: Harness) => sql<{ n: number }>(x, "SELECT COUNT(*) AS n FROM sync_job WHERE type = 'commit.detail'")[0]?.n;

describe('commit.detail', () => {
  it('fills the message and raw author date of a promoted row, without the stats gate', async () => {
    h = setup();
    await sync(h);
    // A fully fetched row is never selected for detail.
    expect(h.script.detailRequests).toEqual([]);
    confirmOld(h);
    expect(h.engine.reattribute()).toMatchObject({ promoted: 1, statsJobsEnqueued: 0 });
    expect(c2(h)).toMatchObject({ message_mode: 'not_collected', author_date_raw: null });
    await h.engine.settled();
    expect(h.script.detailRequests).toEqual([[sha(2)]]);
    expect(c2(h)).toEqual({
      message_mode: 'stored',
      message_text: C2_DETAIL.message,
      conventional_type: 'fix',
      co_authors_status: 'available',
      co_authors_json: JSON.stringify(['pair@example.test']),
      verification_status: 'available',
      verified: 1,
      verified_reason: 'valid',
      author_date_raw: '2026-01-03T03:00:00+03:00',
    });
    expect(sql(h, "SELECT 1 FROM sync_job WHERE type = 'commit.stats'")).toEqual([]);
  });

  it('never overwrites a value the observation already holds', async () => {
    h = setup();
    await sync(h);
    confirmOld(h);
    h.engine.reattribute();
    // Before the job runs, the observation already holds a verification verdict.
    h.handle.sqlite
      .prepare(
        "UPDATE commit_observation SET verification_status = 'available', verified = 0, verified_reason = 'unsigned' WHERE sha = ?",
      )
      .run(sha(2));
    await h.engine.settled();
    expect(c2(h)).toMatchObject({
      verification_status: 'available',
      verified: 0,
      verified_reason: 'unsigned',
      message_text: C2_DETAIL.message,
      author_date_raw: '2026-01-03T03:00:00+03:00',
    });
  });

  it('the same batch dedupes, and a requested SHA is not asked again on later syncs', async () => {
    h = setup();
    // The provider omits c2 from its answer: the SHA is still requested only once.
    h.script.details = new Map();
    await sync(h);
    confirmOld(h);
    h.engine.reattribute();
    h.engine.reattribute();
    expect(detailJobs(h)).toBe(1);
    await h.engine.settled();
    await sync(h);
    h.engine.reattribute();
    await h.engine.settled();
    expect(h.script.detailRequests).toEqual([[sha(2)]]);
    expect(detailJobs(h)).toBe(1);
    expect(c2(h)).toMatchObject({ message_mode: 'not_collected', author_date_raw: null });
  });

  it('a partial page records a commit_detail issue and keeps the affected SHA selectable', async () => {
    h = setup();
    h.script.detailPartial = { reason: 'rate_limited_partial', affected: [sha(2)] };
    h.script.details = new Map();
    await sync(h);
    confirmOld(h);
    h.engine.reattribute();
    await h.engine.settled();
    expect(sql(h, "SELECT stream, code FROM sync_issue WHERE stream = 'commit_detail'")).toEqual([
      { stream: 'commit_detail', code: 'rate_limited_partial' },
    ]);
    // The next repo.commits re-enqueues the affected SHA; this time the provider answers it.
    delete h.script.detailPartial;
    h.script.details = new Map([[sha(2), C2_DETAIL]]);
    await sync(h);
    expect(h.script.detailRequests).toEqual([[sha(2)], [sha(2)]]);
    expect(c2(h)).toMatchObject({ author_date_raw: '2026-01-03T03:00:00+03:00' });
  });
});
