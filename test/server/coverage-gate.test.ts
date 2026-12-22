import { BusyError, DbFailure, ReadGate, type ReadLimits } from '../../server/src/coverage/gate';
import type { Sql } from '../../server/src/db/sql';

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

const limits = (over: Partial<ReadLimits> = {}): ReadLimits => ({ active: 2, waiting: 8, waitMs: 60_000, deadlineMs: 60_000, ...over });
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
