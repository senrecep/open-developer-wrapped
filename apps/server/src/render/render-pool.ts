// Optional worker_threads pool for card PNG rendering (P1.5-e, ODW_RENDER_WORKERS > 0; default 0 renders inline as
// before). Bounded: at most `size` workers and `maxQueue` waiting jobs (beyond that a render is refused at once);
// each job has a deadline, after which its worker is terminated and replaced; a crashed worker fails only its own job
// and is replaced. The server process never runs the rasteriser itself while the pool is on.
import { Worker } from 'node:worker_threads';

export class RenderPoolError extends Error {
  constructor(readonly kind: 'busy' | 'timeout' | 'crashed' | 'closed' | 'failed') {
    super(`card render ${kind}`);
    this.name = 'RenderPoolError';
  }
}

/** A pool refusal the client can retry (503 busy): full queue, deadline, crashed worker, shutting down. `failed` is not. */
export function isRetryableRenderError(err: unknown): err is RenderPoolError {
  return err instanceof RenderPoolError && err.kind !== 'failed';
}

export interface RenderPoolOptions {
  /** Module the workers run: it answers `{ id, svg, opts }` messages with `{ id, png }` or `{ id, error }`. */
  workerUrl: URL;
  size: number;
  /** Waiting jobs beyond the running ones; more are refused with RenderPoolError('busy'). */
  maxQueue: number;
  timeoutMs: number;
  /** Per-worker heap cap (MB), so one oversized render cannot take the process down. */
  maxHeapMb?: number;
}

export interface RenderPool {
  render(svg: string, opts: unknown): Promise<Buffer>;
  /** Running and queued jobs (tests and health). */
  stats(): { workers: number; busy: number; queued: number };
  close(): Promise<void>;
}

interface Job {
  id: number;
  svg: string;
  opts: unknown;
  resolve(png: Buffer): void;
  reject(err: Error): void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
  timer: NodeJS.Timeout | null;
}

export function createRenderPool(o: RenderPoolOptions): RenderPool {
  if (!Number.isInteger(o.size) || o.size < 1) throw new Error('render pool size must be a positive integer');
  const slots: Slot[] = [];
  const queue: Job[] = [];
  let nextId = 1;
  let closed = false;

  const spawn = (): Slot => {
    const worker = new Worker(o.workerUrl, { resourceLimits: { maxOldGenerationSizeMb: o.maxHeapMb ?? 256 } });
    const slot: Slot = { worker, job: null, timer: null };
    worker.unref();
    worker.on('message', (m: { id: number; png?: Uint8Array; error?: string }) => {
      const job = slot.job;
      if (job === null || m.id !== job.id) return;
      finish(slot);
      if (m.png !== undefined) job.resolve(Buffer.from(m.png));
      else job.reject(new RenderPoolError('failed'));
      pump();
    });
    const lost = () => {
      const job = slot.job;
      const i = slots.indexOf(slot);
      if (i >= 0) slots.splice(i, 1);
      if (slot.timer !== null) clearTimeout(slot.timer);
      slot.job = null;
      job?.reject(new RenderPoolError('crashed'));
      if (!closed) {
        slots.push(spawn());
        pump();
      }
    };
    worker.on('error', lost);
    worker.on('exit', () => {
      if (slots.includes(slot)) lost();
    });
    return slot;
  };

  const finish = (slot: Slot) => {
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
    slot.job = null;
  };

  const start = (slot: Slot, job: Job) => {
    slot.job = job;
    slot.timer = setTimeout(() => {
      // Past the deadline: the worker is killed (it may be stuck) and replaced; only this job fails.
      const i = slots.indexOf(slot);
      if (i >= 0) slots.splice(i, 1);
      slot.job = null;
      slot.timer = null;
      job.reject(new RenderPoolError('timeout'));
      void slot.worker.terminate();
      if (!closed) {
        slots.push(spawn());
        pump();
      }
    }, o.timeoutMs);
    slot.worker.postMessage({ id: job.id, svg: job.svg, opts: job.opts });
  };

  const pump = () => {
    for (const slot of slots) {
      if (queue.length === 0) return;
      if (slot.job === null) start(slot, queue.shift()!);
    }
  };

  for (let i = 0; i < o.size; i++) slots.push(spawn());

  return {
    render(svg, opts) {
      if (closed) return Promise.reject(new RenderPoolError('closed'));
      const idle = slots.find((s) => s.job === null);
      if (idle === undefined && queue.length >= o.maxQueue) return Promise.reject(new RenderPoolError('busy'));
      return new Promise<Buffer>((resolve, reject) => {
        const job: Job = { id: nextId++, svg, opts, resolve, reject };
        if (idle !== undefined) start(idle, job);
        else queue.push(job);
      });
    },
    stats: () => ({ workers: slots.length, busy: slots.filter((s) => s.job !== null).length, queued: queue.length }),
    async close() {
      closed = true;
      for (const job of queue.splice(0)) job.reject(new RenderPoolError('closed'));
      const all = slots.splice(0);
      for (const s of all) {
        if (s.timer !== null) clearTimeout(s.timer);
        s.job?.reject(new RenderPoolError('closed'));
        s.job = null;
      }
      await Promise.all(all.map((s) => s.worker.terminate()));
    },
  };
}
