// §10.3 commit attribution, recomputed store-wide: the result depends only on the stored observations and aliases,
// never on the order in which connections and repositories wrote them. Synthetic data only.
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writeObservation } from '../observation.js';
import { id, Store } from '../store.js';
import { createHarness, repo, type Harness } from '../test-support/index.js';
import { recomputeAttributionAll } from './attribution.js';

const NOW = '2026-06-01T00:00:00.000Z';
const DATE = '2026-03-01T00:00:00.000Z';

/** Author kinds: two confirmed accounts, a confirmed email, a suggested email, a stranger, bots. */
const AUTHORS = [
  { userId: 'ext-k1', email: null, bot: 0 },
  { userId: 'ext-k2', email: null, bot: 0 },
  { userId: null, email: 'dev@example.test', bot: 0 },
  { userId: null, email: 'octo@example.test', bot: 0 },
  { userId: 'stranger-1', email: 'someone@example.test', bot: 0 },
  { userId: 'ext-k1', email: null, bot: 1 },
  { userId: 'stranger-2', email: 'dev@example.test', bot: null },
] as const;

const SHAS = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => c.repeat(40));

let h: Harness;
let store: Store;
/** [connection, repository id] for 2 connections × 2 repositories. */
let repos: Array<{ connection: string; repositoryId: string }>;
let seq = 0;

beforeAll(async () => {
  h = createHarness({ repos: [repo(1), repo(2)] });
  h.addConnection('k1');
  h.addConnection('k2');
  const s = h.handle.sqlite;
  s.prepare(
    `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
     VALUES ('alias-dev', 'dev-1', 'email', 'dev@example.test', 'confirmed', 'manual', '2026-01-01T00:00:00.000Z'),
            ('alias-octo', 'dev-1', 'email', 'octo@example.test', 'suggested', 'provider_email_api', NULL)`,
  ).run();
  const e = h.engine;
  e.start();
  e.requestSync('k1', 'manual');
  e.requestSync('k2', 'manual');
  await e.settled();
  await e.stop();
  store = new Store(h.handle.sqlite);
  repos = (
    s.prepare('SELECT connection_id, id FROM repository ORDER BY connection_id, full_name').all() as Array<{
      connection_id: string;
      id: string;
    }>
  ).map((r) => ({ connection: r.connection_id, repositoryId: r.id }));
});

afterAll(() => h.close());

function clear(): void {
  h.handle.sqlite.exec('DELETE FROM commit_attribution; DELETE FROM commit_observation; DELETE FROM canonical_commit;');
}

beforeEach(clear);

function observe(where: number, sha: string, author: number): void {
  const r = repos[where] as { connection: string; repositoryId: string };
  const a = AUTHORS[author] as (typeof AUTHORS)[number];
  const na = { status: 'not_collected' as const, reason: null };
  writeObservation(store, {
    id: id(Date.parse(NOW) + seq++),
    connectionId: r.connection,
    repositoryId: r.repositoryId,
    sha,
    authorName: null,
    authorEmailNorm: a.email,
    authorUserId: a.userId,
    authorLogin: null,
    authorDisplayName: null,
    authorIsBot: a.bot,
    committerUserId: null,
    committerEmailNorm: null,
    authorDate: { status: 'available', reason: null, value: DATE },
    authorDateRaw: null,
    committerDate: { status: 'available', reason: null, value: DATE },
    providerDate: DATE,
    providerDateKind: 'committer',
    parentShas: [],
    message: { mode: 'not_collected', text: null, len: 0, conventionalType: null },
    coAuthors: { ...na, json: null },
    lines: { ...na, additions: null, deletions: null },
    files: { ...na, changedFiles: null },
    verification: { ...na, verified: null, verifiedReason: null },
    source: { fields: 'full' },
    fetchedAt: NOW,
  });
}

const attribution = () =>
  h.handle.sqlite
    .prepare('SELECT sha, attribution_path FROM commit_attribution WHERE developer_id = ? ORDER BY sha')
    .all('dev-1') as Array<{ sha: string; attribution_path: string }>;

