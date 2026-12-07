// Co-authored commits end to end (§10.2, P8): a scripted provider emits parsed co-authors (contract 1.2.0
// `CommitDTO.coAuthors`), the real sync stores them on the seen-graph rows, and GET /api/dashboard shows the count on
// the 'Co-authored commits' tile (note 'not included in totals'). The same world synced without co-author information
// gives identical KPIs: the count is never part of a total. Messages are never parsed here: a trailer in a message
// whose commit carries no `coAuthors` is not counted. Synthetic data only (example.com / example.test).
import { capabilities } from '@odw/analytics/test-support';
import { analyticsSettings, type AnalyticsScope } from '@odw/db';
import type { BranchDTO, CommitDTO } from '@odw/provider-sdk';
import { commit, createHarness, repo, sha, type Harness } from '@odw/sync/test-support';
import { DASHBOARD_KPI_ORDER } from '@odw/reports';
import { afterEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';

const DEV_EMAIL = 'dev@example.com';
const PAIR_EMAIL = 'pair@example.com';
/** The connected account's external id (`createHarness().addConnection('k1')` confirms it as a provider_account alias). */
const DEV_ACCOUNT = 'ext-k1';

type CoAuthor = { email: string | null; externalUserId: string | null };

/** A commit by `author` (an external user id) at `iso`, with parsed co-authors unless `coAuthors` is undefined. */
function at(n: number, parents: number[], author: string, iso: string, coAuthors: CoAuthor[] | undefined, message?: string): CommitDTO {
  const c = commit(n, parents, author, message ?? `feat: change ${n}`);
  return {
    ...c,
    author: { ...c.author, email: author === DEV_ACCOUNT ? DEV_EMAIL : `${author}@example.com` },
    authorDate: { status: 'available', value: iso },
    committerDate: { status: 'available', value: iso },
    providerDate: iso,
    ...(coAuthors === undefined ? {} : { coAuthors }),
  } as CommitDTO;
}

const byEmail = (email: string): CoAuthor => ({ email, externalUserId: null });
const byAccount = (id: string): CoAuthor => ({ email: null, externalUserId: id });

/**
 * r1 main: 6(stranger, 2025, names dev) ← 1(dev) ← 2(stranger, names dev by email) ← 3(stranger, names the dev account)
 *   ← 4(stranger, names only a pair) ← 5(dev, names the pair) ← 7(stranger merge of 5 and 9, names dev), with
 *   4 ← 9(stranger, names nobody); feature: 4 ← 8(stranger, names dev; off the default branch).
 * r2 main: 20(dev) ← 21(stranger; a trailer naming dev in the message, but no parsed co-authors).
 */
function graphs(withCoAuthors: boolean): Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }> {
  const co = (list: CoAuthor[]): CoAuthor[] | undefined => (withCoAuthors ? list : undefined);
  const branch = (name: string, tip: number) => ({ name, tipSha: sha(tip) }) as BranchDTO;
  return new Map([
    [
      'r1',
      {
        branches: [branch('main', 7), branch('feature', 8)],
        commits: [
          at(6, [], 'user-s', '2025-12-20T10:00:00.000Z', co([byEmail(DEV_EMAIL)])),
          at(1, [6], DEV_ACCOUNT, '2026-01-05T09:00:00.000Z', co([])),
          at(2, [1], 'user-s', '2026-02-01T10:00:00.000Z', co([byEmail('Dev@Example.com'), byEmail(PAIR_EMAIL)])),
          at(3, [2], 'user-t', '2026-02-10T10:00:00.000Z', co([byAccount(DEV_ACCOUNT)])),
          at(4, [3], 'user-s', '2026-02-20T10:00:00.000Z', co([byEmail(PAIR_EMAIL)])),
          at(5, [4], DEV_ACCOUNT, '2026-03-01T10:00:00.000Z', co([byEmail(PAIR_EMAIL)])),
          at(8, [4], 'user-t', '2026-03-05T10:00:00.000Z', co([byEmail(DEV_EMAIL)])),
          at(9, [4], 'user-t', '2026-03-06T10:00:00.000Z', co([])),
          at(7, [5, 9], 'user-s', '2026-03-10T10:00:00.000Z', co([byEmail(DEV_EMAIL)])),
        ],
      },
    ],
    [
      'r2',
      {
        branches: [branch('main', 21)],
        commits: [
          at(20, [], DEV_ACCOUNT, '2026-04-01T10:00:00.000Z', co([])),
          at(21, [20], 'user-s', '2026-04-02T10:00:00.000Z', undefined, `fix: change 21\n\nCo-authored-by: Dev <${DEV_EMAIL}>`),
        ],
      },
    ],
  ]);
}

