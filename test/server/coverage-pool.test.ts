import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { inProcess } from '../../server/src/coverage/aggregator';
import { BusyError, Cancelled, ReadGate } from '../../server/src/coverage/gate';
import { createAggregator, PooledAggregator, WorkerPool } from '../../server/src/coverage/pool';
import type { Sql } from '../../server/src/db/sql';

const WORKER = join(__dirname, 'coverage-pool-worker.js');

type Done = { name: string; threadId: number };

/** A job that blocks its worker until `release`. */
function held(name: string) {
  const hold = new Int32Array(new SharedArrayBuffer(8));
  return {
    job: { name, hold },
    started: () => Atomics.load(hold, 1) > 0,
    release: () => {
      Atomics.store(hold, 0, 1);
      Atomics.notify(hold, 0);
    }
  };
}

const until = async (what: () => boolean) => {
  for (let i = 0; i < 1000 && !what(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(what()).toBe(true);
};

let pool: WorkerPool;
beforeEach(() => {
  pool = new WorkerPool(WORKER);
});
afterEach(async () => {
  await pool.close();
});

const run = (job: object, signal?: AbortSignal) => pool.run<Done>('summarize', [job], signal);

/** Fills both workers and the whole queue. */
async function full() {
  const jobs = Array.from({ length: 10 }, (_, i) => held(`job-${i}`));
  const results = jobs.map((j) => run(j.job));
  results.forEach((r) => r.catch(() => undefined));
  await until(() => jobs[0].started() && jobs[1].started());
  return { jobs, results };
}

describe('the coverage worker pool', () => {
  it('runs two at once and the rest in arrival order', async () => {
    const { jobs, results } = await full();
    expect(jobs.filter((j) => j.started())).toHaveLength(2);
    for (let i = 0; i < 10; i += 1) {
      await until(() => jobs[i].started());
      // Nothing past the two active ones has started.
      expect(jobs.slice(i + 2).some((j) => j.started())).toBe(false);
      jobs[i].release();
      expect((await results[i]).name).toBe(`job-${i}`);
    }
  });

  it('reuses its two workers', async () => {
    const done = [];
    for (let i = 0; i < 6; i += 1) done.push(run({ name: `${i}` }));
    expect(new Set((await Promise.all(done)).map((d) => d.threadId)).size).toBeLessThanOrEqual(2);
  });

  it('refuses the eleventh job as busy', async () => {
    const { jobs, results } = await full();
    await expect(run({ name: 'over' })).rejects.toBeInstanceOf(BusyError);
    jobs.forEach((j) => j.release());
    await Promise.all(results);
  });

  it('takes a cancelled waiting job out of the queue without ever running it', async () => {
    const first = [held('a'), held('b')];
    const active = first.map((j) => run(j.job));
    await until(() => first.every((j) => j.started()));
    const gone = held('gone');
    const abort = new AbortController();
    const waiting = run(gone.job, abort.signal);
    const after = run({ name: 'after' });
    abort.abort();
    await expect(waiting).rejects.toBeInstanceOf(Cancelled);
    first.forEach((j) => j.release());
    await Promise.all(active);
    expect((await after).name).toBe('after');
    expect(gone.started()).toBe(false);
  });

  it('refuses a job cancelled before it arrives', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(run({ name: 'late' }, abort.signal)).rejects.toBeInstanceOf(Cancelled);
  });

  it('frees the slot of a cancelled active job, which is never released', async () => {
    const stuck = [held('a'), held('b')];
    const aborts = stuck.map(() => new AbortController());
    const active = stuck.map((j, i) => run(j.job, aborts[i].signal));
    await until(() => stuck.every((j) => j.started()));
    const next = [run({ name: 'c' }), run({ name: 'd' })];
    aborts.forEach((a) => a.abort());
    for (const job of active) await expect(job).rejects.toBeInstanceOf(Cancelled);
    expect((await Promise.all(next)).map((d) => d.name)).toEqual(['c', 'd']);
  });

  it.each([
    ['exit', /exited/],
    ['crash', /crashed/],
    ['throw', /bug in the aggregator/]
  ])('fails only the job that ends in %s, and goes on', async (fail, message) => {
    const bad = run({ name: 'bad', fail });
    const good = [run({ name: 'x' }), run({ name: 'y' }), run({ name: 'z' })];
    const err = await bad.catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BusyError);
    expect((err as Error).message).toMatch(message);
    expect((await Promise.all(good)).map((d) => d.name)).toEqual(['x', 'y', 'z']);
  });

  it('fails the job whose worker cannot be started, and goes on', async () => {
    const stuck = [held('a'), held('b')];
    const abort = new AbortController();
    const active = [run(stuck[0].job, abort.signal), run(stuck[1].job)];
    await until(() => stuck.every((j) => j.started()));
    const queued = run({ name: 'queued' });
    // A path `new Worker` throws on synchronously: from `run`, and from the exit of the worker the first job takes with it.
    const file = (pool as unknown as { file: string }).file;
    (pool as unknown as { file: string }).file = 'not-absolute.js';
    abort.abort();
    await expect(active[0]).rejects.toBeInstanceOf(Cancelled);
    await expect(queued).rejects.toThrow(/not-absolute/);
    await expect(run({ name: 'from run' })).rejects.toThrow(/not-absolute/);
    (pool as unknown as { file: string }).file = file;
    expect((await run({ name: 'after' })).name).toBe('after');
    stuck[1].release();
    expect((await active[1]).name).toBe('b');
  });

  it('fails the job whose reply cannot be read, and replaces that worker', async () => {
    const stuck = held('a');
    const job = run(stuck.job);
    await until(() => stuck.started());
    const [slot] = (pool as unknown as { slots: Set<{ worker: import('node:worker_threads').Worker }> }).slots;
    const exited = new Promise((resolve) => slot.worker.once('exit', resolve));
    slot.worker.emit('messageerror', new Error('cannot clone'));
    await expect(job).rejects.toThrow(/cannot clone/);
    await exited;
    expect((await run({ name: 'after' })).name).toBe('after');
  });

  it('rejects everything on close and takes no more', async () => {
    const { results } = await full();
    const outcomes = Promise.allSettled(results);
    await pool.close();
    expect((await outcomes).map((o) => o.status)).toEqual(Array(10).fill('rejected'));
    await expect(run({ name: 'late' })).rejects.toBeInstanceOf(BusyError);
  });
});

