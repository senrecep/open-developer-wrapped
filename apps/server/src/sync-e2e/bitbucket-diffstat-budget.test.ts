// Line stats at scale (§16 P4 exit criteria): with the opt-in on, the diffstat backfill of 1000 commits stays within
// 80 % of Bitbucket's 1000 requests/hour (at most 800 requests on the repositories API in any rolling hour of the
// engine clock), and a backfill stopped mid-way resumes on the same database without asking for stored SHAs again.
// The resume guarantee (P4-A22): a SHA whose stats were stored before the stop is never requested again; the only SHAs
// requested twice are those whose read was in flight when the stop aborted it (at most one per running stats job,
// because a stats job reads its SHAs one at a time), and each of them exactly once more.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestClock } from '../test-support/clock.js';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bbSha, bitbucketWorld, type BbWorld, type BbWorldServer } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness, type MemoryCredentialMap } from './harness.js';

const COMMITS = 1000;
const HOUR_MS = 3_600_000;
const BUDGET_PER_HOUR = 800;

/** One repository whose main branch is a line of COMMITS commits by the viewer, each with one changed file. */
function bigWorld(): BbWorld {
  const world = bbMainWorld();
  const base = world.repos[0];
  const mine = base?.commits[0];
  if (base === undefined || mine === undefined) throw new Error('main world has no repository');
  const commits = Array.from({ length: COMMITS }, (_, i) => ({
    ...mine,
    hash: bbSha(0x1000 + i),
    parents: i === 0 ? [] : [bbSha(0x1000 + i - 1)],
    date: new Date(Date.UTC(2026, 1, 1) + i * 60_000).toISOString(),
    message: `feat: change ${i}`,
    diffstat: [{ added: (i % 7) + 1, removed: i % 3 }],
  }));
  world.repos = [{ ...base, branches: { main: bbSha(0x1000 + COMMITS - 1) }, commits, pullRequests: [] }];
  return world;
}

const allShas = () => Array.from({ length: COMMITS }, (_, i) => bbSha(0x1000 + i));

/** Records the engine-clock instant of every repositories-API request and the SHA of every diffstat read. */
function track(
  server: BbWorldServer,
  clockNow: () => number,
  onDiffstat?: (count: number) => void,
): { repoTimes: number[]; diffstats: string[] } {
  const out = { repoTimes: [] as number[], diffstats: [] as string[] };
  server.intercept = (path) => {
    if (path.startsWith('/2.0/repositories/')) out.repoTimes.push(clockNow());
    if (path.includes('/diffstat/')) {
      out.diffstats.push(path.split('/').at(-1) ?? '');
      onDiffstat?.(out.diffstats.length);
    }
    return undefined;
  };
  return out;
}

/** The most requests inside any window [t, t + HOUR_MS) that starts at a request. */
function maxPerRollingHour(times: readonly number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  let max = 0;
  let j = 0;
  for (let i = 0; i < sorted.length; i++) {
    while (j < sorted.length && (sorted[j] as number) < (sorted[i] as number) + HOUR_MS) j++;
    max = Math.max(max, j - i);
  }
  return max;
}

const storedStats = (h: E2eHarness) =>
  new Set(
    (h.handle.sqlite.prepare("SELECT sha FROM commit_observation WHERE lines_status = 'available'").all() as Array<{ sha: string }>).map((r) => r.sha),
  );

let open: E2eHarness[] = [];
let dirs: string[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  open = [];
  dirs = [];
});

