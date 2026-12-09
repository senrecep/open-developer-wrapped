// Child process for the SIGTERM e2e (sigterm-worker.test.ts): startServer with role worker runs one leased job whose
// second commits page never answers, then waits for a signal with the server's own graceful-stop handler. Prints one
// JSON line once the job is blocked: the database file, the job id and its attempt. Fake provider, no network.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHarness, commit, repo, sha, type Harness } from '@odw/sync/test-support';
import { startServer } from '../../bootstrap.js';
import { loadConfig } from '../../config.js';
import { createLogger } from '../../logger.js';
import { shutdownTimeoutMs, stopOnSignals } from '../../main.js';
import { createTestWiring } from '../wiring.js';

const LEASE_TIMING = { ttlMs: 60_000, heartbeatMs: 15_000, pollMs: 1_000, cancelWaitMs: 30_000 };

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
// The real worker startup (role worker, data dir = the harness database's folder) with the test wiring, except that
// its engine is the harness engine built from the lease and database startServer hands over.
const dataDir = dirname(h.handle.sqlite.name);
mkdirSync(join(dataDir, 'web'), { recursive: true });
const { config, secrets } = loadConfig(
  { ODW_PROCESS_ROLE: 'worker', ODW_DATA_DIR: dataDir, APP_ENCRYPTION_KEY_FILE: join(dataDir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dataDir, 'web') },
  dataDir,
);
const logger = createLogger({ level: 'silent' });
// The harness engine runs on a fake clock, which schedules no timers: this stands in for the real engine's poll timer
// and keeps the process alive until the graceful stop clears it.
const alive = setInterval(() => undefined, 60_000);
let engine: ReturnType<Harness['newEngine']> | undefined;
const server = await startServer(config, secrets, logger, {
  ...createTestWiring(),
  async createEngine(deps) {
    if (deps.lease === undefined) throw new Error('role worker must run with a lease');
    engine = h.newEngine({ maxParallel: 1 }, undefined, { db: deps.db, clock: h.clock, lease: { ...deps.lease, ...LEASE_TIMING } });
    return engine;
  },
});
if (engine === undefined) throw new Error('the worker did not start an engine');
engine.requestSync('k1', 'initial');
await blocked;

const job = h.handle.sqlite.prepare("SELECT id, attempt FROM sync_job WHERE state = 'running'").get() as { id: string; attempt: number };
h.handle.close();
stopOnSignals(
  {
    async close() {
      await server.close();
      clearInterval(alive);
    },
  },
  logger, shutdownTimeoutMs(config.capabilities.processRole));
process.stdout.write(`${JSON.stringify({ dbPath: join(dataDir, 'odw.db'), jobId: job.id, attempt: job.attempt, shutdownMs: shutdownTimeoutMs(config.capabilities.processRole) })}\n`);
