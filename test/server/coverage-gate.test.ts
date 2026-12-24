import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';

import { COVERAGE_TIMEOUT_MS } from '../../client/src/lib/api';
import { BusyError, Cancelled, DbFailure, DEFAULT_LIMITS, ReadGate, type ReadLimits } from '../../server/src/coverage/gate';
import { STATEMENT_TIMEOUT_MS } from '../../server/src/coverage/reader';
import { pgSql, type Sql } from '../../server/src/db/sql';

/** An `Sql` that answers every statement with no rows and records how each transaction ended. */
function fakeSql(ended: string[] = []): Sql {
  const sql: Sql = {
    query: async () => ({ rows: [] }),
    async tx(fn) {
      try {
        const out = await fn(sql);
        ended.push('commit');
        return out;
      } catch (err) {
        ended.push('rollback');
        throw err;
      }
    }
  };
  return sql;
}

const limits = (over: Partial<ReadLimits> = {}): ReadLimits => ({ active: 2, waiting: 8, waitMs: 60_000, deadlineMs: 60_000, rows: 1_000, ...over });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Reads that stay open until released, noting the order they started in. */
function held(gate: ReadGate, sql = fakeSql()) {
  const started: number[] = [];
  const release: (() => void)[] = [];
  const read = (n: number) =>
    gate.read(sql, async () => {
      started.push(n);
      await new Promise<void>((resolve) => (release[n] = resolve));
      return n;
    });
  return { started, release, read };
}

describe('ReadGate', () => {
  it('runs two reads at once; the rest start first come, first served', async () => {
    const { started, release, read } = held(new ReadGate(limits()));
    const all = [read(0), read(1), read(2), read(3)];
    await tick();
    expect(started).toEqual([0, 1]);
    release[1]();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    release[0]();
    await tick();
    release[2]();
    release[3]();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3]);
  });

  it('answers the eleventh busy at once', async () => {
    const { started, release, read } = held(new ReadGate(limits()));
    const all = Array.from({ length: 10 }, (_, n) => read(n));
    await expect(read(10)).rejects.toBeInstanceOf(BusyError);
    for (let n = 0; n < 10; n += 1) {
      await tick();
      release[n]();
    }
    await Promise.all(all);
    expect(started).not.toContain(10);
  });

  it('gives up on a read that waited too long, without losing a slot', async () => {
    const { started, release, read } = held(new ReadGate(limits({ active: 1, waitMs: 20 })));
    const first = read(0);
    await expect(read(1)).rejects.toBeInstanceOf(BusyError);
    release[0]();
    await first;
    const next = read(2);
    await tick();
    expect(started).toEqual([0, 2]);
    release[2]();
    await next;
  });

  it('stops a read past its deadline between statements, rolls it back and frees its slot', async () => {
    let now = 0;
    const ended: string[] = [];
    const ran: string[] = [];
    const sql = fakeSql(ended);
    const gate = new ReadGate(limits({ active: 1, deadlineMs: 100, now: () => now }));
    const late = gate.read(sql, (s) =>
      s.tx(async (t) => {
        await t.query('one');
        ran.push('one');
        now = 101;
        await t.query('two');
        ran.push('two');
      })
    );
    await expect(late).rejects.toBeInstanceOf(BusyError);
    expect([ran, ended]).toEqual([['one'], ['rollback']]);
    expect(await gate.read(sql, async () => 'next')).toBe('next');
  });

  it('sends no further statement for an abandoned read, rolls it back and frees its slot at once', async () => {
    const ended: string[] = [];
    const sent: string[] = [];
    const inner = fakeSql(ended);
    const sql: Sql = { ...inner, tx: (fn) => inner.tx((t) => fn({ ...t, query: (text) => (sent.push(text), t.query(text)) })) };
    const gate = new ReadGate(limits({ active: 1 }));
    const abort = new AbortController();
    const read = gate.read(
      sql,
      (s) =>
        s.tx(async (t) => {
          await t.query('one');
          abort.abort();
          await t.query('two');
        }),
      abort.signal
    );
    const next = gate.read(sql, async () => 'next');
    await expect(read).rejects.toBeInstanceOf(Cancelled);
    expect(await next).toBe('next');
    expect(sent).toEqual(['one']);
    expect(ended).toEqual(['rollback']);
    // One slot, released once: a second reader now would have to wait behind this one.
    const { started, release, read: hold } = held(gate);
    const all = [hold(0), hold(1)];
    await tick();
    expect(started).toEqual([0]);
    release[0]();
    await tick();
    release[1]();
    await Promise.all(all);
  });

  it('tells a database failure from a bug, and frees the slot of either', async () => {
    const gate = new ReadGate(limits({ active: 1 }));
    const failing: Sql = { query: () => Promise.reject(new Error('connection lost')), tx: () => Promise.reject(new Error('timeout exceeded')) };
    await expect(gate.read(failing, (s) => s.query('x'))).rejects.toBeInstanceOf(DbFailure);
    await expect(gate.read(failing, (s) => s.tx(async () => 1))).rejects.toBeInstanceOf(DbFailure);
    const inTx = gate.read(fakeSql(), (s) => s.tx(async () => Promise.reject(new TypeError('bug'))));
    await expect(inTx).rejects.toBeInstanceOf(TypeError);
    expect(await gate.read(fakeSql(), async () => 'next')).toBe('next');
  });
});

