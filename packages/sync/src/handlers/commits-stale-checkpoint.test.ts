// §12.4 step 5: a complete branch listing drops the checkpoints of branches it no longer contains; an incomplete
// listing drops nothing. Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

async function run(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const streams = (x: Harness) =>
  (
    x.handle.sqlite
      .prepare('SELECT stream FROM sync_checkpoint WHERE repository_id IS NOT NULL ORDER BY stream')
      .all() as Array<{ stream: string }>
  ).map((r) => r.stream);

describe('stale branch checkpoints', () => {
  it('are deleted only after a complete listing', async () => {
    h = createHarness({
      repos: [repo(1)],
      graphs: new Map([
        [
          'r1',
          {
            branches: [
              { name: 'main', tipSha: sha(2) },
              { name: 'feat', tipSha: sha(3) },
            ],
            commits: [commit(1, [], 'ext-k1'), commit(2, [1], 'ext-k1'), commit(3, [1], 'ext-k1')],
          },
        ],
      ]),
    });
    h.addConnection('k1');
    await run(h);
    expect(streams(h)).toEqual(['commits', 'commits@feat', 'commits@main']);

    // The branch is deleted, but the listing breaks off after its first branch: nothing is dropped.
    const g = h.script.graphs?.get('r1');
    if (g === undefined) throw new Error('graph missing');
    g.branches = [{ name: 'main', tipSha: sha(2) }];
    h.script.partialBranches = new Set(['r1']);
    await run(h);
    expect(streams(h)).toEqual(['commits', 'commits@feat', 'commits@main']);

    // A complete listing without the branch drops its checkpoint; the repository checkpoint stays.
    delete h.script.partialBranches;
    await run(h);
    expect(streams(h)).toEqual(['commits', 'commits@main']);
  });
});
