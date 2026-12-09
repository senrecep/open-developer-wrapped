// P1.5 job leases: engines in separate processes (here: separate database handles and clocks over one file) never
// run a job twice at once, a killed worker's job is resumed from its cursor once its lease expires, a graceful stop
// hands the job back without spending an attempt, and a cancellation from another process stops the owner.
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeClock, type FakeClock } from '@odw/provider-sdk/testkit';
import { commit, createHarness, repo, sha, silentLogger, type Harness } from './test-support/index.js';
import type { TestableSyncEngine } from './types.js';

const START = '2026-06-01T00:00:00.000Z';
const LEASE = { ttlMs: 60_000, heartbeatMs: 15_000, pollMs: 1_000, cancelWaitMs: 30_000 };
const harnesses: Harness[] = [];
const engines: TestableSyncEngine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
  for (const x of harnesses.splice(0)) x.close();
});

function graphs() {
  return new Map([
    [
      'r1',
      {
        branches: [
          { name: 'main', tipSha: sha(6) },
          { name: 'feat', tipSha: sha(7) },
        ],
        commits: [
          ...[1, 2, 3, 4, 5, 6].map((n) => commit(n, n === 1 ? [] : [n - 1], n % 3 === 0 ? 'someone-else' : 'ext-k1')),
          commit(7, [4], 'ext-k1'),
        ],
      },
    ],
  ]);
}

function setup(): Harness {
  const x = createHarness({ repos: [repo(1)], graphs: graphs() });
  x.addConnection('k1');
  harnesses.push(x);
  return x;
}

function snapshot(x: Harness) {
  const q = (sql: string) => x.handle.sqlite.prepare(sql).all();
  return {
    seen: q(
      `SELECT sha, parents_json, author_user_id, closed, old_run, is_boundary, reachable, on_default_branch
         FROM repo_seen_sha ORDER BY sha`,
    ),
    observations: q('SELECT sha, author_user_id, provider_date, source_json FROM commit_observation ORDER BY sha'),
    canonical: q('SELECT sha, activity_at, is_merge FROM canonical_commit ORDER BY sha'),
    attribution: q('SELECT developer_id, sha, attribution_path FROM commit_attribution ORDER BY sha'),
    checkpoints: q(
      `SELECT stream, cursor, query_hash, status, walk_mode, last_tip_sha, restart_count, incomplete_runs
         FROM sync_checkpoint WHERE repository_id IS NOT NULL ORDER BY stream`,
    ),
    issues: q('SELECT code, stream FROM sync_issue WHERE resolved_at IS NULL ORDER BY code, stream'),
    counts: q(
      `SELECT (SELECT COUNT(*) FROM repo_seen_sha) AS seen, (SELECT COUNT(*) FROM commit_observation) AS obs,
              (SELECT COUNT(*) FROM canonical_commit) AS canonical, (SELECT COUNT(*) FROM commit_attribution) AS attributed`,
    ),
  };
}

async function reference(): Promise<ReturnType<typeof snapshot>> {
  const r = setup();
  r.engine.start();
  r.engine.requestSync('k1', 'initial');
  await r.engine.settled();
  return snapshot(r);
}

const tick = () => new Promise<void>((r) => setImmediate(r));

function openJobs(x: Harness): number {
  return (
    x.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM sync_job WHERE state IN ('queued','running','waiting','retry_scheduled')")
      .get() as { n: number }
  ).n;
}

/** Moves the given clocks forward one poll at a time until `done()` holds (bounded). */
async function drive(clocks: FakeClock[], done: () => boolean, stepMs = 1_000, maxSteps = 500): Promise<void> {
  for (let i = 0; i < maxSteps && !done(); i++) {
    for (const c of clocks) c.advance(stepMs);
    for (let k = 0; k < 5; k++) await tick();
  }
  expect(done()).toBe(true);
}

function job(x: Harness, id: string) {
  return x.handle.sqlite
    .prepare('SELECT state, attempt, lease_owner, lease_expires_at FROM sync_job WHERE id = ?')
    .get(id) as { state: string; attempt: number; lease_owner: string | null; lease_expires_at: string | null };
}

