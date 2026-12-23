import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { OnModuleDestroy } from '@nestjs/common';

import { type Aggregator, inProcess } from './aggregator';
import { BusyError, Cancelled } from './gate';

/** The aggregation and the source reads off the API's event loop, in a few worker threads. */

export type WorkerJob = { kind: keyof Aggregator; args: unknown[] };
/** One per job. `error` is a stack, for the server's log only. */
export type WorkerReply = { ok: true; value: unknown } | { ok: false; error: string };

type Job = WorkerJob & { resolve: (value: unknown) => void; reject: (err: Error) => void };
/** `retired`: stopping, so it takes no more jobs; it keeps its place until it has exited, which is what holds the cap. */
type Slot = { worker: Worker; job: Job | null; retired: boolean };

/**
 * At most `size` jobs at once, each in its own worker, and `waiting` more in arrival order; the rest are busy. A worker that dies fails its own job and
 * is replaced by the next one that needs it. A synchronous job cannot be interrupted, so abandoning an active one stops its worker.
 */
export class WorkerPool {
  private readonly slots = new Set<Slot>();
  private readonly queue: Job[] = [];
  private closed = false;

  constructor(
    private readonly file: string,
    private readonly size = 2,
    private readonly waiting = 8
  ) {}

  run<T>(kind: keyof Aggregator, args: unknown[], signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new BusyError('the server is shutting down'));
    if (signal?.aborted) return Promise.reject(new Cancelled());
    if (this.queue.length >= this.waiting && !this.hasRoom()) return Promise.reject(new BusyError('the aggregation queue is full'));
    return new Promise<T>((resolve, reject) => {
      const abandon = () => this.abandon(job);
      const settled = () => signal?.removeEventListener('abort', abandon);
      const job: Job = {
        kind,
        args,
        resolve: (value) => {
          settled();
          resolve(value as T);
        },
        reject: (err) => {
          settled();
          reject(err);
        }
      };
      signal?.addEventListener('abort', abandon);
      this.queue.push(job);
      this.dispatch();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(new BusyError('the server is shutting down'));
    await Promise.all(
      [...this.slots].map((slot) => {
        this.fail(slot, new BusyError('the server is shutting down'));
        return slot.worker.terminate();
      })
    );
  }

  private hasRoom(): boolean {
    return this.slots.size < this.size || [...this.slots].some((s) => !s.job && !s.retired);
  }

  private dispatch(): void {
    while (this.queue.length > 0) {
      let slot = [...this.slots].find((s) => !s.job && !s.retired);
      if (!slot) {
        if (this.slots.size >= this.size) return;
        try {
          slot = this.spawn();
        } catch (err) {
          // Thread creation can fail synchronously, here also inside a worker's own event handler, where a throw would end the process.
          this.queue.shift()!.reject(err as Error);
          continue;
        }
      }
      const job = this.queue.shift()!;
      try {
        slot.worker.postMessage({ kind: job.kind, args: job.args } satisfies WorkerJob);
        slot.job = job;
      } catch (err) {
        job.reject(err as Error);
      }
    }
  }

  private spawn(): Slot {
    const slot: Slot = { worker: new Worker(this.file), job: null, retired: false };
    this.slots.add(slot);
    slot.worker.on('message', (reply: WorkerReply) => {
      const { job } = slot;
      if (!job) return;
      slot.job = null;
      if (reply.ok) job.resolve(reply.value);
      else job.reject(new Error(reply.error));
      this.dispatch();
    });
    slot.worker.on('error', (err: Error) => this.fail(slot, new Error(`the coverage worker failed: ${err.stack ?? err}`)));
    // A reply that cannot be deserialized settles nothing by itself.
    slot.worker.on('messageerror', (err: Error) => {
      this.fail(slot, new Error(`the coverage worker's reply could not be read: ${err.message}`));
      void slot.worker.terminate();
    });
    slot.worker.on('exit', (code) => {
      this.fail(slot, new Error(`the coverage worker exited (code ${code})`));
      this.slots.delete(slot);
      if (!this.closed) this.dispatch();
    });
    return slot;
  }

  /** The slot takes no more jobs, and the one it holds is over. */
  private fail(slot: Slot, err: Error): void {
    const { job } = slot;
    slot.job = null;
    slot.retired = true;
    job?.reject(err);
  }

  /** Its request is gone: a waiting job leaves the queue, an active one takes its worker with it. */
  private abandon(job: Job): void {
    const at = this.queue.indexOf(job);
    if (at >= 0) {
      this.queue.splice(at, 1);
      job.reject(new Cancelled());
      return;
    }
    const slot = [...this.slots].find((s) => s.job === job);
    if (!slot) return;
    this.fail(slot, new Cancelled());
    void slot.worker.terminate();
  }
}

/** The aggregator over the pool; Nest closes it with the module. */
export class PooledAggregator implements Aggregator, OnModuleDestroy {
  constructor(private readonly pool: WorkerPool) {}

  summarize: Aggregator['summarize'] = (facts, filters, signal) => this.pool.run('summarize', [facts, filters], signal);
  files: Aggregator['files'] = (facts, filters, query, signal) => this.pool.run('files', [facts, filters, query], signal);
  file: Aggregator['file'] = (facts, filters, query, signal) => this.pool.run('file', [facts, filters, query], signal);
  next: Aggregator['next'] = (facts, later, query, signal) => this.pool.run('next', [facts, later, query], signal);
  source: Aggregator['source'] = (request, signal) => this.pool.run('source', [request], signal);
  current: Aggregator['current'] = (facts, signal) => this.pool.run('current', [facts], signal);
  currentFiles: Aggregator['currentFiles'] = (facts, query, signal) => this.pool.run('currentFiles', [facts, query], signal);
  currentFile: Aggregator['currentFile'] = (facts, query, signal) => this.pool.run('currentFile', [facts, query], signal);

  onModuleDestroy(): Promise<void> {
    return this.pool.close();
  }
}

/**
 * The pool over the compiled worker beside this file. TypeScript sources (ts-jest) have none and aggregate in process; compiled code without its worker
 * is a broken build and must not start.
 */
export function createAggregator(dir: string = __dirname, self: string = __filename): Aggregator {
  const worker = join(dir, 'coverage.worker.js');
  if (existsSync(worker)) return new PooledAggregator(new WorkerPool(worker));
  if (self.endsWith('.ts')) return inProcess;
  throw new Error(`the coverage worker is missing: ${worker}`);
}
