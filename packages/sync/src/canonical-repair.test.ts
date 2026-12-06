// A new sync run first repairs canonical commits: a row left in write order is back in priority order as soon as
// requestSync returns, before any job of the run executes. Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from './test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

describe('canonical commit repair at run start', () => {
  it('fixes a canonical row whose activity date does not follow its observations', async () => {
    h = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(2) }], commits: [commit(1, [], 'ext-k1'), commit(2, [1], 'ext-k1')] }]]),
    });
    h.addConnection('k1');
    h.engine.start();
    h.engine.requestSync('k1', 'manual');
    await h.engine.settled();
    const read = () =>
      h.handle.sqlite.prepare('SELECT activity_at AS at, activity_at_kind AS kind FROM canonical_commit WHERE sha = ?').get(sha(1)) as { at: string; kind: string };
    const good = read();
    await h.engine.stop();
    h.handle.sqlite.prepare("UPDATE canonical_commit SET activity_at = '2001-01-01T00:00:00.000Z', activity_at_kind = 'unknown' WHERE sha = ?").run(sha(1));
    const { deduped } = h.engine.requestSync('k1', 'manual');
    expect(deduped).toBe(false);
    expect(read()).toEqual(good);
  });
});
