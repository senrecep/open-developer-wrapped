// Optional worker_threads pool for card PNG rendering (P1.5-e, ODW_RENDER_WORKERS > 0; default 0 renders inline as
// before). Bounded: at most `size` workers and `maxQueue` waiting jobs (beyond that a render is refused at once);
// each job has a deadline, after which its worker is terminated and replaced; a crashed worker fails only its own job
// and is replaced (once any render has completed, a crash with a job in flight is not counted below). Repeated losses back off: the first replacement is immediate, then each consecutive loss without a
// completed render in between waits twice as long (100 ms up to 30 s). After `maxFailures` consecutive losses (a worker
// that cannot start, e.g. a missing module) the circuit opens: queued and new renders are refused with 'busy' (503)
// and a single probe worker is started every `maxBackoffMs`; its first completed render closes the circuit. The server
// process never runs the rasteriser itself while the pool is on.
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
  /** Consecutive worker losses (no completed render in between) that open the circuit. Default 5. */
  maxFailures?: number;
  /** Backoff before the second consecutive replacement, doubling per further loss. Default 100 ms. */
  baseBackoffMs?: number;
  /** Backoff cap, and the probe interval while the circuit is open. Default 30 s. */
  maxBackoffMs?: number;
  /** Called once each time the circuit opens (for an operator log line; it carries no render content). */
  onCircuitOpen?(failures: number): void;
}

export interface RenderPool {
  render(svg: string, opts: unknown): Promise<Buffer>;
  /** Running and queued jobs, workers started so far, and whether the circuit is open (tests and health). */
  stats(): { workers: number; busy: number; queued: number; spawned: number; circuitOpen: boolean };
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
  const maxFailures = o.maxFailures ?? 5;
  const baseBackoffMs = o.baseBackoffMs ?? 100;
  const maxBackoffMs = o.maxBackoffMs ?? 30_000;
  const slots: Slot[] = [];
  const queue: Job[] = [];
  const respawns = new Set<NodeJS.Timeout>();
  let nextId = 1;
  let closed = false;
  let spawned = 0;
  /** Worker losses since the last completed render. */
  let failures = 0;
  /** Set by the first completed render: from then on the worker code is known to load, so a crash while a job runs is the input's doing. */
  let proven = false;
  let circuitOpen = false;

  const spawn = (): Slot => {
    spawned += 1;
    const worker = new Worker(o.workerUrl, { resourceLimits: { maxOldGenerationSizeMb: o.maxHeapMb ?? 256 } });
    const slot: Slot = { worker, job: null, timer: null };
    worker.unref();
    worker.on('message', (m: { id: number; png?: Uint8Array; error?: string }) => {
      const job = slot.job;
      if (job === null || m.id !== job.id) return;
      finish(slot);
      // A completed render (even a reported failure) proves the worker runs: the loss streak and the circuit reset.
      proven = true;
      healthy();
      if (m.png !== undefined) job.resolve(Buffer.from(m.png));
      else job.reject(new RenderPoolError('failed'));
      pump();
    });
    const lost = () => {
      // 'error' and 'exit' both fire for one dead worker: only the first counts.
      const i = slots.indexOf(slot);
      if (i < 0) return;
      slots.splice(i, 1);
      const job = slot.job;
      if (slot.timer !== null) clearTimeout(slot.timer);
      slot.timer = null;
      slot.job = null;
      job?.reject(new RenderPoolError('crashed'));
      // A crash while rendering after the pool has completed a render is down to that input (anonymous callers can
      // choose it): it fails the job and respawns, but must not feed the backoff or open the circuit for everyone.
      if (job === null || !proven) failures += 1;
      replace();
    };
    worker.on('error', lost);
    worker.on('exit', lost);
    return slot;
  };

  const schedule = (delayMs: number) => {
    const t = setTimeout(() => {
      respawns.delete(t);
      if (closed || slots.length + respawns.size >= o.size) return;
      slots.push(spawn());
      pump();
    }, delayMs);
    t.unref();
    respawns.add(t);
  };

  const clearRespawns = () => {
    for (const t of respawns) clearTimeout(t);
    respawns.clear();
  };

  /** Replaces a lost worker: at once, after a backoff, or (circuit open) as one probe per `maxBackoffMs`. */
  const replace = () => {
    if (closed) return;
    if (failures >= maxFailures) {
      if (!circuitOpen) {
        circuitOpen = true;
        clearRespawns();
        for (const job of queue.splice(0)) job.reject(new RenderPoolError('busy'));
        o.onCircuitOpen?.(failures);
      }
      if (slots.length === 0 && respawns.size === 0) schedule(maxBackoffMs);
      return;
    }
    if (failures <= 1) {
      slots.push(spawn());
      pump();
      return;
    }
    schedule(Math.min(baseBackoffMs * 2 ** (failures - 2), maxBackoffMs));
  };

  const healthy = () => {
    failures = 0;
    if (!circuitOpen) return;
    circuitOpen = false;
    clearRespawns();
    while (!closed && slots.length < o.size) slots.push(spawn());
  };

  const finish = (slot: Slot) => {
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
    slot.job = null;
  };

  const start = (slot: Slot, job: Job) => {
    slot.job = job;
    slot.timer = setTimeout(() => {
      // Past the deadline: the worker is killed (it may be stuck) and replaced at once; only this job fails. A hang is
      // not a start-up failure, so it does not count towards the circuit.
      const i = slots.indexOf(slot);
      if (i >= 0) slots.splice(i, 1);
      slot.job = null;
      slot.timer = null;
      job.reject(new RenderPoolError('timeout'));
      void slot.worker.terminate();
      if (!closed && slots.length + respawns.size < o.size) {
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
      // Circuit open: only an idle probe worker takes a job (its result decides whether the circuit closes).
      if (idle === undefined && (circuitOpen || queue.length >= o.maxQueue)) return Promise.reject(new RenderPoolError('busy'));
      return new Promise<Buffer>((resolve, reject) => {
        const job: Job = { id: nextId++, svg, opts, resolve, reject };
        if (idle !== undefined) start(idle, job);
        else queue.push(job);
      });
    },
    stats: () => ({ workers: slots.length, busy: slots.filter((s) => s.job !== null).length, queued: queue.length, spawned, circuitOpen }),
    async close() {
      closed = true;
      clearRespawns();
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