/** The specification: a SHA is attributed iff a non-bot observation matches a confirmed alias. */
function expected(obs: Array<{ sha: number; author: number }>): Array<{ sha: string; attribution_path: string }> {
  const out = new Map<string, string>();
  for (const o of obs) {
    const a = AUTHORS[o.author] as (typeof AUTHORS)[number];
    if (a.bot === 1) continue;
    const sha = SHAS[o.sha] as string;
    const byAccount = a.userId === 'ext-k1' || a.userId === 'ext-k2';
    if (byAccount) out.set(sha, 'provider_account');
    else if (a.email === 'dev@example.test' && !out.has(sha)) out.set(sha, 'email');
  }
  return [...out].sort(([x], [y]) => x.localeCompare(y)).map(([sha, attribution_path]) => ({ sha, attribution_path }));
}

describe('recomputeAttributionAll', () => {
  it('is order-independent over 2 connections × 2 repositories (shuffle property)', () => {
    // Each SHA is observed in a subset of the four repositories; observations of one SHA may disagree on the
    // author (one account per connection, an email in one place only, a bot flag set by one provider only).
    const world = fc
      .uniqueArray(
        fc.record({ where: fc.nat(3), sha: fc.nat(SHAS.length - 1), author: fc.nat(AUTHORS.length - 1) }),
        { selector: (o) => `${o.where}:${o.sha}`, minLength: 1, maxLength: 16 },
      )
      .chain((obs) =>
        fc.tuple(fc.constant(obs), fc.shuffledSubarray(obs, { minLength: obs.length, maxLength: obs.length })),
      );
    fc.assert(
      fc.property(world, ([obs, shuffled]) => {
        const results = [obs, shuffled].map((order) => {
          clear();
          // Interleaved writes and recomputations, as concurrent repo.commits jobs of both connections do.
          for (const o of order) {
            observe(o.where, SHAS[o.sha] as string, o.author);
            recomputeAttributionAll(store, 'dev-1', NOW);
          }
          return attribution();
        });
        expect(results[0]).toEqual(expected(obs));
        expect(results[1]).toEqual(results[0]);
      }),
      { seed: 20261205, numRuns: 100 },
    );
  });

  it('the bot rule and the alias match apply to the same observation', () => {
    const sha = SHAS[0] as string;
    // A bot commit by the developer account and a non-bot observation by a stranger: neither qualifies.
    observe(0, sha, 5);
    observe(2, sha, 4);
    expect(recomputeAttributionAll(store, 'dev-1', NOW)).toEqual({ attributed: 0, unattributed: 0 });
    // A NULL bot flag (unknown) does not exclude a confirmed-email match.
    observe(1, SHAS[1] as string, 6);
    recomputeAttributionAll(store, 'dev-1', NOW);
    expect(attribution()).toEqual([{ sha: SHAS[1], attribution_path: 'email' }]);
  });

  it('removes rows that no longer qualify, keeps manual rows and reports the counts', () => {
    observe(0, SHAS[0] as string, 2);
    observe(1, SHAS[1] as string, 0);
    // A commit by someone else that the user attributed to themself by hand.
    observe(2, SHAS[2] as string, 4);
    h.handle.sqlite
      .prepare("INSERT INTO commit_attribution (developer_id, sha, attribution_path, computed_at) VALUES ('dev-1', ?, 'manual', ?)")
      .run(SHAS[2], NOW);
    expect(recomputeAttributionAll(store, 'dev-1', NOW)).toEqual({ attributed: 3, unattributed: 0 });
    h.handle.sqlite.prepare("UPDATE identity_alias SET status = 'rejected' WHERE id = 'alias-dev'").run();
    try {
      expect(recomputeAttributionAll(store, 'dev-1', NOW)).toEqual({ attributed: 2, unattributed: 1 });
      expect(attribution()).toEqual([
        { sha: SHAS[1], attribution_path: 'provider_account' },
        { sha: SHAS[2], attribution_path: 'manual' },
      ]);
    } finally {
      h.handle.sqlite.prepare("UPDATE identity_alias SET status = 'confirmed' WHERE id = 'alias-dev'").run();
    }
  });

  it('upgrades the path to provider_account when an account-matched observation arrives', () => {
    observe(0, SHAS[0] as string, 2);
    recomputeAttributionAll(store, 'dev-1', NOW);
    expect(attribution()).toEqual([{ sha: SHAS[0], attribution_path: 'email' }]);
    observe(3, SHAS[0] as string, 1);
    recomputeAttributionAll(store, 'dev-1', NOW);
    expect(attribution()).toEqual([{ sha: SHAS[0], attribution_path: 'provider_account' }]);
  });
});
