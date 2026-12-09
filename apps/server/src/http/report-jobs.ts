// Background generation of an own-token report (P4): a report counted repository by repository can take up to a
// minute, longer than an HTTP request should be held, so the POST starts a job and answers 202 with its id, and the
// browser polls it. In memory only (a restart forgets running jobs; the report itself is stored when a job ends).
// Each job belongs to the session user that started it: a lookup by id is refused for anyone else with the same 404
// as an unknown id. Single flight per account and per user: a second start while one runs joins it (same account and year) or is refused. At
// most one record per account: a new start replaces that account's finished job, so repeated starts by one user never
// fill the table for everyone else. The user's token is held only by the running task's closure, never in a job record.
import { randomBytes } from 'node:crypto';

export type ReportJobFailure =
  | { error: 'account_changed' }
  | { error: 'rate_limited'; retryAfterSeconds: number }
  | { error: 'sign_in_again' }
  | { error: 'claim_conflict' }
  | { error: 'operator_block' }
  | { error: 'unclaimed' }
  | { error: 'busy'; retryAfterSeconds: number }
  | { error: 'unavailable' };

export type ReportJobOutcome = { kind: 'done' } | ({ kind: 'failed' } & ReportJobFailure);

export type ReportJobState = { status: 'running'; year: number } | { status: 'done'; year: number } | ({ status: 'failed'; year: number } & ReportJobFailure);

interface Job {
  userId: string;
  subjectKey: string;
  state: ReportJobState;
  /** When a finished job is forgotten (ms); null while running. */
  expiresAt: number | null;
}

export type StartResult = { kind: 'started'; jobId: string } | { kind: 'joined'; jobId: string } | { kind: 'busy' } | { kind: 'full' };

export interface ReportJobsOptions {
  /** Job records kept at once (running and finished). */
  maxJobs?: number;
  /** How long a finished job can still be read. */
  finishedTtlMs?: number;
  now?: () => number;
  /** Called with a task's unexpected error (the job then ends `unavailable`). */
  onError?: (err: unknown) => void;
}

export const REPORT_JOB_ID = /^[A-Za-z0-9_-]{22}$/;

/**
 * Starts of a report generation one signed-in user may ask for per minute (`POST /api/me/report/:year/generate`),
 * counted before the audit row is written: a user looping the route is answered 429 without a job or an audit row.
 */
export const GENERATE_LIMIT_PER_MIN = 6;

export class ReportJobs {
  readonly #jobs = new Map<string, Job>();
  /** Running job id by account subject (single flight). */
  readonly #running = new Map<string, string>();
  /** Running job id by user (one running job per user across accounts and years). */
  readonly #runningByUser = new Map<string, string>();
  /** The one job id kept per account subject (running or finished). */
  readonly #latest = new Map<string, string>();
  readonly #maxJobs: number;
  readonly #ttl: number;
  readonly #now: () => number;
  readonly #onError: (err: unknown) => void;

  constructor(o: ReportJobsOptions = {}) {
    this.#maxJobs = o.maxJobs ?? 1000;
    this.#ttl = o.finishedTtlMs ?? 10 * 60_000;
    this.#now = o.now ?? Date.now;
    this.#onError = o.onError ?? (() => undefined);
  }

  #forget(jobId: string, job: Job): void {
    this.#jobs.delete(jobId);
    if (this.#latest.get(job.subjectKey) === jobId) this.#latest.delete(job.subjectKey);
  }

  #sweep(): void {
    const t = this.#now();
    for (const [id, job] of this.#jobs) if (job.expiresAt !== null && job.expiresAt <= t) this.#forget(id, job);
  }

  /** Starts `task` for `subjectKey` (one account), unless a job of that account is running. */
  start(userId: string, subjectKey: string, year: number, task: () => Promise<ReportJobOutcome>): StartResult {
    const userRunningId = this.#runningByUser.get(userId);
    const userRunning = userRunningId === undefined ? undefined : this.#jobs.get(userRunningId);
    if (userRunningId !== undefined && userRunning !== undefined) {
      if (userRunning.subjectKey === subjectKey && userRunning.state.year === year) return { kind: 'joined', jobId: userRunningId };
      return { kind: 'busy' };
    }
    const runningId = this.#running.get(subjectKey);
    if (runningId !== undefined) {
      const running = this.#jobs.get(runningId);
      if (running !== undefined && running.userId === userId && running.state.year === year) return { kind: 'joined', jobId: runningId };
      return { kind: 'busy' };
    }
    // The account's previous (finished) job is replaced, before the capacity check, so its holder can always start again.
    const previousId = this.#latest.get(subjectKey);
    const previous = previousId === undefined ? undefined : this.#jobs.get(previousId);
    if (previousId !== undefined && previous !== undefined) this.#forget(previousId, previous);
    this.#sweep();
    if (this.#jobs.size >= this.#maxJobs) return { kind: 'full' };
    const jobId = randomBytes(16).toString('base64url');
    const job: Job = { userId, subjectKey, state: { status: 'running', year }, expiresAt: null };
    this.#jobs.set(jobId, job);
    this.#running.set(subjectKey, jobId);
    this.#runningByUser.set(userId, jobId);
    this.#latest.set(subjectKey, jobId);
    const finish = (out: ReportJobOutcome) => {
      if (out.kind === 'done') {
        job.state = { status: 'done', year };
      } else {
        const { kind: _failed, ...failure } = out;
        job.state = { status: 'failed', year, ...failure };
      }
      job.expiresAt = this.#now() + this.#ttl;
      this.#running.delete(subjectKey);
      this.#runningByUser.delete(userId);
    };
    // Started on a later tick, so the 202 is answered first.
    void Promise.resolve()
      .then(task)
      .then(finish, (err: unknown) => {
        // Release the slots first: a throwing error hook must not leave this user and account busy until restart.
        finish({ kind: 'failed', error: 'unavailable' });
        try {
          this.#onError(err);
        } catch {
          // The hook only logs; nothing else to do.
        }
      });
    return { kind: 'started', jobId };
  }

  /** The state of job `jobId` for `userId`; null for an unknown id, an expired job and another user's job alike. */
  get(jobId: string, userId: string): ReportJobState | null {
    if (!REPORT_JOB_ID.test(jobId)) return null;
    const job = this.#jobs.get(jobId);
    if (job === undefined || job.userId !== userId) return null;
    if (job.expiresAt !== null && job.expiresAt <= this.#now()) {
      this.#forget(jobId, job);
      return null;
    }
    return { ...job.state };
  }

  /** Job records kept now, running and finished (tests). */
  get size(): number {
    return this.#jobs.size;
  }

  /** Jobs running now (tests and shutdown). */
  get running(): number {
    return this.#running.size;
  }
}