describe('createAggregator', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'am-pool-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs in process from TypeScript sources, which have no compiled worker', () => {
    expect(createAggregator(dir, join(dir, 'pool.ts'))).toBe(inProcess);
  });

  it('uses the compiled worker beside it', async () => {
    writeFileSync(join(dir, 'coverage.worker.js'), '');
    const made = createAggregator(dir, join(dir, 'pool.js'));
    expect(made).toBeInstanceOf(PooledAggregator);
    await (made as PooledAggregator).onModuleDestroy();
  });

  it('fails when compiled code has no worker file', () => {
    expect(() => createAggregator(dir, join(dir, 'pool.js'))).toThrow(/coverage\.worker\.js/);
  });
});

describe('a reader waiting at the gate', () => {
  const sql = {} as Sql;

  it('leaves the queue when its request is abandoned', async () => {
    const gate = new ReadGate({ active: 1, waiting: 1, waitMs: 5_000, deadlineMs: 5_000, rows: 1_000 });
    let finish!: () => void;
    const first = gate.read(sql, () => new Promise<void>((r) => (finish = r)));
    const abort = new AbortController();
    const waiting = gate.read(sql, async () => 'ran', abort.signal);
    abort.abort();
    await expect(waiting).rejects.toBeInstanceOf(Cancelled);
    // Its place is free again.
    const next = gate.read(sql, async () => 'next');
    finish();
    await first;
    expect(await next).toBe('next');
  });
});
