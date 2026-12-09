// Background own-token report jobs (P4): ids are unguessable, a job is readable only by the user that started it
// (another user, an unknown id and an expired job answer the same null), single flight per account (same year joins,
// another year is busy), one record per account in a bounded table, and a throwing task ends `unavailable` through
// onError.
import { describe, expect, it } from 'vitest';
import { REPORT_JOB_ID, ReportJobs, type ReportJobOutcome } from './report-jobs.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
  let resolve!: (o: ReportJobOutcome) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<ReportJobOutcome>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ReportJobs', () => {
  it('runs a task after the start answers, and only its user reads it', async () => {
    const jobs = new ReportJobs();
    let ran = false;
    const d = deferred();
    const s = jobs.start('alice', 'k1', 2026, () => {
      ran = true;
      return d.promise;
    });
    expect(s.kind).toBe('started');
    const id = (s as { jobId: string }).jobId;
    expect(id).toMatch(REPORT_JOB_ID);
    expect(ran).toBe(false);
    expect(jobs.get(id, 'alice')).toEqual({ status: 'running', year: 2026 });
    expect(jobs.get(id, 'bob')).toBeNull();
    expect(jobs.get('A'.repeat(22), 'alice')).toBeNull();
    expect(jobs.get('../etc', 'alice')).toBeNull();
    await tick();
    expect(ran).toBe(true);
    d.resolve({ kind: 'failed', error: 'rate_limited', retryAfterSeconds: 30 });
    await tick();
    expect(jobs.get(id, 'alice')).toEqual({ status: 'failed', year: 2026, error: 'rate_limited', retryAfterSeconds: 30 });
    expect(jobs.get(id, 'bob')).toBeNull();
  });

  it('single flight per account: the same year joins, another year (or another user) is busy, then a new job starts', async () => {
    const jobs = new ReportJobs();
    const d = deferred();
    let calls = 0;
    const task = () => {
      calls += 1;
      return d.promise;
    };
    const first = jobs.start('alice', 'k1', 2026, task) as { kind: string; jobId: string };
    expect(jobs.start('alice', 'k1', 2026, task)).toEqual({ kind: 'joined', jobId: first.jobId });
    expect(jobs.start('alice', 'k1', 2025, task)).toEqual({ kind: 'busy' });
    expect(jobs.start('bob', 'k1', 2026, task)).toEqual({ kind: 'busy' });
    expect(jobs.start('bob', 'k2', 2026, () => Promise.resolve({ kind: 'done' })).kind).toBe('started');
    expect(jobs.running).toBe(2);
    await tick();
    expect(calls).toBe(1);
    d.resolve({ kind: 'done' });
    await tick();
    expect(jobs.get(first.jobId, 'alice')).toEqual({ status: 'done', year: 2026 });
    expect(jobs.running).toBe(0);
    const again = jobs.start('alice', 'k1', 2026, task);
    expect(again.kind).toBe('started');
    expect((again as { jobId: string }).jobId).not.toBe(first.jobId);
  });

  it('one running job per user across accounts and years: the same account and year joins, anything else is busy', async () => {
    const jobs = new ReportJobs();
    const d = deferred();
    const first = jobs.start('alice', 'k1', 2026, () => d.promise) as { jobId: string };
    expect(jobs.start('alice', 'k1', 2026, () => d.promise)).toEqual({ kind: 'joined', jobId: first.jobId });
    expect(jobs.start('alice', 'k1', 2025, () => d.promise)).toEqual({ kind: 'busy' });
    expect(jobs.start('alice', 'k2', 2026, () => d.promise)).toEqual({ kind: 'busy' });
    expect(jobs.start('bob', 'k3', 2026, () => Promise.resolve({ kind: 'done' })).kind).toBe('started');
    d.resolve({ kind: 'done' });
    await tick();
    expect(jobs.start('alice', 'k2', 2026, () => Promise.resolve({ kind: 'done' })).kind).toBe('started');
  });

  it('forgets a finished job after its TTL and refuses new jobs when the table is full', async () => {
    let t = 0;
    const jobs = new ReportJobs({ maxJobs: 2, finishedTtlMs: 1000, now: () => t });
    const a = jobs.start('alice', 'k1', 2026, () => Promise.resolve({ kind: 'done' })) as { jobId: string };
    jobs.start('bob', 'k2', 2026, () => new Promise<ReportJobOutcome>(() => undefined));
    expect(jobs.start('carol', 'k3', 2026, () => Promise.resolve({ kind: 'done' }))).toEqual({ kind: 'full' });
    await tick();
    expect(jobs.get(a.jobId, 'alice')).toEqual({ status: 'done', year: 2026 });
    t = 1000;
    expect(jobs.get(a.jobId, 'alice')).toBeNull();
    expect(jobs.start('carol', 'k3', 2026, () => Promise.resolve({ kind: 'done' })).kind).toBe('started');
  });

  it('keeps one record per account: repeated starts by one user never fill the table for another user', async () => {
    const jobs = new ReportJobs({ maxJobs: 3 });
    let last = '';
    for (let i = 0; i < 50; i++) {
      const s = jobs.start('mallory', 'k1', 2026, () => Promise.resolve({ kind: 'failed', error: 'rate_limited', retryAfterSeconds: 60 }));
      expect(s.kind).toBe('started');
      const id = (s as { jobId: string }).jobId;
      await tick();
      // Each finished job stays readable until the account starts the next one.
      expect(jobs.get(id, 'mallory')).toEqual({ status: 'failed', year: 2026, error: 'rate_limited', retryAfterSeconds: 60 });
      if (last !== '') expect(jobs.get(last, 'mallory')).toBeNull();
      last = id;
      expect(jobs.size).toBe(1);
    }
    expect(jobs.start('alice', 'k2', 2026, () => Promise.resolve({ kind: 'done' })).kind).toBe('started');
    expect(jobs.start('bob', 'k3', 2026, () => Promise.resolve({ kind: 'done' })).kind).toBe('started');
    expect(jobs.size).toBe(3);
  });

  it('at capacity, an account with a finished job can still start again (its record is replaced, not added)', async () => {
    const jobs = new ReportJobs({ maxJobs: 2 });
    const a = jobs.start('alice', 'k1', 2026, () => Promise.resolve({ kind: 'done' })) as { jobId: string };
    jobs.start('bob', 'k2', 2026, () => Promise.resolve({ kind: 'done' }));
    await tick();
    expect(jobs.start('carol', 'k3', 2026, () => Promise.resolve({ kind: 'done' }))).toEqual({ kind: 'full' });
    const again = jobs.start('alice', 'k1', 2025, () => Promise.resolve({ kind: 'done' }));
    expect(again.kind).toBe('started');
    expect(jobs.get(a.jobId, 'alice')).toBeNull();
    expect(jobs.size).toBe(2);
  });

  it('a task that throws ends unavailable and reports the error', async () => {
    const errors: unknown[] = [];
    const jobs = new ReportJobs({ onError: (e) => errors.push(e) });
    const s = jobs.start('alice', 'k1', 2026, () => Promise.reject(new Error('boom'))) as { jobId: string };
    await tick();
    await tick();
    expect(jobs.get(s.jobId, 'alice')).toEqual({ status: 'failed', year: 2026, error: 'unavailable' });
    expect(errors).toHaveLength(1);
    expect(jobs.running).toBe(0);
  });
  it('a throwing error hook still releases the user and account slots', async () => {
    const jobs = new ReportJobs({
      onError: () => {
        throw new Error('hook failed');
      },
    });
    jobs.start('alice', 'k1', 2026, () => Promise.reject(new Error('boom')));
    await tick();
    await tick();
    expect(jobs.running).toBe(0);
    expect(jobs.start('alice', 'k1', 2027, () => Promise.resolve({ kind: 'done' } as ReportJobOutcome)).kind).toBe('started');
  });
});
