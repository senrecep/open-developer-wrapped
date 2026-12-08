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
function pool(o: { size?: number; maxQueue?: number; timeoutMs?: number } = {}): RenderPool {
  const p = createRenderPool({ workerUrl: FAKE, size: o.size ?? 1, maxQueue: o.maxQueue ?? 2, timeoutMs: o.timeoutMs ?? 2000 });
  pools.push(p);
  return p;
}
const text = (b: Buffer) => b.toString('utf8');

describe('render pool', () => {
  it('renders in a worker and runs at most `size` jobs at once', async () => {
    const p = pool({ size: 2, maxQueue: 4 });
    const jobs = ['slow:50', 'slow:50', 'a', 'b'].map((s) => p.render(s, {}));
    expect(p.stats()).toEqual({ workers: 2, busy: 2, queued: 2 });
    expect((await Promise.all(jobs)).map(text)).toEqual(['png:slow:50', 'png:slow:50', 'png:a', 'png:b']);
    expect(p.stats()).toEqual({ workers: 2, busy: 0, queued: 0 });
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

  it('rejects pending and new jobs once closed', async () => {
    const p = createRenderPool({ workerUrl: FAKE, size: 1, maxQueue: 2, timeoutMs: 2000 });
    const running = expect(p.render('hang', {})).rejects.toMatchObject({ kind: 'closed' });
    const queued = expect(p.render('a', {})).rejects.toMatchObject({ kind: 'closed' });
    await p.close();
    await running;
    await queued;
    await expect(p.render('b', {})).rejects.toMatchObject({ kind: 'closed' });
  });
});