/** Blocks the first engine that reaches page 1 of main's graph walk until its signal aborts. */
function blockMainPage1(h: Harness): { reached: Promise<void>; release: () => void } {
  let block = true;
  let reached!: () => void;
  const p = new Promise<void>((r) => (reached = r));
  h.script.beforeCommitsPage = (info, signal) => {
    if (!block || info.ref !== 'main' || info.fields !== 'graph' || info.page !== 1) return undefined;
    reached();
    return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  return { reached: p, release: () => (block = false) };
}

function runningJobId(h: Harness): string {
  const rows = h.handle.sqlite.prepare("SELECT id FROM sync_job WHERE state = 'running'").all() as Array<{ id: string }>;
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

describe('job leases', () => {
  it('two workers on one database file never run a job at the same time and end like one engine', async () => {
    const ref = setup();
    const refCalls = new Map<string, number>();
    ref.script.beforeCommitsPage = async (info) => {
      const k = `${info.repo}|${info.ref}|${info.fields}|${info.page}`;
      refCalls.set(k, (refCalls.get(k) ?? 0) + 1);
      await tick();
    };
    ref.engine.start();
    ref.engine.requestSync('k1', 'initial');
    await ref.engine.settled();

    const h = setup();
    const inFlight = new Set<string>();
    const overlaps: string[] = [];
    const calls = new Map<string, number>();
    h.script.beforeCommitsPage = async (info) => {
      const k = `${info.repo}|${info.ref}|${info.fields}|${info.page}`;
      calls.set(k, (calls.get(k) ?? 0) + 1);
      if (inFlight.has(k)) overlaps.push(k);
      inFlight.add(k);
      for (let i = 0; i < 3; i++) await tick();
      inFlight.delete(k);
    };
    const clockB = createFakeClock(START);
    const a = h.newEngine({ maxParallel: 4 }, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    const b = h.newEngine({ maxParallel: 4 }, undefined, { db: h.openHandle().db, clock: clockB, lease: { owner: 'worker-b', ...LEASE } });
    engines.push(a, b);
    a.start();
    b.start();
    a.requestSync('k1', 'initial');
    await drive([h.clock, clockB], () => openJobs(h) === 0);
    await Promise.all([a.settled(), b.settled()]);

    expect(overlaps).toEqual([]);
    expect(calls).toEqual(refCalls);
    expect(snapshot(h)).toEqual(snapshot(ref));
    // Every job ran once, and no lease is left behind.
    const jobs = h.handle.sqlite.prepare('SELECT state, attempt, lease_owner FROM sync_job').all() as Array<{
      state: string;
      attempt: number;
      lease_owner: string | null;
    }>;
    expect(jobs.length).toBeGreaterThan(1);
    for (const j of jobs) expect(j).toEqual({ state: 'succeeded', attempt: 1, lease_owner: null });
  });

  it('a live lease is renewed by its heartbeat and never taken over', async () => {
    const h = setup();
    const gate = blockMainPage1(h);
    const a = h.newEngine({ maxParallel: 1 }, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    const clockB = createFakeClock(START);
    const b = h.newEngine(undefined, undefined, { db: h.openHandle().db, clock: clockB, lease: { owner: 'worker-b', ...LEASE } });
    engines.push(a, b);
    a.start();
    a.requestSync('k1', 'initial');
    await gate.reached;
    const id = runningJobId(h);
    const first = job(h, id).lease_expires_at!;
    b.start();
    // Five minutes pass on both: A's heartbeat keeps its lease ahead of B's clock, so B never claims the job.
    for (let i = 0; i < 300; i++) {
      h.clock.advance(1_000);
      clockB.advance(1_000);
      for (let k = 0; k < 3; k++) await tick();
      expect(job(h, id)).toMatchObject({ state: 'running', lease_owner: 'worker-a' });
    }
    expect(job(h, id).lease_expires_at! > first).toBe(true);
    expect(Date.parse(job(h, id).lease_expires_at!)).toBeGreaterThan(Date.parse(START) + 300_000);
  });

  it('a worker killed mid-walk: another resumes from the stored cursor after the lease expires, with unchanged counts', async () => {
    const expected = await reference();
    const h = setup();
    h.script.commitQueries = [];
    const gate = blockMainPage1(h);
    // A runs one job at a time and its clock is frozen: once blocked it does nothing more, like a killed process.
    const a = h.newEngine({ maxParallel: 1 }, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    engines.push(a);
    a.start();
    a.requestSync('k1', 'initial');
    await gate.reached;
    const id = runningJobId(h);
    expect(job(h, id)).toMatchObject({ state: 'running', attempt: 1, lease_owner: 'worker-a' });
    expect(h.count('repo_seen_sha')).toBe(2);
    gate.release();

    const clockB = createFakeClock(START);
    const b = h.newEngine(undefined, undefined, { db: h.openHandle().db, clock: clockB, lease: { owner: 'worker-b', ...LEASE } });
    engines.push(b);
    b.start();
    // Until the lease expires the job stays A's.
    await drive([clockB], () => clockB.now().getTime() >= Date.parse(START) + 59_000);
    expect(job(h, id)).toMatchObject({ state: 'running', lease_owner: 'worker-a' });
    await drive([clockB], () => openJobs(h) === 0);
    await b.settled();

    // The interrupted attempt continued: no attempt was spent on the takeover.
    expect(job(h, id)).toEqual({ state: 'succeeded', attempt: 1, lease_owner: null, lease_expires_at: null });
    expect(snapshot(h)).toEqual(expected);
    expect((h.script.commitQueries ?? []).filter((q) => q.ref === 'main' && q.fields === 'graph')).toEqual([
      { ref: 'main', fields: 'graph' },
      { ref: 'main', fields: 'graph', cursor: '2' },
    ]);

    // The stalled worker wakes up: its heartbeat finds the lease gone and it stops without writing anything.
    h.clock.advance(LEASE.heartbeatMs);
    for (let k = 0; k < 10; k++) await tick();
    await a.settled();
    expect(job(h, id)).toEqual({ state: 'succeeded', attempt: 1, lease_owner: null, lease_expires_at: null });
    expect(snapshot(h)).toEqual(expected);
  });

  it('a worker whose lease was taken over cannot commit its page: the lease check refuses the write and it stops', async () => {
    const expected = await reference();
    const h = setup();
    h.script.commitQueries = [];
    // Page 1 of main's graph walk is held twice: first for A (which already stored page 0), then for B (which took the
    // job over after A's lease expired and resumes from A's stored cursor). Each gate resolves only on release.
    const gates = [0, 1].map(() => {
      let reached!: () => void;
      let release!: () => void;
      return { reached: new Promise<void>((r) => (reached = r)), onReach: () => reached(), open: new Promise<void>((r) => (release = r)), release: () => release() };
    });
    let page1Calls = 0;
    h.script.beforeCommitsPage = (info) => {
      if (info.ref !== 'main' || info.fields !== 'graph' || info.page !== 1) return undefined;
      const gate = gates[page1Calls++];
      if (gate === undefined) return undefined;
      gate.onReach();
      return gate.open;
    };
    // A's clock is frozen: its heartbeat never notices the takeover, only the write-time lease check can.
    const a = h.newEngine({ maxParallel: 1 }, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    engines.push(a);
    a.start();
    a.requestSync('k1', 'initial');
    await gates[0]!.reached;
    const id = runningJobId(h);
    expect(h.count('repo_seen_sha')).toBe(2);

    // Time travel for B only: A's lease runs out, B claims the job and blocks on the same page.
    const clockB = createFakeClock(START);
    const b = h.newEngine(undefined, undefined, { db: h.openHandle().db, clock: clockB, lease: { owner: 'worker-b', ...LEASE } });
    engines.push(b);
    b.start();
    await drive([clockB], () => job(h, id).lease_owner === 'worker-b');
    await gates[1]!.reached;
    expect(job(h, id)).toMatchObject({ state: 'running', attempt: 1, lease_owner: 'worker-b' });
    const queriesBefore = (h.script.commitQueries ?? []).length;

    // A wakes up holding page 1: its page commit is rejected, nothing is written, and it asks the provider for nothing more.
    gates[0]!.release();
    for (let k = 0; k < 20; k++) await tick();
    await a.settled();
    expect(h.count('repo_seen_sha')).toBe(2);
    expect(job(h, id)).toMatchObject({ state: 'running', attempt: 1, lease_owner: 'worker-b' });
    expect((h.script.commitQueries ?? []).length).toBe(queriesBefore);

    // B, the owner, finishes the job like one uninterrupted engine.
    gates[1]!.release();
    await drive([clockB], () => openJobs(h) === 0);
    await b.settled();
    expect(job(h, id)).toEqual({ state: 'succeeded', attempt: 1, lease_owner: null, lease_expires_at: null });
    expect(snapshot(h)).toEqual(expected);
  });

  it('a graceful stop hands the job back at once without spending an attempt', async () => {
    const expected = await reference();
    const h = setup();
    const gate = blockMainPage1(h);
    const a = h.newEngine({ maxParallel: 1 }, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    a.start();
    a.requestSync('k1', 'initial');
    await gate.reached;
    const id = runningJobId(h);
    const before = (h.handle.sqlite.prepare('SELECT attempt FROM sync_job WHERE id = ?').get(id) as { attempt: number }).attempt;
    await a.stop(); // SIGTERM
    expect(job(h, id)).toMatchObject({ state: 'waiting', attempt: before - 1, lease_owner: null, lease_expires_at: null });
    expect(
      h.handle.sqlite.prepare("SELECT cursor FROM sync_checkpoint WHERE stream = 'commits@main'").get(),
    ).toEqual({ cursor: '2' });

    gate.release();
    const clockB = createFakeClock(START);
    const b = h.newEngine(undefined, undefined, { db: h.openHandle().db, clock: clockB, lease: { owner: 'worker-b', ...LEASE } });
    engines.push(b);
    b.start();
    await drive([clockB], () => openJobs(h) === 0);
    await b.settled();
    expect(job(h, id)).toMatchObject({ state: 'succeeded', attempt: before, lease_owner: null });
    expect(snapshot(h)).toEqual(expected);
  });

  it('a sync requested by a web process is picked up by a worker; a cancel from the web process stops it', async () => {
    const h = setup();
    const gate = blockMainPage1(h);
    const clockW = createFakeClock(START);
    // The web process: an engine that is never started (it only enqueues and cancels).
    const web = h.newEngine(undefined, undefined, { db: h.openHandle().db, clock: clockW, lease: { owner: 'web-1', ...LEASE } });
    const worker = h.newEngine({ maxParallel: 1 }, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    engines.push(worker);
    worker.start();
    const { runId } = web.requestSync('k1', 'manual');
    // The worker sees the job on its next poll.
    h.clock.advance(LEASE.pollMs);
    await gate.reached;
    const id = runningJobId(h);

    let cancelled = false;
    const cancel = web.cancelRun(runId).then((r) => {
      cancelled = true;
      return r;
    });
    await drive([h.clock, clockW], () => cancelled, 100);
    expect(await cancel).toBe(true);
    expect(job(h, id)).toEqual({ state: 'cancelled', attempt: 1, lease_owner: null, lease_expires_at: null });
    expect(openJobs(h)).toBe(0);
    expect(
      (h.handle.sqlite.prepare('SELECT finished_at FROM sync_run WHERE id = ?').get(runId) as { finished_at: string | null })
        .finished_at,
    ).not.toBeNull();
  });

  it('a worker survives a database another process keeps locked, and claims the job once the lock is released', async () => {
    const h = setup();
    const clockW = createFakeClock(START);
    const warnings: string[] = [];
    const logger = {
      ...silentLogger,
      warn: (obj: unknown) => {
        warnings.push((obj as { event?: string }).event ?? '');
      },
    } as typeof silentLogger;
    const web = h.newEngine(undefined, undefined, { db: h.openHandle().db, clock: clockW, lease: { owner: 'web-1', ...LEASE } });
    const worker = h.newEngine(undefined, undefined, {
      db: h.handle.db,
      clock: h.clock,
      lease: { owner: 'worker-a', ...LEASE },
      logger,
    });
    engines.push(worker);
    // A short busy timeout keeps each failed poll quick; the blocker holds the write lock like a long web transaction.
    h.handle.sqlite.pragma('busy_timeout = 5');
    worker.start();
    web.requestSync('k1', 'manual');
    const blocker = h.openHandle().sqlite;
    blocker.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 5; i++) {
      h.clock.advance(LEASE.pollMs);
      for (let k = 0; k < 5; k++) await tick();
    }
    expect(warnings.filter((w) => w === 'sync.poll_failed').length).toBeGreaterThanOrEqual(3);
    expect(h.handle.sqlite.prepare('SELECT state FROM sync_job').all()).toEqual([{ state: 'queued' }]);
    blocker.exec('COMMIT');
    await drive([h.clock], () => openJobs(h) === 0);
    expect(h.count('repo_seen_sha')).toBeGreaterThan(0);
  });

  it('a job whose outcome cannot be written while the database is locked is taken over by the same worker later', async () => {
    const h = setup();
    let reached!: () => void;
    const atPage = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let first = true;
    h.script.beforeCommitsPage = (info) => {
      if (!first || info.ref !== 'main' || info.fields !== 'graph' || info.page !== 1) return undefined;
      first = false;
      reached();
      return gate;
    };
    const worker = h.newEngine({ maxParallel: 1 }, undefined, {
      db: h.handle.db,
      clock: h.clock,
      lease: { owner: 'worker-a', ...LEASE },
    });
    engines.push(worker);
    h.handle.sqlite.pragma('busy_timeout = 5');
    worker.start();
    worker.requestSync('k1', 'initial');
    h.clock.advance(LEASE.pollMs);
    await atPage;
    const id = runningJobId(h);
    // The page write, the outcome and the fallback "failed" all meet the lock: nothing is written, nothing crashes.
    const blocker = h.openHandle().sqlite;
    blocker.exec('BEGIN IMMEDIATE');
    open();
    for (let i = 0; i < 5; i++) {
      h.clock.advance(LEASE.pollMs);
      for (let k = 0; k < 5; k++) await tick();
    }
    expect(job(h, id)).toMatchObject({ state: 'running', attempt: 1, lease_owner: 'worker-a' });
    blocker.exec('COMMIT');
    // Once its lease has expired, the same worker takes the job over (its attempt is not counted again) and ends it.
    await drive([h.clock], () => openJobs(h) === 0, 5_000);
    expect(job(h, id)).toEqual({ state: 'succeeded', attempt: 1, lease_owner: null, lease_expires_at: null });
  });

  it('no job is claimed while "Delete everything" holds the database lock', async () => {
    const h = setup();
    const worker = h.newEngine(undefined, undefined, { db: h.handle.db, clock: h.clock, lease: { owner: 'worker-a', ...LEASE } });
    engines.push(worker);
    h.handle.sqlite
      .prepare("INSERT INTO maintenance_lock (name, holder, owner, acquired_at, expires_at) VALUES ('db', 'wipe', 'web-1', ?, ?)")
      .run(START, '2026-06-01T00:10:00.000Z');
    worker.start();
    worker.requestSync('k1', 'initial');
    for (let i = 0; i < 5; i++) {
      h.clock.advance(LEASE.pollMs);
      await tick();
    }
    expect(h.handle.sqlite.prepare('SELECT state FROM sync_job').all()).toEqual([{ state: 'queued' }]);
    h.handle.sqlite.prepare("DELETE FROM maintenance_lock WHERE name = 'db'").run();
    await drive([h.clock], () => openJobs(h) === 0);
    expect(h.count('repo_seen_sha')).toBeGreaterThan(0);
  });
});
