import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import request from 'supertest';

import { DbService, QUERY_LIMITS, defaultSql, type DbDeps, type DbStatus } from '../../server/src/db/db.service';
import { pgSql, pgliteSql, type Sql } from '../../server/src/db/sql';
import { SchemaError, type Columns, type Subsystem } from '../../server/src/db/subsystem';
import { resetDb } from '../db';
import { bootApp, makeHome } from '../fixtures';
import { pgStub, type Reply } from '../pg-stub';

/** The shared database module: statuses, logging and the background pass, with two toy subsystems. */
const toy = (name: string): Subsystem => {
  const columns: Columns = { schema_version: [['version', 'integer', false]] };
  return { name, version: 1, migrations: [[`CREATE TABLE ${name}.schema_version (version integer NOT NULL)`]], expectedColumns: () => columns };
};
const ALPHA = toy('alpha');
const BETA = toy('beta');

let db: PGlite;
let sql: Sql;
const services: DbService[] = [];

beforeAll(() => {
  db = new PGlite();
  sql = pgliteSql(db);
});
beforeEach(() => resetDb(db));
afterEach(async () => {
  for (const service of services.splice(0)) await service.onApplicationShutdown();
});
afterAll(() => db.close());

const makeLog = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
const lines = (log: ReturnType<typeof makeLog>) => log.log.mock.calls.length + log.warn.mock.calls.length + log.error.mock.calls.length;

/** A configured, not yet bootstrapped service over `using`, with the interval out of the way. */
function make(using: Sql = sql, deps: DbDeps = {}) {
  const log = makeLog();
  const service = new DbService({ env: { AM_PG_URL: 'postgres://unused' }, makeSql: () => using, intervalMs: 60_000, log, ...deps });
  services.push(service);
  return { service, log };
}

function boot(using: Sql = sql, deps: DbDeps = {}, subsystems: Subsystem[] = [ALPHA, BETA]) {
  const made = make(using, deps);
  for (const s of subsystems) made.service.register(s);
  made.service.onApplicationBootstrap();
  return made;
}

/** PGlite behind a switch, counting its transactions. */
function switchable() {
  const state = { down: false };
  const tx = jest.fn();
  const wrapped: Sql = {
    query: (text, params) => sql.query(text, params),
    tx: (fn) => {
      tx();
      return state.down ? Promise.reject(new Error('connection refused')) : sql.tx(fn);
    }
  };
  return { state, tx, sql: wrapped };
}

