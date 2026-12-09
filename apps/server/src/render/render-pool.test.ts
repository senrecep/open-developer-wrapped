// The optional card render pool (P1.5-e): bounded queue, per-job deadline and crash isolation, against a fake worker
// (test-support/fixtures/fake-render-worker.mjs). The built worker entry (dist/render/render-worker.js) is not loaded
// here: vitest runs the TypeScript sources, where that file does not exist.
import { afterEach, describe, expect, it } from 'vitest';
import { createRenderPool, RenderPoolError, type RenderPool } from './render-pool.js';

const FAKE = new URL('../test-support/fixtures/fake-render-worker.mjs', import.meta.url);
const pools: RenderPool[] = [];
afterEach(async () => {
  for (const p of pools.splice(0)) await p.close();
});
function pool(
  o: { size?: number; maxQueue?: number; timeoutMs?: number; workerUrl?: URL; maxFailures?: number; baseBackoffMs?: number; maxBackoffMs?: number; onCircuitOpen?(n: number): void } = {},
): RenderPool {
  const p = createRenderPool({ ...o, workerUrl: o.workerUrl ?? FAKE, size: o.size ?? 1, maxQueue: o.maxQueue ?? 2, timeoutMs: o.timeoutMs ?? 2000 });
  pools.push(p);
  return p;
}
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (b: Buffer) => b.toString('utf8');

