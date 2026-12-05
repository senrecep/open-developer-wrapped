// The contributed-repositories pass (report Decision 1, §12.6): window from the earliest wanted year, unknown
// repositories read by name and synced, unreadable ones as coverage rows, `outside_token_owner` for an owner-scoped
// token, restricted counts in the coverage report. Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

const TZ = 'Pacific/Kiritimati';

const upstream = repo(9, {
  fullName: 'octo-org/upstream',
  name: 'upstream',
  owner: { externalOwnerId: 'o2', kind: 'organization', login: 'octo-org' },
});

function setup(authMethodId = 'pat'): Harness {
  const x = createHarness({
    repos: [repo(1)],
    graphs: new Map([
      ['r1', { branches: [{ name: 'main', tipSha: sha(1) }], commits: [commit(1, [], 'ext-k1')] }],
      ['r9', { branches: [{ name: 'main', tipSha: sha(2) }], commits: [commit(2, [], 'ext-k1')] }],
    ]),
    contributed: {
      items: [
        { fullName: 'octo-org/upstream', externalRepositoryId: 'r9', isPrivate: false, source: 'contributions' },
        { fullName: 'octo-org/private-x', isPrivate: true, source: 'contributions' },
        { fullName: 'OctoCat/gone', isPrivate: null, source: 'contributions' },
      ],
      outside: [upstream],
    },
    calendar: { days: [], restrictedContributionsCount: 7 },
  });
  x.addConnection('k1', { authMethodId });
  x.handle.sqlite.prepare('UPDATE developer SET timezone = ? WHERE id = ?').run(TZ, 'dev-1');
  return x;
}

async function run(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const unreachable = (x: Harness) =>
  [...x.engine.coverage('k1').unreachable].sort((a, b) => a.fullName.localeCompare(b.fullName));

const repoCommitJobs = (x: Harness, fullName: string) =>
  (
    x.handle.sqlite
      .prepare(
        `SELECT COUNT(*) AS n FROM sync_job j JOIN repository r ON r.id = json_extract(j.payload_json, '$.repositoryId')
          WHERE j.type = 'repo.commits' AND r.full_name = ?`,
      )
      .get(fullName) as { n: number }
  ).n;

describe('contributed repositories pass', () => {
  it('lists from 1 January (local) of the earliest wanted year to now', async () => {
    h = setup();
    await run(h);
    const now = h.clock.now().toISOString();
    // Initial range: the previous local year, 2025-01-01 in UTC+14.
    expect(h.script.contributedCalls?.[0]).toBe(`list 2024-12-31T10:00:00.000Z..${now}`);
    // A repository whose range was moved back into 2023 widens the window to the whole of 2023.
    h.handle.sqlite
      .prepare("UPDATE sync_checkpoint SET range_start = '2023-06-15T00:00:00.000Z' WHERE stream = 'commits'")
      .run();
    h.script.contributedCalls = [];
    await run(h);
    expect(h.script.contributedCalls[0]).toBe(`list 2022-12-31T10:00:00.000Z..${h.clock.now().toISOString()}`);
  });

  it('syncs readable unknown repositories, reports unreadable ones and the restricted count', async () => {
    h = setup();
    await run(h);
    expect(h.handle.sqlite.prepare("SELECT access_state, source_json FROM repository WHERE full_name = 'octo-org/upstream'").get()).toEqual({
      access_state: 'accessible',
      source_json: '["contributions"]',
    });
    expect(repoCommitJobs(h, 'octo-org/upstream')).toBe(1);
    expect(h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM repo_seen_sha WHERE sha = ?').get(sha(2))).toEqual({ n: 1 });
    // A classic token: an unreadable repository is not found or not accessible, whoever owns it.
    expect(unreachable(h)).toEqual([
      { fullName: 'octo-org/private-x', reason: 'not_found_or_no_access', source: 'contributions' },
      { fullName: 'OctoCat/gone', reason: 'not_found_or_no_access', source: 'contributions' },
    ]);
    // One row per wanted calendar year (the previous and the current local year), stored by connection.calendar.
    expect(h.engine.coverage('k1').restricted).toEqual([
      { year: 2025, count: 7 },
      { year: 2026, count: 7 },
    ]);
  });

  it('an owner-scoped token reports other owners’ unreadable repositories as outside_token_owner', async () => {
    h = setup('fine_grained_pat');
    await run(h);
    expect(unreachable(h)).toEqual([
      { fullName: 'octo-org/private-x', reason: 'outside_token_owner', source: 'contributions' },
      // The token owner's own repository (owner compared case-insensitively) is simply not found.
      { fullName: 'OctoCat/gone', reason: 'not_found_or_no_access', source: 'contributions' },
    ]);
    // A public repository of another owner is still readable and synced.
    expect(repoCommitJobs(h, 'octo-org/upstream')).toBe(1);
  });

  it('a contributed repository the user excluded is not walked', async () => {
    h = setup();
    await run(h);
    h.handle.sqlite.prepare("UPDATE repository SET excluded_by_user = 1 WHERE full_name = 'octo-org/upstream'").run();
    await run(h);
    expect(repoCommitJobs(h, 'octo-org/upstream')).toBe(1);
    expect(repoCommitJobs(h, 'octocat/repo-1')).toBe(2);
  });
});
