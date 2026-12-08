// Child process for the SIGTERM e2e (sigterm-worker.test.ts): a worker-role sync engine with a lease runs one job whose
// second commits page never answers, then waits for a signal with the server's own graceful-stop handler. Prints one
// JSON line once the job is blocked: the database file, the job id and its attempt. Fake provider, no network.
import { dirname, join } from 'node:path';
import { createHarness, commit, repo, sha } from '@odw/sync/test-support';
import { createLogger } from '../../logger.js';
import { stopOnSignals } from '../../main.js';

const LEASE = { owner: 'worker-sigterm', ttlMs: 60_000, heartbeatMs: 15_000, pollMs: 1_000, cancelWaitMs: 30_000 };
const timeoutMs = Number(process.env.ODW_TEST_SHUTDOWN_MS ?? '10000');

const h = createHarness({
  repos: [repo(1)],
  graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(6) }], commits: [1, 2, 3, 4, 5, 6].map((n) => commit(n, n === 1 ? [] : [n - 1], 'ext-k1')) }]]),
});
h.addConnection('k1');
let reached!: () => void;
const blocked = new Promise<void>((r) => (reached = r));
h.script.beforeCommitsPage = (info, signal) => {
  if (info.ref !== 'main' || info.fields !== 'graph' || info.page !== 1) return undefined;
  reached();
  // The long provider call: answers only when the engine aborts it.
  return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
};
// The fake clock schedules no timers; this stands in for the real worker's poll timer and keeps the process alive
// until the graceful stop clears it.
const alive = setInterval(() => undefined, 60_000);
const engine = h.newEngine({ maxParallel: 1 }, undefined, { db: h.handle.db, clock: h.clock, lease: LEASE });
engine.start();
engine.requestSync('k1', 'initial');
await blocked;

const job = h.handle.sqlite.prepare("SELECT id, attempt FROM sync_job WHERE state = 'running'").get() as { id: string; attempt: number };
stopOnSignals(
  {
    async close() {
      await engine.stop();
      h.handle.close();
      clearInterval(alive);
    },
  },
  createLogger({ level: 'silent' }),
  timeoutMs,
);
const dbPath = join(dirname(h.handle.sqlite.name), 'odw.db');
process.stdout.write(`${JSON.stringify({ dbPath, jobId: job.id, attempt: job.attempt })}\n`);