describe('ReadGate over the pg adapter', () => {
  /** A pool of one client whose statement `WORK` fails with `failure`; `sent` is what reached it. */
  function fakePool(failure?: Error) {
    const sent: string[] = [];
    const client = Object.assign(new EventEmitter(), {
      release: jest.fn(),
      query: async (text: string) => {
        sent.push(text);
        if (text === 'WORK' && failure) throw failure;
        return { rows: [] };
      }
    });
    return { sent, client, sql: pgSql({ connect: async () => client } as unknown as Pool) };
  }
  const work = (s: Sql) => s.tx((t) => t.query('WORK'));
  const rejection = (read: Promise<unknown>) => read.then(() => undefined, (err: unknown) => err);

  it('leaves a read timeout to the adapter: no ROLLBACK, the client discarded, the slot free', async () => {
    const timeout = new Error('Query read timeout');
    const { sent, client, sql } = fakePool(timeout);
    const gate = new ReadGate(limits({ active: 1, waiting: 0 }));
    const err = await rejection(gate.read(sql, work));
    expect(sent).toEqual(['BEGIN', 'WORK']);
    expect(client.release).toHaveBeenCalledWith(timeout);
    expect(err).toBeInstanceOf(DbFailure);
    expect((err as DbFailure).failure).toBe(timeout);
    expect(await gate.read(sql, async () => 'next')).toBe('next');
  });

  it('rolls back after any other database error, still a database failure', async () => {
    const failure = Object.assign(new Error('canceling statement'), { code: '57014' });
    const { sent, sql } = fakePool(failure);
    const err = await rejection(new ReadGate(limits()).read(sql, work));
    expect(sent).toEqual(['BEGIN', 'WORK', 'ROLLBACK']);
    expect((err as DbFailure).failure).toBe(failure);
  });

  it('rolls back after a bug in the callback, which stays a bug even past a caught database error', async () => {
    const { sent, sql } = fakePool(new Error('ignored'));
    const bug = new TypeError('bug');
    const read = new ReadGate(limits()).read(sql, (s) =>
      s.tx(async (t) => {
        await t.query('WORK').catch(() => undefined);
        throw bug;
      })
    );
    expect(await rejection(read)).toBe(bug);
    expect(sent).toEqual(['BEGIN', 'WORK', 'ROLLBACK']);
  });

  it.each(['BEGIN', 'COMMIT', 'checkout'])('counts a failed %s as a database failure', async (at) => {
    const failure = new Error('gone');
    const client = Object.assign(new EventEmitter(), {
      release: jest.fn(),
      query: async (text: string) => {
        if (text === at) throw failure;
        return { rows: [] };
      }
    });
    const connect = async () => {
      if (at === 'checkout') throw failure;
      return client;
    };
    const err = await rejection(new ReadGate(limits()).read(pgSql({ connect } as unknown as Pool), work));
    expect(err).toBeInstanceOf(DbFailure);
  });
});

describe('read budgets', () => {
  it("the client's coverage budget outwaits the server's slowest answer: the wait for a slot, the deadline and the statement it was in", () => {
    expect(COVERAGE_TIMEOUT_MS).toBeGreaterThan(DEFAULT_LIMITS.waitMs + DEFAULT_LIMITS.deadlineMs + STATEMENT_TIMEOUT_MS);
  });
});
