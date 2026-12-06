// repo_seen_sha.co_authors_json (P8): the page upsert stores CommitDTO.coAuthors as normalised `{e, u}` entries,
// '[]' for parsed-and-none, NULL for no information, and never overwrites parsed data with NULL. Synthetic data only.
import type { CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../store.js';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';
import { coAuthorsJson, MAX_STORED_CO_AUTHORS, storePage } from './commit-rows.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.engine.stop();
  h?.close();
  h = undefined;
});

const withCoAuthors = (c: CommitDTO, coAuthors: CommitDTO['coAuthors']): CommitDTO =>
  ({ ...c, ...(coAuthors !== undefined ? { coAuthors } : {}) }) as CommitDTO;

const stored = (x: Harness, n: number): unknown =>
  (x.handle.sqlite.prepare('SELECT co_authors_json AS c FROM repo_seen_sha WHERE sha = ?').get(sha(n)) as { c: unknown } | undefined)?.c;

describe('coAuthorsJson', () => {
  it('maps undefined to NULL, an empty list to [] and normalises, dedupes and caps entries', () => {
    expect(coAuthorsJson(commit(1, [], 'ext-k1'))).toBeNull();
    expect(coAuthorsJson(withCoAuthors(commit(1, [], 'ext-k1'), []))).toBe('[]');
    expect(
      coAuthorsJson(
        withCoAuthors(commit(1, [], 'ext-k1'), [
          { email: ' Pair@Example.TEST ', externalUserId: null },
          { email: 'pair@example.test', externalUserId: null },
          { email: null, externalUserId: 'ext-9' },
          { email: null, externalUserId: null },
          { email: '', externalUserId: '' },
        ]),
      ),
    ).toBe(JSON.stringify([{ e: 'pair@example.test', u: null }, { e: null, u: 'ext-9' }]));
    const many = Array.from({ length: MAX_STORED_CO_AUTHORS + 5 }, (_, i) => ({ email: `dev${i}@example.test`, externalUserId: null }));
    const parsed = JSON.parse(coAuthorsJson(withCoAuthors(commit(1, [], 'ext-k1'), many)) as string) as unknown[];
    expect(parsed).toHaveLength(MAX_STORED_CO_AUTHORS);
    expect(parsed[0]).toEqual({ e: 'dev0@example.test', u: null });
  });
});

describe('repo.commits stores co-authors', () => {
  it('writes the column from the walk and keeps parsed data when a later page has none', async () => {
    const commits = [
      commit(1, [], 'ext-k1'),
      withCoAuthors(commit(2, [1], 'ext-k1'), []),
      withCoAuthors(commit(3, [2], 'ext-k1'), [{ email: 'Pair@Example.test', externalUserId: 'ext-7' }]),
    ];
    const x = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(3) }], commits }]]),
    });
    h = x;
    x.addConnection('k1');
    x.engine.start();
    x.engine.requestSync('k1', 'manual');
    await x.engine.settled();
    expect(stored(x, 1)).toBeNull();
    expect(stored(x, 2)).toBe('[]');
    expect(stored(x, 3)).toBe(JSON.stringify([{ e: 'pair@example.test', u: 'ext-7' }]));
    // No commit message lands in the column.
    expect(String(stored(x, 3))).not.toContain('feat');

    // The same commits again, now without co-author information: parsed data survives, NULL stays NULL.
    const repoId = (x.handle.sqlite.prepare('SELECT id FROM repository').get() as { id: string }).id;
    const store = new Store(x.handle.sqlite);
    storePage({ store, runId: null }, repoId, [commit(1, [], 'ext-k1'), commit(2, [1], 'ext-k1'), commit(3, [2], 'ext-k1')]);
    expect(stored(x, 1)).toBeNull();
    expect(stored(x, 2)).toBe('[]');
    expect(stored(x, 3)).toBe(JSON.stringify([{ e: 'pair@example.test', u: 'ext-7' }]));
    // Newly parsed data replaces the earlier list.
    storePage({ store, runId: null }, repoId, [withCoAuthors(commit(1, [], 'ext-k1'), [{ email: null, externalUserId: 'ext-8' }])]);
    expect(stored(x, 1)).toBe(JSON.stringify([{ e: null, u: 'ext-8' }]));
  });
});