function gate() {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { closed, open };
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe('pgSql: the client a transaction holds', () => {
  /** A pool whose one client fails `LOST` the way pg does when the server cuts the connection: an 'error' event and a rejected query. */
  const fakePool = () => {
    const client = Object.assign(new EventEmitter(), {
      release: jest.fn(),
      query: async (text: string) => {
        if (text !== 'LOST') return { rows: [] };
        client.emit('error', new Error('Connection terminated unexpectedly'));
        throw new Error('terminating connection due to administrator command');
      }
    });
    return { client, pool: { connect: async () => client } as unknown as Pool };
  };

  it('rejects the transaction, and does not crash, when the connection is cut under it', async () => {
    const { client, pool } = fakePool();

    await expect(pgSql(pool).tx((t) => t.query('LOST'))).rejects.toThrow('terminating connection');
    expect(client.release).toHaveBeenCalledWith(expect.any(Error));
    expect(client.listenerCount('error')).toBe(0);
  });

  it('leaves no listener on a client it hands back to the pool', async () => {
    const { client, pool } = fakePool();

    await pgSql(pool).tx((t) => t.query('SELECT 1'));
    expect(client.release).toHaveBeenCalledWith(undefined);
    expect(client.listenerCount('error')).toBe(0);
  });

  it.each([
    ['discards the client at once, with no ROLLBACK, after a read timeout', new Error('Query read timeout'), ['BEGIN', 'WORK']],
    ['rolls back after a statement the server cancelled', Object.assign(new Error('canceling statement'), { code: '57014' }), ['BEGIN', 'WORK', 'ROLLBACK']]
  ])('%s', async (_, failure, sent) => {
    const texts: string[] = [];
    const client = Object.assign(new EventEmitter(), {
      release: jest.fn(),
      query: async (text: string) => {
        texts.push(text);
        if (text === 'WORK') throw failure;
        return { rows: [] };
      }
    });

    await expect(pgSql({ connect: async () => client } as unknown as Pool).tx((t) => t.query('WORK'))).rejects.toBe(failure);
    expect(texts).toEqual(sent);
    expect(client.release).toHaveBeenCalledWith(failure);
  });
});

describe('a database that is connected but does not answer', () => {
  const LIMITS = { statement_timeout: 100, query_timeout: 150 };
  let stub: Awaited<ReturnType<typeof pgStub>>;
  let pool: Sql | undefined;
  afterEach(async () => {
    for (const service of services.splice(0)) await service.onApplicationShutdown();
    await pool?.end?.().catch(() => undefined);
    pool = undefined;
    await stub.close();
  });

  async function against(reply: (text: string) => Reply, limits = LIMITS) {
    stub = await pgStub(reply);
    const conn = (pool = defaultSql(stub.url, makeLog(), limits));
    const made = make({ query: conn.query, tx: conn.tx });
    made.service.register(ALPHA);
    made.service.onApplicationBootstrap();
    return made;
  }
  // Bounded, so a condition that never holds fails the case instead of leaving a loop that keeps Jest from exiting.
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done()).toBe(true);
  };

  it('ends a pass as unavailable, drops the client, and tries again on a new one', async () => {
    const { service, log } = await against((text) => (text === 'BEGIN' ? 'ok' : 'silent'));

    expect(await service.check('alpha')).toBe('unavailable');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Query read timeout'));
    await until(() => stub.open() === 0);
    expect(await service.check('alpha')).toBe('unavailable');
    expect(stub.connections()).toBe(2);
  });

  it('drops the client of a plain query too', async () => {
    stub = await pgStub(() => 'silent');
    pool = defaultSql(stub.url, makeLog(), LIMITS);

    await expect(pool.query('SELECT 1')).rejects.toThrow('Query read timeout');
    await until(() => stub.open() === 0);
  });

  // The stub answers the cancellation at once, so a short limit there could only make a stalled runner fail the case.
  const PATIENT = { statement_timeout: 30_000, query_timeout: 30_000 };

  it.each([
    ['never answered', 'silent', 'Query read timeout', LIMITS],
    ['cancelled by statement_timeout', '57014', 'stub error 57014', PATIENT]
  ])('is unavailable, not unsupported-schema, when a migration statement is %s', async (_, verdict, message, limits) => {
    const { service, log } = await against((text) => (text.startsWith('CREATE TABLE') ? verdict : 'ok'), limits);

    expect(await service.check('alpha')).toBe('unavailable');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(log.error).not.toHaveBeenCalled();
  });

  it('does not take a late answer to its probe for a failed migration', async () => {
    const late: Sql = {
      query: (text, params) => (text.startsWith('CREATE TABLE') ? Promise.reject(new Error('Query read timeout')) : sql.query(text, params)),
      tx: (fn) => fn(late)
    };
    const { service } = boot(late, {}, [ALPHA]);

    expect(await service.check('alpha')).toBe('unavailable');
  });

  it('survives an idle connection being cut, and says so', async () => {
    stub = await pgStub(() => 'ok');
    const log = makeLog();
    pool = defaultSql(stub.url, log, PATIENT);
    await pool.query('SELECT 1');

    stub.cut();
    await until(() => log.warn.mock.calls.length > 0);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('database connection lost'));
  });
});

it('limits a statement on the server, and waits a little longer for the answer', () => {
  expect(QUERY_LIMITS).toEqual({ statement_timeout: 30_000, query_timeout: 35_000 });
});