describe('render pool', () => {
  it('renders in a worker and runs at most `size` jobs at once', async () => {
    const p = pool({ size: 2, maxQueue: 4 });
    const jobs = ['slow:50', 'slow:50', 'a', 'b'].map((s) => p.render(s, {}));
    expect(p.stats()).toMatchObject({ workers: 2, busy: 2, queued: 2 });
    expect((await Promise.all(jobs)).map(text)).toEqual(['png:slow:50', 'png:slow:50', 'png:a', 'png:b']);
    expect(p.stats()).toMatchObject({ workers: 2, busy: 0, queued: 0 });
  });

  it('refuses at once when the queue is full', async () => {
    const p = pool({ size: 1, maxQueue: 1 });
    const running = p.render('slow:100', {});
    const queued = p.render('a', {});
    await expect(p.render('b', {})).rejects.toEqual(new RenderPoolError('busy'));
    expect((await Promise.all([running, queued])).map(text)).toEqual(['png:slow:100', 'png:a']);
  });

  it('fails a job past its deadline, replaces the stuck worker, and keeps serving', async () => {
    const p = pool({ size: 1, timeoutMs: 200 });
    const stuck = p.render('hang', {});
    const next = p.render('after', {});
    await expect(stuck).rejects.toMatchObject({ kind: 'timeout' });
    expect(text(await next)).toBe('png:after');
    expect(p.stats().workers).toBe(1);
  });

  it('isolates a crash: only the crashing job fails, the process and other jobs carry on', async () => {
    const p = pool({ size: 2 });
    const [crashed, ok] = await Promise.allSettled([p.render('crash', {}), p.render('slow:50', {})]);
    expect(crashed).toMatchObject({ status: 'rejected', reason: { kind: 'crashed' } });
    expect(ok.status === 'fulfilled' && text(ok.value)).toBe('png:slow:50');
    expect(text(await p.render('again', {}))).toBe('png:again');
    expect(p.stats().workers).toBe(2);
    await expect(p.render('throw', {})).rejects.toMatchObject({ kind: 'failed' });
  });

  it('does not open the circuit for repeated job-time crashes once a render has completed', async () => {
    const opened: number[] = [];
    const p = pool({ size: 1, maxQueue: 4, maxFailures: 3, baseBackoffMs: 10, onCircuitOpen: (n) => opened.push(n) });
    expect(text(await p.render('first', {}))).toBe('png:first');
    for (let i = 0; i < 8; i++) await expect(p.render('crash', {})).rejects.toMatchObject({ kind: 'crashed' });
    expect(opened).toEqual([]);
    expect(p.stats().circuitOpen).toBe(false);
    expect(text(await p.render('after', {}))).toBe('png:after');
  });

  it('close() while a respawn is scheduled starts no worker afterwards', async () => {
    const missing = new URL('../test-support/fixtures/no-such-render-worker.mjs', import.meta.url);
    const p = pool({ workerUrl: missing, size: 1, maxFailures: 10, baseBackoffMs: 300, maxBackoffMs: 300 });
    // Two losses: the first replacement is immediate, the second is scheduled 300 ms out.
    await until(() => p.stats().spawned === 2 && p.stats().workers === 0);
    await p.close();
    const spawned = p.stats().spawned;
    await pause(700);
    expect(p.stats()).toMatchObject({ spawned, workers: 0 });
  });

  it('rejects pending and new jobs once closed', async () => {
    const p = createRenderPool({ workerUrl: FAKE, size: 1, maxQueue: 2, timeoutMs: 2000 });
    const running = expect(p.render('hang', {})).rejects.toMatchObject({ kind: 'closed' });
    const queued = expect(p.render('a', {})).rejects.toMatchObject({ kind: 'closed' });
    await p.close();
    await running;
    await queued;
    await expect(p.render('b', {})).rejects.toMatchObject({ kind: 'closed' });
  });

  it('bounds respawns of a worker that cannot start and opens the circuit', async () => {
    const opened: number[] = [];
    const missing = new URL('../test-support/fixtures/no-such-render-worker.mjs', import.meta.url);
    const p = pool({ workerUrl: missing, size: 2, maxQueue: 4, maxFailures: 5, baseBackoffMs: 10, maxBackoffMs: 200, onCircuitOpen: (n) => opened.push(n) });
    const queued = p.render('a', {}).catch((e: unknown) => e);
    await until(() => p.stats().circuitOpen);
    expect(await queued).toMatchObject({ kind: expect.stringMatching(/^(busy|crashed)$/) });
    // Five losses open it: the two first workers plus at most four replacements started before it opened.
    expect(p.stats().spawned).toBeLessThanOrEqual(6);
    const before = p.stats().spawned;
    await pause(500);
    // Open: one probe per 200 ms at most, not a hot loop.
    expect(p.stats().spawned - before).toBeLessThanOrEqual(4);
    expect(opened).toEqual([5]);
    expect(p.stats().circuitOpen).toBe(true);
  });

  it('answers busy while the circuit is open and no probe worker is idle', async () => {
    const missing = new URL('../test-support/fixtures/no-such-render-worker.mjs', import.meta.url);
    // A probe starts only every maxBackoffMs: with a long one none exists between the last loss and the assertion. (With a
    // short one an idle, still-starting probe may legitimately take the job, which then fails as `crashed`.)
    const p = pool({ workerUrl: missing, size: 2, maxQueue: 4, maxFailures: 5, baseBackoffMs: 10, maxBackoffMs: 30_000 });
    p.render('a', {}).catch(() => undefined);
    await until(() => p.stats().circuitOpen && p.stats().workers === 0);
    await expect(p.render('b', {})).rejects.toMatchObject({ kind: 'busy' });
    expect(p.stats()).toMatchObject({ circuitOpen: true, workers: 0, busy: 0 });
  });

  it('closes the circuit when a probe worker completes a render', async () => {
    process.env.ODW_TEST_RENDER_WORKER_BOOT_FAIL = '1';
    let p: RenderPool;
    try {
      p = pool({ size: 2, maxFailures: 3, baseBackoffMs: 10, maxBackoffMs: 100 });
      await until(() => p.stats().circuitOpen);
    } finally {
      delete process.env.ODW_TEST_RENDER_WORKER_BOOT_FAIL;
    }
    // The next probe starts with the fault gone; its first render closes the circuit and the pool refills.
    let png: Buffer | undefined;
    await until(() => {
      if (png === undefined && p.stats().workers > 0 && p.stats().busy === 0) {
        p.render('again', {}).then((b) => (png = b), () => undefined);
      }
      return png !== undefined;
    });
    expect(text(png!)).toBe('png:again');
    expect(p.stats()).toMatchObject({ circuitOpen: false, workers: 2 });
  });
});
