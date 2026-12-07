// The same repository mirrored on two providers: three runs on fresh databases (first provider only, second only,
// both). Commits are counted once per SHA: each provider's count is the same alone and combined, the combined total is
// the union, and the dashboard counts the union. Connection order is provider priority: the copy connected first is
// the one a shared commit is credited through.
import { AUTH_METHOD, githubProvider } from '@odw/provider-github';
import { describe, expect, it } from 'vitest';
import {
  BB_USERNAME,
  LOGIN,
  METHOD_IDS,
  MIRROR_ONLY_SHA,
  MIRROR_SHARED_SHAS,
  PROVIDER_IDS,
  bbMirrorWorld,
  bitbucketWorld,
  loadExchanges,
  syntheticToken,
} from './fixtures/index.js';
import { createE2eHarness, type E2eHarness, type E2eProviderSetup, type TokenConnectBody } from './harness.js';

type Side = 'first' | 'second';

interface RunResult {
  perProvider: Record<string, string[]>;
  total: string[];
  dashboardCommits: number | undefined;
  /** activity_at_kind of the shared commits' canonical rows. */
  sharedKinds: string[];
  connections: Array<{ id: string; provider: string; createdAt: string }>;
}

async function run(sides: readonly Side[]): Promise<RunResult> {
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
    const perProvider: Record<string, string[]> = {};
    for (const p of [PROVIDER_IDS.github, PROVIDER_IDS.bitbucket]) {
      perProvider[p] = (
        h.handle.sqlite
          .prepare('SELECT DISTINCT o.sha FROM commit_observation o JOIN provider_connection c ON c.id = o.connection_id WHERE c.provider = ? ORDER BY o.sha')
          .all(p) as Array<{ sha: string }>
      ).map((r) => r.sha);
    }
    const total = (h.handle.sqlite.prepare('SELECT sha FROM canonical_commit ORDER BY sha').all() as Array<{ sha: string }>).map((r) => r.sha);
    const view = (await (await h.get('/api/dashboard?year=2026', cookie)).json()) as { kpis: Array<{ id: string; state: { kind: string; value?: number; lowerBound?: number } }> };
    // The first provider's fixture holds a repository that no longer resolves, so its count is a lower bound.
    const state = view.kpis.find((k) => k.id === 'commits')?.state;
    const dashboardCommits = state?.value ?? state?.lowerBound;
    const sharedKinds = (
      h.handle.sqlite.prepare(`SELECT activity_at_kind AS kind FROM canonical_commit WHERE sha IN (?, ?) ORDER BY sha`).all(...MIRROR_SHARED_SHAS) as Array<{ kind: string }>
    ).map((r) => r.kind);
    return { perProvider, total, dashboardCommits, sharedKinds, connections: connections.map((c) => ({ id: c.id, provider: c.provider, createdAt: c.createdAt })) };
  } finally {
    await h?.close();
  }
}

describe('a repository mirrored on two providers', () => {
  const shared = [...MIRROR_SHARED_SHAS].sort();
  const union = [...MIRROR_SHARED_SHAS, MIRROR_ONLY_SHA].sort();

  it('counts each provider the same alone and combined, and the union once', async () => {
    const first = await run(['first']);
    const second = await run(['second']);
    const both = await run(['first', 'second']);
    expect(first.perProvider[PROVIDER_IDS.github]).toEqual(shared);
    expect(second.perProvider[PROVIDER_IDS.bitbucket]).toEqual(union);
    expect(both.perProvider[PROVIDER_IDS.github]).toEqual(first.perProvider[PROVIDER_IDS.github]);
    expect(both.perProvider[PROVIDER_IDS.bitbucket]).toEqual(second.perProvider[PROVIDER_IDS.bitbucket]);
    expect(first.total).toEqual(shared);
    expect(second.total).toEqual(union);
    expect(both.total).toEqual(union);
    expect([first.dashboardCommits, second.dashboardCommits, both.dashboardCommits]).toEqual([shared.length, union.length, union.length]);
    // Connection order is priority: the first connection is created strictly earlier.
    expect(both.connections.map((c) => c.provider)).toEqual([PROVIDER_IDS.github, PROVIDER_IDS.bitbucket]);
    expect(Date.parse(both.connections[0]?.createdAt ?? '')).toBeLessThan(Date.parse(both.connections[1]?.createdAt ?? ''));
    // The activity date is the author date of the first observation (priority order) that has one, as analytics
    // buildCanonical picks it: Bitbucket supplies no author date, so the GitHub copy's author date wins whichever
    // connection was created first.
    expect(both.sharedKinds).toEqual(['author', 'author']);
    const reversed = await run(['second', 'first']);
    expect(reversed.total).toEqual(union);
    expect(reversed.sharedKinds).toEqual(['author', 'author']);
  }, 30_000);
});