describe('Bitbucket diffstat backfill of 1000 commits', () => {
  it('stays at or under 800 repositories-API requests in any rolling hour and stores every commit once', async () => {
    const world = bigWorld();
    const server = bitbucketWorld(world);
    const h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    open.push(h);
    const seen = track(server, () => h.clock.now().getTime());
    const cookie = await h.signIn();
    const connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
    expect(seen.diffstats).toEqual([]);

    const optIns = (await (await h.get(`/api/connections/${connection.id}/opt-ins`, cookie)).json()) as { optIns: Array<{ pendingItems: number }> };
    expect(optIns.optIns[0]?.pendingItems).toBe(COMMITS);
    const put = await h.send('PUT', `/api/connections/${connection.id}/opt-ins/commitStats`, { enabled: true }, cookie);
    expect(put.status).toBe(200);
    await h.engine.settled();

    expect(h.unmatched).toEqual([]);
    expect(seen.diffstats).toHaveLength(COMMITS);
    expect(new Set(seen.diffstats)).toEqual(new Set(allShas()));
    expect(storedStats(h)).toEqual(new Set(allShas()));
    expect(maxPerRollingHour(seen.repoTimes)).toBeLessThanOrEqual(BUDGET_PER_HOUR);
    // More than 800 requests cannot fit in one hour of engine time: the governor made the backfill wait.
    expect(seen.repoTimes.length).toBeGreaterThan(BUDGET_PER_HOUR);
    expect(Math.max(...seen.repoTimes) - Math.min(...seen.repoTimes)).toBeGreaterThanOrEqual(HOUR_MS);
    const jobs = h.engine.view({ connectionId: connection.id }).jobs;
    expect(jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, state: j.state }))).toEqual([]);
  }, 120_000);

  it('resumes after a stop on the same database without requesting stored SHAs again', async () => {
    const world = bigWorld();
    const dataDir = mkdtempSync(join(tmpdir(), 'odw-bb-resume-'));
    dirs.push(dataDir);
    const clock = createTestClock();
    const credentialMap: MemoryCredentialMap = new Map();

    const server1 = bitbucketWorld(world);
    const h1 = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server1.handler], dataDir, clock, credentialMap });
    // Stop the engine (as a process exit would) once 300 diffstats were read; the in-flight reads are aborted. The
    // number of stats jobs running at that instant bounds how many reads the stop can cut off.
    let stopping: Promise<void> | undefined;
    let runningStatsJobs = -1;
    let inFlightAtStop: string[] = [];
    const seen1 = track(server1, () => clock.now().getTime(), (count) => {
      if (count !== 300) return;
      runningStatsJobs = (
        h1.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM sync_job WHERE type = 'commit.stats' AND state = 'running'").get() as { n: number }
      ).n;
      // Reads sent but not stored at this instant: the ones the stop is about to cut off.
      const stored = storedStats(h1);
      inFlightAtStop = seen1.diffstats.filter((s) => !stored.has(s)).sort();
      stopping = h1.engine.stop();
    });
    const cookie = await h1.signIn();
    const connection = await h1.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h1.engine.settled();
    const put = await h1.send('PUT', `/api/connections/${connection.id}/opt-ins/commitStats`, { enabled: true }, cookie);
    expect(put.status).toBe(200);
    for (let spins = 0; stopping === undefined && spins < 100_000; spins++) await new Promise<void>((r) => setImmediate(r));
    expect(stopping).toBeDefined();
    await stopping;
    await h1.close();
    expect(seen1.diffstats.length).toBeLessThan(COMMITS);

    const server2 = bitbucketWorld(world);
    const h2 = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server2.handler], dataDir, clock, credentialMap });
    open.push(h2);
    const storedAtStop = storedStats(h2);
    expect(storedAtStop.size).toBeGreaterThan(0);
    const seen2 = track(server2, () => clock.now().getTime());
    const cookie2 = await h2.signIn();
    const res = await h2.post(`/api/connections/${connection.id}/sync`, {}, cookie2);
    expect([200, 202]).toContain(res.status);
    await h2.engine.settled();

    expect(h2.unmatched).toEqual([]);
    // No SHA whose stats were stored before the stop is asked for again.
    expect(seen2.diffstats.filter((s) => storedAtStop.has(s))).toEqual([]);
    // The repeats are exactly the reads the stop cut off (sent in the first run, never stored), each asked once more.
    // They are among the reads in flight when the stop came (a read whose response had already arrived is still
    // stored): no read started after the stop, and at most one was in flight per running stats job, which reads its
    // SHAs one at a time.
    expect(new Set(seen1.diffstats).size).toBe(seen1.diffstats.length);
    const cutOff = seen1.diffstats.filter((s) => !storedAtStop.has(s)).sort();
    const repeated = seen2.diffstats.filter((s) => seen1.diffstats.includes(s)).sort();
    expect(repeated).toEqual(cutOff);
    expect(cutOff.length).toBeGreaterThanOrEqual(1);
    expect(cutOff.every((s) => inFlightAtStop.includes(s))).toBe(true);
    expect(runningStatsJobs).toBeGreaterThanOrEqual(1);
    expect(inFlightAtStop.length).toBeLessThanOrEqual(runningStatsJobs);
    expect(new Set(seen2.diffstats).size).toBe(seen2.diffstats.length);
    expect(new Set([...seen1.diffstats, ...seen2.diffstats])).toEqual(new Set(allShas()));
    expect(storedStats(h2)).toEqual(new Set(allShas()));
  }, 120_000);
});
