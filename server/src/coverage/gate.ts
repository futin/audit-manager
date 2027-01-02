import { Inject, Injectable, Optional } from '@nestjs/common';

import type { Sql } from '../db/sql';

/** Admission of the coverage reads to the shared pool, and the one place their failures are told apart. */

export type ReadLimits = { active: number; waiting: number; waitMs: number; deadlineMs: number; rows: number; now?: () => number };
export const READ_LIMITS = Symbol('READ_LIMITS');

export const DEFAULT_LIMITS: ReadLimits = {
  // Two of the pool's four clients stay free for the ingester, the status pass and board settings.
  active: 2,
  waiting: 8,
  // As long as the pool itself waits for a client: past it the board does better to retry than to hang.
  waitMs: 5_000,
  // Three statement timeouts, far above a healthy 50-run read; it caps what a dozen slow statements could add up to.
  deadlineMs: 15_000,
  // The most evidence rows one read loads (RangeTooLarge in shared/coverage.ts): a read holds them all in memory, its time grows with them, and `active`
  // reads do so at once: the summaries and the files lists keep their slot until their answer is added up; the others,
  // which load one file or one run's plan, give it back when their SQL ends.
  // Measured on test/coverage-benchmark.mjs's data (M1 Max, PostgreSQL 17, a busy machine) against p95 targets of 2 s for the summary
  // and 0.5 s for one file's detail page, and a server of about 1.5 GB with two reads at once. At 235,439 rows (5 runs) the summary took 1.25 s and the
  // file page 0.33 s; at 282,525 rows the two reads drove the server past 1.9 GB. Memory is the tightest, and the limit does not guarantee a bound on it:
  // at and below the limit the server peaked anywhere from 0.7 to 1.55 GB (the benchmark fails above 1.6 GB).
  rows: 200_000
};

/** No slot in time, or the read ran past its deadline: retry shortly. */
export class BusyError extends Error {}
/** The request is gone: nobody is left to answer, so its work gives up its place. */
export class Cancelled extends BusyError {
  constructor() {
    super('the client left');
  }
}
/** The database, or the way to it, failed; anything else thrown by a read is a bug. */
export class DbFailure extends Error {
  constructor(readonly failure: unknown) {
    super('database failure');
  }
}

const database = (err: unknown): never => {
  throw new DbFailure(err);
};

/**
 * `sql` for one read: failures of the database are marked as such, and no statement starts once `check` refuses. Inside a transaction the driver's error
 * is only noted and crosses the boundary as it is, because the adapter reads it to choose between ROLLBACK and dropping the client; it is marked once
 * outside. A `check` refusal is thrown from inside the transaction too, so that ends and releases its client by the same rules.
 */
function guarded(sql: Sql, check: () => void): Sql {
  return {
    query: async (text, params) => {
      check();
      return sql.query(text, params).catch(database) as never;
    },
    tx: async (fn) => {
      // The last statement the database failed, and what the callback threw: the same error, or a bug or refusal of its own.
      let failed: { err: unknown } | undefined;
      let thrown: { err: unknown } | undefined;
      try {
        return await sql.tx(async (t) => {
          try {
            return await fn({
              query: async (text, params) => {
                check();
                return t.query(text, params).catch((err: unknown) => {
                  failed = { err };
                  throw err;
                }) as never;
              },
              tx: (inner) => t.tx(inner)
            });
          } catch (err) {
            thrown = { err };
            throw err;
          }
        });
      } catch (err) {
        if (thrown && thrown.err === err && failed?.err !== err) throw err;
        return database(err);
      }
    }
  };
}

/**
 * At most `active` reads at once and `waiting` more in arrival order; the rest, and a waiter past `waitMs`, are busy. An abandoned waiter leaves. A read
 * keeps its slot until `fn` settles, so what `fn` does with the rows after its SQL counts too; the deadline is checked before a statement only.
 */
@Injectable()
export class ReadGate {
  private readonly limits: ReadLimits;
  private running = 0;
  private readonly queue: (() => void)[] = [];

  constructor(@Optional() @Inject(READ_LIMITS) limits?: ReadLimits) {
    this.limits = limits ?? DEFAULT_LIMITS;
  }

  /** The row limit of one read. */
  get rows(): number {
    return this.limits.rows;
  }

  async read<T>(sql: Sql, fn: (sql: Sql) => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.enter(signal);
    try {
      const now = this.limits.now ?? Date.now;
      const end = now() + this.limits.deadlineMs;
      return await fn(
        guarded(sql, () => {
          // A statement in flight finishes; an abandoned read sends no other and gives its slot up.
          if (signal?.aborted) throw new Cancelled();
          if (now() > end) throw new BusyError('the read passed its deadline');
        })
      );
    } finally {
      this.leave();
    }
  }

  private enter(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Cancelled());
    if (this.running < this.limits.active) {
      this.running += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.limits.waiting) return Promise.reject(new BusyError('the read queue is full'));
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abandon);
      };
      const start = () => {
        stop();
        resolve();
      };
      const giveUp = (err: Error) => {
        stop();
        this.queue.splice(this.queue.indexOf(start), 1);
        reject(err);
      };
      const abandon = () => giveUp(new Cancelled());
      const timer = setTimeout(() => giveUp(new BusyError('no read slot came free')), this.limits.waitMs);
      signal?.addEventListener('abort', abandon);
      this.queue.push(start);
    });
  }

  /** The slot passes straight to the oldest waiter, so a newcomer cannot take it first. */
  private leave(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.running -= 1;
  }
}