describe('DbService', () => {
  it('stays not-configured without AM_PG_URL: no connection, one log line in all', async () => {
    const makeSql = jest.fn(() => sql);
    const { service, log } = boot(sql, { env: {}, makeSql });

    expect(service.names()).toEqual(['alpha', 'beta']);
    for (const name of service.names()) {
      expect(service.status(name)).toBe('not-configured');
      expect(service.sql(name)).toBeNull();
      expect(await service.check(name)).toBe('not-configured');
    }
    expect(makeSql).not.toHaveBeenCalled();
    expect(lines(log)).toBe(1);
  });

  it('does not wait for a database that is down, and warns once', async () => {
    const url = `postgres://am:am@127.0.0.1:${await closedPort()}/am`;
    const makeSql = jest.fn((u: string) => pgSql(new Pool({ connectionString: u, connectionTimeoutMillis: 5_000 })));
    const { service, log } = make(sql, { env: { AM_PG_URL: url }, makeSql });
    service.register(ALPHA);

    const started = Date.now();
    service.onApplicationBootstrap();
    expect(Date.now() - started).toBeLessThan(100);
    expect(service.status('alpha')).toBe('unavailable');
    expect(lines(log)).toBe(0);

    expect(await service.check('alpha')).toBe('unavailable');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(await service.check('alpha')).toBe('unavailable');
    expect(lines(log)).toBe(1);
    expect(makeSql).toHaveBeenCalledTimes(1);
  });

  it('opens its own pool when none is injected', async () => {
    const url = `postgres://am:am@127.0.0.1:${await closedPort()}/am`;
    const { service, log } = make(sql, { env: { AM_PG_URL: url }, makeSql: undefined });
    service.register(ALPHA);
    service.onApplicationBootstrap();

    expect(await service.check('alpha')).toBe('unavailable');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('brings both subsystems to ready and hands out their Sql', async () => {
    const { service, log } = boot();

    expect(await service.check('alpha')).toBe('ready');
    expect(await service.check('beta')).toBe('ready');
    expect((await service.sql('alpha')!.query('SELECT version FROM alpha.schema_version')).rows).toEqual([{ version: 1 }]);
    expect(log.log).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['alpha', 'beta'],
    ['beta', 'alpha']
  ])('keeps a newer %s apart from %s, and recovers when it is repaired', async (bad, good) => {
    const first = boot();
    await Promise.all(first.service.names().map((n) => first.service.check(n)));
    await sql.query(`UPDATE ${bad}.schema_version SET version = 2`);

    const { service, log } = boot();
    expect(await service.check(bad)).toBe('unsupported-schema');
    expect(await service.check(good)).toBe('ready');
    expect(service.sql(bad)).toBeNull();
    expect(service.sql(good)).not.toBeNull();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('unsupported-schema: '));

    await sql.query(`UPDATE ${bad}.schema_version SET version = 1`);
    expect(await service.check(bad)).toBe('ready');
    expect(service.sql(bad)).not.toBeNull();
  });

  it('follows a database that goes away and comes back, logging each change once', async () => {
    const flaky = switchable();
    flaky.state.down = true;
    const { service, log } = boot(flaky.sql, {}, [ALPHA]);
    const pass = async (): Promise<DbStatus> => {
      const status = await service.check('alpha');
      expect(service.sql('alpha') === null).toBe(status !== 'ready');
      return status;
    };

    expect([await pass(), await pass()]).toEqual(['unavailable', 'unavailable']);
    flaky.state.down = false;
    expect([await pass(), await pass()]).toEqual(['ready', 'ready']);
    flaky.state.down = true;
    expect([await pass(), await pass()]).toEqual(['unavailable', 'unavailable']);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.log).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs a new cause of the same status once, and the same cause again after ready', async () => {
    let failure: Error | undefined = new Error('connection refused');
    const failing: Sql = { query: sql.query, tx: (fn) => (failure ? Promise.reject(failure) : sql.tx(fn)) };
    const { service, log } = boot(failing, {}, [ALPHA]);
    const twice = async () => {
      await service.check('alpha');
      await service.check('alpha');
    };

    await twice();
    failure = new Error('password authentication failed');
    await twice();
    failure = undefined;
    await twice();
    failure = new Error('password authentication failed');
    await twice();

    expect(log.warn.mock.calls.map(([line]) => String(line).split(': ').pop())).toEqual([
      'connection refused',
      'password authentication failed',
      'password authentication failed'
    ]);
    expect(log.log).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['code', Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    ['name', new AggregateError([], ''), 'AggregateError']
  ])('gives the error %s as the reason when its message is empty', async (_, failure, shown) => {
    const { service, log } = boot({ query: sql.query, tx: () => Promise.reject(failure) }, {}, [ALPHA]);

    await service.check('alpha');

    expect(log.warn).toHaveBeenCalledWith(`alpha database is unavailable, will retry: ${shown}`);
  });

  it('recovers a subsystem on the interval, with no caller', async () => {
    const flaky = switchable();
    flaky.state.down = true;
    const { service } = boot(flaky.sql, { intervalMs: 5 }, [ALPHA]);
    // Bounded, so a timer that does nothing fails the test instead of leaving a loop running.
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    };

    await until(() => flaky.tx.mock.calls.length >= 2);
    expect(flaky.tx.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(service.status('alpha')).toBe('unavailable');
    flaky.state.down = false;
    await until(() => service.status('alpha') === 'ready');
    expect(service.status('alpha')).toBe('ready');
  });

  it('runs onReady on each change to ready, not on every pass', async () => {
    const flaky = switchable();
    const onReady = jest.fn(async () => undefined);
    const { service } = make(flaky.sql);
    service.register(ALPHA, { onReady });
    service.onApplicationBootstrap();

    for (let i = 0; i < 3; i++) expect(await service.check('alpha')).toBe('ready');
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(flaky.sql);
    flaky.state.down = true;
    expect(await service.check('alpha')).toBe('unavailable');
    flaky.state.down = false;
    expect(await service.check('alpha')).toBe('ready');
    expect(onReady).toHaveBeenCalledTimes(2);
  });

  it('runs onReady again on the pass after markStale, and logs nothing for it', async () => {
    const onReady = jest.fn(async () => undefined);
    const { service, log } = make();
    service.register(ALPHA, { onReady });
    service.onApplicationBootstrap();
    expect(await service.check('alpha')).toBe('ready');
    const before = lines(log);

    service.markStale('alpha');
    expect(service.sql('alpha')).toBeNull();
    expect(await service.check('alpha')).toBe('ready');
    expect(onReady).toHaveBeenCalledTimes(2);
    expect(lines(log)).toBe(before);
  });

  it('markStale leaves a status that is not ready as it is', () => {
    const { service } = make(sql, { env: {} });
    service.register(ALPHA);
    service.markStale('alpha');
    expect(service.status('alpha')).toBe('not-configured');
  });

  it('is not ready while onReady is pending', async () => {
    const called = gate();
    const hold = gate();
    const { service } = make();
    service.register(ALPHA, {
      onReady: () => {
        called.open();
        return hold.closed;
      }
    });
    service.onApplicationBootstrap();
    await called.closed;

    expect(service.status('alpha')).toBe('unavailable');
    expect(service.sql('alpha')).toBeNull();
    hold.open();
    expect(await service.check('alpha')).toBe('ready');
  });

  it('is unavailable when onReady throws, and calls it again on the next pass', async () => {
    const onReady = jest.fn(async () => undefined).mockRejectedValueOnce(new SchemaError('cannot load'));
    const { service, log } = make();
    service.register(ALPHA, { onReady });
    service.onApplicationBootstrap();

    expect(await service.check('alpha')).toBe('unavailable');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('cannot load'));
    expect(await service.check('alpha')).toBe('ready');
    expect(onReady).toHaveBeenCalledTimes(2);
  });

  it('joins a check already running for the same name', async () => {
    const counted = switchable();
    const { service } = boot(counted.sql, {}, [ALPHA]);

    expect(await Promise.all([service.check('alpha'), service.check('alpha')])).toEqual(['ready', 'ready']);
    expect(counted.tx).toHaveBeenCalledTimes(1);
  });

  it('does not let a hanging check of one subsystem hold up another', async () => {
    const hold = gate();
    // Runs outside a transaction: PGlite serializes transactions, which would make the hang spread on its own.
    const hanging: Sql = {
      query: async (text, params) => {
        if (params?.[0] === 'audit-manager:alpha') await hold.closed;
        return sql.query(text, params);
      },
      tx: (fn) => fn(hanging)
    };
    const { service } = boot(hanging);

    expect(await service.check('beta')).toBe('ready');
    expect(service.status('alpha')).toBe('unavailable');
    hold.open();
    expect(await service.check('alpha')).toBe('ready');
  });

  it('refuses a duplicate name and an unregistered one', () => {
    const { service } = make();
    service.register(ALPHA);
    expect(() => service.register(toy('alpha'))).toThrow('alpha');
    expect(() => service.status('nope')).toThrow('nope');
    expect(() => service.check('nope')).toThrow('nope');
    expect(() => service.sql('nope')).toThrow('nope');
  });

  it('waits for a running pass on shutdown, then stops the timer and ends the pool once', async () => {
    const counted = switchable();
    const end = jest.fn(async () => undefined);
    const called = gate();
    const hold = gate();
    const { service } = make({ ...counted.sql, end }, { intervalMs: 5 });
    service.register(ALPHA, {
      onReady: () => {
        called.open();
        return hold.closed;
      }
    });
    service.onApplicationBootstrap();
    await called.closed;

    let done = false;
    const shutdown = service.onApplicationShutdown().then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);
    expect(end).not.toHaveBeenCalled();
    hold.open();
    await shutdown;
    await service.onApplicationShutdown();
    // A pass after shutdown would open no transaction, so it is the timer's call to `check` that shows it still running.
    const check = jest.spyOn(service, 'check');
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(check).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
    expect(service.sql('alpha')).toBeNull();
  });
});

describe('bootApp', () => {
  it('keeps a developer AM_PG_URL away from the app and gives it back on close', async () => {
    const saved = process.env.AM_PG_URL;
    const url = `postgres://am:am@127.0.0.1:${await closedPort()}/am`;
    process.env.AM_PG_URL = url;
    try {
      const app = await bootApp({ AM_HOME: makeHome() });
      try {
        expect(process.env.AM_PG_URL).toBeUndefined();
        await request(app.getHttpServer()).get('/api/rows').expect(200);
      } finally {
        await app.close();
      }
      expect(process.env.AM_PG_URL).toBe(url);
    } finally {
      if (saved === undefined) delete process.env.AM_PG_URL;
      else process.env.AM_PG_URL = saved;
    }
  });
});
