// Graceful SIGTERM end to end: a real child process runs startServer with role worker (a leased sync engine), its job blocked in a
// long provider call, and the server's own signal handler (main.ts stopOnSignals). After SIGTERM the process exits
// within its shutdown timeout and leaves the job handed back: lease released, cursor kept, no attempt spent.
// Node runs the TypeScript sources with its own type stripping (test-support/child/register.mjs). No network.
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

// The child runs server sources that need a TypeScript transform (parameter properties), not just type stripping.
// Node 26 removed --experimental-transform-types; there tsx does the transform.
const TS_TRANSFORM = process.allowedNodeEnvironmentFlags.has('--experimental-transform-types') ? ['--experimental-transform-types'] : ['--import', 'tsx'];

interface Ready {
  dbPath: string;
  jobId: string;
  attempt: number;
  shutdownMs: number;
}

describe('worker process: graceful SIGTERM', () => {
  it('hands the running job back, keeps its cursor, spends no attempt and exits within the shutdown timeout', async () => {
    const child = spawn(
      process.execPath,
      ['--conditions=@odw/source', ...TS_TRANSFORM, '--no-warnings', '--import', './src/test-support/child/register.mjs', './src/test-support/child/sigterm-worker.ts'],
      { cwd: SERVER_DIR, env: { PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(() => child.kill('SIGKILL'));
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

    const ready = await new Promise<Ready>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString();
        const line = out.split('\n').find((l) => l.startsWith('{'));
        if (line !== undefined) resolve(JSON.parse(line) as Ready);
      });
      void exited.then(() => reject(new Error(`child exited before it was ready: ${stderr}`)));
    });
    cleanups.push(() => rmSync(dirname(ready.dbPath), { recursive: true, force: true }));

    // The job is running under the child's lease, blocked in page 2 of its commit walk.
    const db = openDatabase(ready.dbPath);
    cleanups.push(() => db.close());
    const job = () =>
      db.sqlite.prepare('SELECT state, attempt, lease_owner, lease_expires_at FROM sync_job WHERE id = ?').get(ready.jobId) as {
        state: string;
        attempt: number;
        lease_owner: string | null;
        lease_expires_at: string | null;
      };
    expect(job()).toMatchObject({ state: 'running', lease_owner: expect.stringMatching(/^worker-/) });

    const sent = Date.now();
    child.kill('SIGTERM');
    const { code, signal } = await exited;
    const elapsed = Date.now() - sent;

    expect({ code, signal, stderr }).toEqual({ code: 0, signal: null, stderr: '' });
    expect(ready.shutdownMs).toBe(60_000);
    expect(elapsed).toBeLessThan(ready.shutdownMs);
    // The claim's attempt is given back: the next worker resumes it as the same attempt.
    expect(job()).toEqual({ state: 'waiting', attempt: ready.attempt - 1, lease_owner: null, lease_expires_at: null });
    expect(db.sqlite.prepare("SELECT cursor FROM sync_checkpoint WHERE stream = 'commits@main'").get()).toEqual({ cursor: '2' });
  }, 30_000);
});