interface World {
  h: Harness;
  p: P2Harness;
  cookie: string;
}

const worlds: World[] = [];
afterEach(async () => {
  while (worlds.length > 0) {
    const w = worlds.pop() as World;
    await w.h.engine.stop();
    w.p.close();
    w.h.close();
  }
});

async function syncedWorld(withCoAuthors: boolean, scope: AnalyticsScope): Promise<World> {
  const h = createHarness({ repos: [repo(1), repo(2)], graphs: graphs(withCoAuthors), capabilities: capabilities() });
  h.addConnection('k1');
  h.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
       VALUES ('alias-dev', 'dev-1', 'email', ?, 'confirmed', 'manual', '2026-01-01T00:00:00.000Z')`,
    )
    .run(DEV_EMAIL);
  analyticsSettings.setDefaultScope(h.db, scope);
  const p = createP2Harness({ database: h.handle, syncEngine: h.engine });
  const w: World = { h, p, cookie: '' };
  worlds.push(w);
  w.cookie = await p.signIn();
  h.engine.start();
  h.engine.requestSync('k1', 'manual');
  await h.engine.settled();
  p.clock.advance(h.clock.now().getTime() - p.clock.now().getTime());
  return w;
}

interface DashboardJson {
  state: string;
  kpis: Array<{ id: string; state: unknown }>;
  coAuthored?: { id: string; label: string; note: string; state: unknown; detail: string | null; aboutHref: string };
}

async function dashboard(w: World): Promise<DashboardJson> {
  const res = await w.p.get('/api/dashboard', w.cookie);
  expect(res.status).toBe(200);
  return (await res.json()) as DashboardJson;
}

function seenCoAuthors(h: Harness, n: number): string | null {
  const row = h.handle.sqlite.prepare('SELECT co_authors_json AS j FROM repo_seen_sha WHERE sha = ?').get(sha(n)) as { j: string | null } | undefined;
  if (row === undefined) throw new Error(`commit ${n} was not walked`);
  return row.j;
}

/** Dev's 2026 commits: 1, 5 and 20 (6 is 2025 and someone else's). */
const OWN_2026 = 3;
/** Co-authored in 2026: 2 (email, case-insensitive), 3 (account) and, across all branches, 8; 7 is a merge. */
const EXPECTED: Record<AnalyticsScope, number> = { all_branches: 3, default_branch: 2 };

describe.each(['all_branches', 'default_branch'] as const)('co-authored commits over HTTP (scope %s)', (scope) => {
  it('stores the parsed co-authors, shows the count on its own tile and leaves every total unchanged', async () => {
    const w = await syncedWorld(true, scope);
    expect(JSON.parse(seenCoAuthors(w.h, 2) ?? 'null')).toEqual([
      { e: DEV_EMAIL, u: null },
      { e: PAIR_EMAIL, u: null },
    ]);
    expect(seenCoAuthors(w.h, 1)).toBe('[]');
    expect(seenCoAuthors(w.h, 21)).toBeNull();

    const view = await dashboard(w);
    expect(view.state).toBe('ready');
    // r1's candidate trailers were read; r2's stranger commit carried none (its message trailer is never parsed).
    expect(view.coAuthored).toEqual({
      id: 'co_authored',
      label: 'Co-authored commits',
      note: 'not included in totals',
      state: { kind: 'value', value: EXPECTED[scope], display: String(EXPECTED[scope]) },
      detail: 'trailers read in 1 of 2 repositories',
      aboutHref: '/about-data#co-authored',
    });
    expect(view.kpis).toHaveLength(DASHBOARD_KPI_ORDER.length);
    expect(view.kpis.find((k) => k.id === 'commits')?.state).toEqual({ kind: 'value', value: OWN_2026, display: String(OWN_2026) });

    // The same world without any co-author information: identical KPIs, and the tile is not collected.
    const plain = await dashboard(await syncedWorld(false, scope));
    expect(plain.kpis).toEqual(view.kpis);
    expect(plain.coAuthored?.state).toEqual({ kind: 'not_collected', reason: 'not_synced_yet', cta: { label: 'Run a sync', href: '/sync' } });
  });
});
