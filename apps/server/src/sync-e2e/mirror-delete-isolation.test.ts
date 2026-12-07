// Deleting one copy of a mirrored repository's data (DELETE /api/connections/:id?data=delete) leaves the shared
// canonical commits exactly as the surviving connection would have stored them on its own: no line sums, activity
// instant or date kind that only the deleted connection supplied stays behind (docs/privacy.md, "Delete data").
import { AUTH_METHOD, githubProvider } from '@odw/provider-github';
import { describe, expect, it } from 'vitest';
import { BB_USERNAME, LOGIN, METHOD_IDS, MIRROR_ONLY_SHA, MIRROR_SHARED_SHAS, PROVIDER_IDS, bbMirrorWorld, bitbucketWorld, loadExchanges, syntheticToken } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness, type E2eProviderSetup, type TokenConnectBody } from './harness.js';

/** `first` is the GitHub copy, `second` the Bitbucket copy of the mirrored repository. */
type Side = 'first' | 'second';

const canonicalRows = (h: E2eHarness): unknown[] =>
  h.handle.sqlite.prepare('SELECT * FROM canonical_commit ORDER BY sha').all();

/** Syncs the given sides on a fresh database, optionally deletes one side's data, and returns the canonical commits. */
async function run(sides: readonly Side[], deleteSide?: Side): Promise<unknown[]> {
  const world = bbMirrorWorld();
  const server = bitbucketWorld(world);
  const providers: E2eProviderSetup[] = sides.map((s) =>
    s === 'first'
      ? { providerId: PROVIDER_IDS.github, exchanges: loadExchanges(), graphqlDocuments: githubProvider.graphqlDocuments ?? {} }
      : { providerId: PROVIDER_IDS.bitbucket },
  );
  let h: E2eHarness | undefined;
  try {
    h = await createE2eHarness({ providers, handlers: [server.handler] });
    const cookie = await h.signIn();
    const bodies: TokenConnectBody[] = sides.map((s) =>
      s === 'first'
        ? { provider: PROVIDER_IDS.github, authMethodId: AUTH_METHOD.fineGrained, token: syntheticToken(), resourceOwner: LOGIN }
        : { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME },
    );
    const connections = await h.connectAll(cookie, bodies);
    await h.engine.settled();
    expect(h.unmatched).toEqual([]);
    if (deleteSide !== undefined) {
      const target = connections[sides.indexOf(deleteSide)];
      if (target === undefined) throw new Error('no connection to delete');
      const res = await h.send('DELETE', `/api/connections/${target.id}?data=delete`, undefined, cookie);
      expect(res.status).toBe(200);
    }
    return canonicalRows(h);
  } finally {
    await h?.close();
  }
}

describe('deleting one copy of a mirrored repository', () => {
  it('leaves the shared canonical commits as the surviving connection alone stores them', async () => {
    const bitbucketOnly = await run(['second']);
    const afterGithubDelete = await run(['first', 'second'], 'first');
    // The fixture shares commits whose GitHub copy carries sums and an author date that Bitbucket does not supply.
    const both = await run(['first', 'second']);
    expect(both).not.toEqual(bitbucketOnly);
    expect(afterGithubDelete).toEqual(bitbucketOnly);
    expect((afterGithubDelete as Array<{ sha: string }>).map((r) => r.sha).sort()).toEqual([...MIRROR_SHARED_SHAS, MIRROR_ONLY_SHA].sort());
  }, 120_000);

  it('leaves them as the GitHub connection alone stores them when the Bitbucket copy is deleted', async () => {
    const githubOnly = await run(['first']);
    const afterBitbucketDelete = await run(['first', 'second'], 'second');
    expect(afterBitbucketDelete).toEqual(githubOnly);
  }, 120_000);
});
