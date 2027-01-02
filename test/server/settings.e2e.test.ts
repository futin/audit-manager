import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { BOARD_SETTING_VALUES, DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import { DbService, defaultSql } from '../../server/src/db/db.service';
import { pgliteSql, type Row, type Sql } from '../../server/src/db/sql';
import { SAVE_LIMIT_MS, SettingsService } from '../../server/src/settings/settings.service';
import { resetDb } from '../db';
import v1 from '../evidence-v1/v1.json';
import { bootApp, makeHome } from '../fixtures';
import { pgStub } from '../pg-stub';

const asRoot = process.getuid?.() === 0;
const DEFAULTS = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };
const SOURCE = 'x-settings-source';
const MESSAGES = {
  'not-configured': "Settings can't be saved: no database is configured (AM_PG_URL is unset).",
  unavailable: "Settings can't be saved: the database is unavailable. Try again shortly.",
  'unsupported-schema': "Settings can't be saved: the database schema is not one this board supports."
};

let db: PGlite;
let sql: Sql;
let home: string;
let app: NestExpressApplication | undefined;
let warn: jest.SpyInstance;

beforeAll(() => {
  db = new PGlite();
  sql = pgliteSql(db);
});
afterAll(() => db.close());
beforeEach(async () => {
  await resetDb(db);
  home = makeHome();
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  if (!asRoot) chmodSync(home, 0o700);
  await close();
  jest.restoreAllMocks();
});

const file = () => join(home, 'settings.json');
const imported = () => join(home, 'settings.json.imported');
const writeSettings = (body: unknown) => writeFileSync(file(), typeof body === 'string' ? body : JSON.stringify(body));

async function close(): Promise<void> {
  await app?.close();
  app = undefined;
}
/** Closes the app that is running and boots another over the same home and database. */
async function boot(env: { db?: Sql; waitForDb?: boolean } = { db: sql }): Promise<void> {
  await close();
  app = await bootApp({ AM_HOME: home, ...env });
}
const http = () => request(app!.getHttpServer());
const get = () => http().get('/api/settings').expect(200);
const put = (patch: object) => http().put('/api/settings').send(patch);
const service = () => app!.get(DbService);
const ROW = 'SELECT stale_days AS "staleDays", firm_read_pct AS "firmReadPct", overview_sort AS "overviewSort", trends_range AS "trendsRange" FROM board.settings';
const row = async () => (await db.query(ROW)).rows[0];

/** The database behind a switch. */
function switchable() {
  const state = { down: false };
  const wrapped: Sql = {
    query: (text, params) => sql.query(text, params),
    tx: (fn) => (state.down ? Promise.reject(new Error('connection refused')) : sql.tx(fn))
  };
  return { state, sql: wrapped };
}

/**
 * The database with one step of the next transaction held: the first statement `hold` matches is not sent, and a held COMMIT not made, until `release`,
 * which can fail it instead. `statements` is every statement on the settings row; `reached` settles once the step is waiting.
 */
function holdable() {
  const statements: string[] = [];
  let next: { step: RegExp | 'COMMIT'; reach: () => void; gate: Promise<void> } | undefined;
  const pass = async (is: (step: RegExp | 'COMMIT') => boolean) => {
    if (!next || !is(next.step)) return;
    const { reach, gate } = next;
    next = undefined;
    reach();
    await gate;
  };
  const wrapped: Sql = {
    query: (text, params) => sql.query(text, params),
    tx: (fn) =>
      sql.tx(async (t) => {
        const out = await fn({
          tx: t.tx,
          query: async <T extends Row>(text: string, params?: unknown[]) => {
            if (text.includes('board.settings')) statements.push(text);
            await pass((step) => step !== 'COMMIT' && step.test(text));
            return t.query<T>(text, params);
          }
        });
        await pass((step) => step === 'COMMIT');
        return out;
      })
  };
  const hold = (step: RegExp | 'COMMIT') => {
    let reach!: () => void;
    let release!: (failure?: Error) => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const gate = new Promise<void>((resolve, reject) => (release = (failure) => (failure ? reject(failure) : resolve())));
    next = { step, reach, gate };
    return { reached, release };
  };
  return { sql: wrapped, statements, hold };
}

/**
 * The database whose answer to the COMMIT of the next save is lost: the row is stored and the caller gets an error. With `thenDown` no later transaction
 * succeeds either, until `up`. `statements` is every statement on the settings row since the loss.
 */
function losesCommit() {
  const statements: string[] = [];
  let armed: { thenDown: boolean } | undefined;
  let down = false;
  const wrapped: Sql = {
    query: (text, params) => sql.query(text, params),
    tx: async (fn) => {
      if (down) throw new Error('connection refused');
      let saves = false;
      const out = await sql.tx((t) =>
        fn({
          tx: t.tx,
          query: (text, params) => {
            saves ||= text.startsWith('UPDATE board.settings');
            if (text.includes('board.settings')) statements.push(text);
            return t.query(text, params);
          }
        })
      );
      if (!armed || !saves) return out;
      down = armed.thenDown;
      armed = undefined;
      statements.length = 0;
      throw new Error('Connection terminated');
    }
  };
  return { sql: wrapped, statements, lose: (thenDown = false) => void (armed = { thenDown }), up: () => void (down = false) };
}

describe('settings API', () => {
  const everyValue = (Object.keys(BOARD_SETTING_VALUES) as (keyof typeof BOARD_SETTING_VALUES)[]).flatMap((key) =>
    BOARD_SETTING_VALUES[key].map((value) => [key, value] as [string, string | number])
  );

  it('a new database holds the defaults, which are the shared ones', async () => {
    await boot();
    const res = await get();
    expect(res.body).toEqual(DEFAULTS);
    expect(res.body).toEqual(DEFAULT_BOARD_SETTINGS);
    expect(res.headers[SOURCE]).toBe('database');
  });

  it.each(everyValue)('PUT accepts %s = %p and GET returns it', async (key, value) => {
    await boot();
    await put({ [key]: value }).expect(200);
    expect((await get()).body[key]).toBe(value);
  });

  it.each([
    [{ staleDays: 21 }, 'Unknown value for staleDays: 21'],
    [{ staleDays: 15 }, 'Unknown value for staleDays: 15'],
    [{ firmReadPct: 75 }, 'Unknown value for firmReadPct: 75'],
    [{ colour: 'red' }, 'Unknown setting: colour'],
    // The message proves the object guard answered: without it, [1] would reach the key check and fail as 'Unknown setting: 0'.
    [[1], 'Settings must be a JSON object.']
  ])('PUT %j is 400', async (body, message) => {
    await boot();
    expect((await put(body).expect(400)).body.message).toBe(message);
    expect(await row()).toEqual(DEFAULTS);
  });

  // The valid key comes first, so a save made before every key is checked would store it.
  it.each([
    [{ staleDays: 60, colour: 'red' }, 'Unknown setting: colour'],
    [{ staleDays: 60, firmReadPct: 75 }, 'Unknown value for firmReadPct: 75']
  ])('PUT %j is 400 and stores none of it, the valid key included', async (body, message) => {
    await boot();
    expect((await put(body).expect(400)).body.message).toBe(message);
    expect(await row()).toEqual(DEFAULTS);
    expect((await get()).body).toEqual(DEFAULTS);
  });

  it('PUT merges, returns and persists across a boot, writing no file', async () => {
    await boot();
    const res = await put({ staleDays: 60 }).expect(200);
    expect(res.body).toEqual({ ...DEFAULTS, staleDays: 60 });
    expect(res.headers[SOURCE]).toBe('database');
    await put({ trendsRange: 'all' }).expect(200);
    await boot();
    expect((await get()).body).toEqual({ ...DEFAULTS, staleDays: 60, trendsRange: 'all' });
    expect(existsSync(file())).toBe(false);
  });

  it('PUT {} answers the stored row and writes nothing', async () => {
    await boot();
    await db.query('UPDATE board.settings SET stale_days = 60');
    const xmin = async () => (await db.query('SELECT xmin::text AS x FROM board.settings')).rows;
    const before = await xmin();
    expect((await put({}).expect(200)).body.staleDays).toBe(60);
    expect(await xmin()).toEqual(before);
  });

  it('writes only the patched fields, never the copy', async () => {
    await boot();
    await db.query('UPDATE board.settings SET stale_days = 30, firm_read_pct = 90');
    const res = await put({ trendsRange: 'all' }).expect(200);
    const want = { staleDays: 30, firmReadPct: 90, overviewSort: 'worst', trendsRange: 'all' };
    expect(res.body).toEqual(want);
    expect(res.headers[SOURCE]).toBe('database');
    expect(await row()).toEqual(want);
  });

  it('runs two saves sent together one at a time, so the copy is the last one stored', async () => {
    // The pool can answer transactions out of order, which PGlite alone never does: the first save's answer is held back long enough for a second to pass it.
    let armed = false;
    await boot({
      db: {
        query: (text, params) => sql.query(text, params),
        tx: async (fn) => {
          const hold = armed;
          armed = false;
          const out = await sql.tx(fn);
          if (hold) await new Promise((resolve) => setTimeout(resolve, 200));
          return out;
        }
      }
    });
    armed = true;
    await Promise.all([put({ staleDays: 60 }).expect(200), put({ trendsRange: 'all' }).expect(200)]);
    const want = { ...DEFAULTS, staleDays: 60, trendsRange: 'all' };
    expect(await row()).toEqual(want);
    expect((await get()).body).toEqual(want);
  });

  it('a stored value that is no longer allowed reads as its default', async () => {
    await boot();
    await db.query("UPDATE board.settings SET stale_days = 21, trends_range = 'all'");
    await boot();
    expect((await get()).body).toEqual({ ...DEFAULTS, trendsRange: 'all' });
    await put({ staleDays: 7 }).expect(200);
  });
});

describe('the import of settings.json', () => {
  it('takes every field and renames the file, its bytes unchanged', async () => {
    const body = JSON.stringify({ staleDays: 30, firmReadPct: 90, overviewSort: 'name', trendsRange: 'all' }, null, 4) + '\n';
    writeSettings(body);
    await boot();
    const res = await get();
    expect(res.body).toEqual(JSON.parse(body));
    expect(res.headers[SOURCE]).toBe('database');
    expect(existsSync(file())).toBe(false);
    expect(readFileSync(imported(), 'utf8')).toBe(body);
  });

  it('an invalid field falls back to its default, the others are kept', async () => {
    writeSettings({ staleDays: 30, overviewSort: 'bogus' });
    await boot();
    expect((await get()).body).toEqual({ ...DEFAULTS, staleDays: 30 });
    // The stored row itself: a read validates again, which would hide an unchecked import.
    expect(await row()).toEqual({ ...DEFAULTS, staleDays: 30 });
  });

  it('a value the column cannot hold is left out of the import, which still goes through', async () => {
    writeSettings({ staleDays: 'soon', firmReadPct: 90 });
    await boot();
    expect(service().status('board')).toBe('ready');
    expect((await get()).body).toEqual({ ...DEFAULTS, firmReadPct: 90 });
    expect(await row()).toEqual({ ...DEFAULTS, firmReadPct: 90 });
  });

  const UNUSABLE = ['[1,', '[1,2]', 'null', '42', '"text"', '{"firmReadPct":"80"}', '{"firmReadPct":75}'];
  it.each(UNUSABLE)('a file holding %s gives defaults and is still renamed', async (body) => {
    writeSettings(body);
    await boot();
    expect((await get()).body).toEqual(DEFAULTS);
    expect(await row()).toEqual(DEFAULTS);
    expect(existsSync(file())).toBe(false);
    expect(readFileSync(imported(), 'utf8')).toBe(body);
  });

  const notices = () => warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('settings.json'));

  it('warns once when the file cannot be parsed, naming where it is kept', async () => {
    writeSettings('{"staleDays": 30,');
    await boot();

    expect((await get()).body).toEqual(DEFAULTS);
    expect(notices()).toEqual([expect.stringMatching(/could not be read \(.*JSON.*\).*settings\.json\.imported/)]);
    expect(readFileSync(imported(), 'utf8')).toBe('{"staleDays": 30,');
  });

  it.each(['[1,2]', 'null', '42', '"text"'])('warns once that a file holding %s holds no settings object', async (body) => {
    writeSettings(body);
    await boot();

    expect(notices()).toEqual([expect.stringContaining('holds no settings object')]);
  });

  it('warns once, naming the dropped settings and none of their values', async () => {
    writeSettings({ staleDays: 'soon', firmReadPct: 75, overviewSort: 'name', colour: 'red' });
    await boot();

    const [notice, ...more] = notices();
    expect(more).toEqual([]);
    expect(notice).toContain('staleDays, firmReadPct:');
    for (const unsaid of ['soon', '75', 'overviewSort', 'trendsRange', 'colour', 'red ']) expect(notice).not.toContain(unsaid);
  });

  it('says nothing about omitted settings or keys that are not settings', async () => {
    writeSettings({ staleDays: 30, colour: 'red' });
    await boot();

    expect((await get()).body.staleDays).toBe(30);
    expect(warn).not.toHaveBeenCalled();
  });

  (asRoot ? it.skip : it)('warns once when the file cannot be opened', async () => {
    writeSettings({ staleDays: 30 });
    chmodSync(file(), 0o000);
    await boot();

    expect((await get()).body).toEqual(DEFAULTS);
    expect(notices()).toEqual([expect.stringMatching(/could not be read \(EACCES.*settings\.json\.imported/)]);
    chmodSync(imported(), 0o600);
  });

  it('says nothing when there is no file', async () => {
    await boot();

    await get();
    expect(warn).not.toHaveBeenCalled();
  });

  it('never overwrites a stored row with a later file, which is renamed', async () => {
    writeSettings({ staleDays: 30 });
    await boot();
    writeSettings({ staleDays: 7 });
    await boot();
    expect((await get()).body.staleDays).toBe(30);
    expect(existsSync(file())).toBe(false);
  });

  (asRoot ? it.skip : it)('a file that cannot be renamed is imported, warned about once and renamed by a later boot', async () => {
    writeSettings({ staleDays: 30 });
    chmodSync(home, 0o500);
    await boot();
    expect((await get()).body.staleDays).toBe(30);
    expect(service().status('board')).toBe('ready');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(existsSync(file())).toBe(true);
    await close();
    chmodSync(home, 0o700);
    writeSettings({ staleDays: 7 });
    await boot();
    expect((await get()).body.staleDays).toBe(30);
    expect(existsSync(file())).toBe(false);
  });

  it('a deleted row is seeded again, by a save and by a load, with one warning each', async () => {
    await boot();
    await db.query('DELETE FROM board.settings');
    expect((await put({ staleDays: 7 }).expect(200)).body).toEqual({ ...DEFAULTS, staleDays: 7 });
    expect(warn).toHaveBeenCalledTimes(1);

    await db.query('DELETE FROM board.settings');
    writeSettings({ firmReadPct: 90 });
    warn.mockClear();
    await boot();
    expect((await get()).body).toEqual({ ...DEFAULTS, firmReadPct: 90 });
    expect(await row()).toEqual({ ...DEFAULTS, firmReadPct: 90 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('without a loaded database', () => {
  it('answers defaults and refuses a save until the first load', async () => {
    await boot();
    await db.query("UPDATE board.settings SET stale_days = 30, trends_range = 'all'");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    await boot({ db: { query: (text, params) => sql.query(text, params), tx: (fn) => gate.then(() => sql.tx(fn)) }, waitForDb: false });

    const before = await get();
    expect(before.body).toEqual(DEFAULTS);
    expect(before.headers[SOURCE]).toBe('defaults');
    expect((await put({ staleDays: 7 }).expect(503)).body).toEqual({ message: MESSAGES.unavailable, code: 'unavailable' });

    open();
    await service().check('board');
    const after = await get();
    expect(after.body).toEqual({ ...DEFAULTS, staleDays: 30, trendsRange: 'all' });
    expect(after.headers[SOURCE]).toBe('database');
  });

  it('keeps the loaded copy while the database is away, and saves again when it is back', async () => {
    const flaky = switchable();
    await boot({ db: flaky.sql });
    await put({ staleDays: 30 }).expect(200);
    flaky.state.down = true;
    await service().check('board');
    const res = await get();
    expect(res.body.staleDays).toBe(30);
    expect(res.headers[SOURCE]).toBe('database');
    expect((await put({ staleDays: 7 }).expect(503)).body.code).toBe('unavailable');
    flaky.state.down = false;
    await service().check('board');
    await put({ staleDays: 7 }).expect(200);
  });

  it('a write that throws is 503 and changes neither the copy nor the status', async () => {
    const failing: Sql = {
      query: (text, params) => sql.query(text, params),
      tx: (fn) =>
        sql.tx((t) =>
          fn({ tx: t.tx, query: (text, params) => (text.startsWith('UPDATE board.settings') ? Promise.reject(new Error('disk full')) : t.query(text, params)) })
        )
    };
    await boot();
    await db.query('UPDATE board.settings SET stale_days = 30');
    await boot({ db: failing });
    expect((await put({ staleDays: 7 }).expect(503)).body).toEqual({ message: MESSAGES.unavailable, code: 'unavailable' });
    const after = await get();
    expect(after.body).toEqual({ ...DEFAULTS, staleDays: 30 });
    expect(after.headers[SOURCE]).toBe('database');
    expect(service().status('board')).toBe('ready');
  });

  it('answers 503, not nothing, when the database stops answering, and saves again when it is back', async () => {
    const stub = await pgStub((text) => (text === 'BEGIN' ? 'ok' : 'silent'));
    const silent = defaultSql(stub.url, { log: jest.fn(), warn: jest.fn(), error: jest.fn() }, { statement_timeout: 100, query_timeout: 150 });
    const state = { silent: false };
    try {
      await boot({ db: { query: (text, params) => sql.query(text, params), tx: (fn) => (state.silent ? silent.tx(fn) : sql.tx(fn)) } });
      state.silent = true;

      const res = await put({ staleDays: 30 }).expect(503);
      expect(res.body).toMatchObject({ code: 'unavailable', message: MESSAGES.unavailable });
      expect(await service().check('board')).toBe('unavailable');

      state.silent = false;
      expect(await service().check('board')).toBe('ready');
      expect((await put({ staleDays: 30 }).expect(200)).body.staleDays).toBe(30);
    } finally {
      await close();
      await silent.end?.();
      await stub.close();
    }
  });

  it('a save stored although the answer to its COMMIT was lost is a success: the row is read again, locked, and served', async () => {
    const lossy = losesCommit();
    await boot({ db: lossy.sql });
    lossy.lose();
    expect((await put({ staleDays: 30 }).expect(200)).body).toEqual({ ...DEFAULTS, staleDays: 30 });
    expect(await row()).toEqual({ ...DEFAULTS, staleDays: 30 });
    expect((await get()).body).toEqual({ ...DEFAULTS, staleDays: 30 });
    expect(warn).not.toHaveBeenCalled();
    expect(service().status('board')).toBe('ready');
    // PostgreSQL may still be finishing the COMMIT: only a locking read waits for it, which one PGlite connection cannot show.
    expect(lossy.statements.at(-1)).toMatch(/^SELECT stale_days .* FOR UPDATE$/);
  });

  it('a save whose COMMIT answer was lost and whose row cannot be read again is busy, and the next pass loads the row', async () => {
    const lossy = losesCommit();
    await boot({ db: lossy.sql });
    lossy.lose(true);
    expect((await put({ staleDays: 30 }).expect(503)).body).toEqual({
      message: 'The database did not confirm the save in time. It may still be stored: reload the board to see.',
      code: 'busy'
    });
    expect(warn.mock.calls).toEqual([['could not save the board settings: Connection terminated']]);
    expect((await get()).body).toEqual(DEFAULTS);
    lossy.up();
    expect(await service().check('board')).toBe('ready');
    expect((await get()).body).toEqual({ ...DEFAULTS, staleDays: 30 });
  });

  it('with no database a save is not-configured, an invalid one still 400', async () => {
    await boot({});
    expect((await put({ staleDays: 7 }).expect(503)).body).toEqual({ message: MESSAGES['not-configured'], code: 'not-configured' });
    await put({ staleDays: 15 }).expect(400);
  });

  it('with a database that fails a save is unavailable', async () => {
    const flaky = switchable();
    flaky.state.down = true;
    await boot({ db: flaky.sql });
    expect((await put({ staleDays: 7 }).expect(503)).body).toEqual({ message: MESSAGES.unavailable, code: 'unavailable' });
  });

  it('with a newer board schema a save is unsupported-schema', async () => {
    await boot();
    await db.query('UPDATE board.schema_version SET version = 99');
    await boot();
    expect((await put({ staleDays: 7 }).expect(503)).body).toEqual({ message: MESSAGES['unsupported-schema'], code: 'unsupported-schema' });
  });

  it('with AM_PG_URL unset settings.json is neither read nor touched', async () => {
    writeSettings({ staleDays: 30 });
    await boot({});
    const res = await get();
    expect(res.body).toEqual(DEFAULTS);
    expect(res.headers[SOURCE]).toBe('defaults');
    expect(readFileSync(file(), 'utf8')).toBe('{"staleDays":30}');
    expect(existsSync(imported())).toBe(false);
    await http().get('/api/rows').expect(200);
  });

  it('an unsupported evidence schema leaves the settings working', async () => {
    for (const statement of [...v1.statements, ...v1.rows]) await db.query(statement);
    await db.query('CREATE TABLE public.notes (body text)');
    await boot();
    expect(service().status('evidence')).toBe('unsupported-schema');
    expect((await put({ staleDays: 7 }).expect(200)).body.staleDays).toBe(7);
    expect((await get()).body.staleDays).toBe(7);
  });
});

describe('a save the database does not finish in time', () => {
  const LIMIT = 200;
  const NOTHING_STORED = { message: "Settings can't be saved: the database did not answer in time. Nothing was stored. Try again shortly.", code: 'busy' };
  const MAY_BE_STORED = { message: 'The database did not confirm the save in time. It may still be stored: reload the board to see.', code: 'busy' };
  const UPDATE = /^UPDATE board\.settings/;
  const LAST_SELECT = /^SELECT stale_days/;

  let held: ReturnType<typeof holdable>;
  let release: (failure?: Error) => void = () => undefined;
  beforeEach(async () => {
    held = holdable();
    await boot({ db: held.sql });
    held.statements.length = 0;
    app!.get(SettingsService).saveLimitMs = LIMIT;
  });
  // A failed case must not leave the shared database inside the held transaction.
  afterEach(() => release());

  /** Holds `step`, sends a save of `staleDays: 30` and waits until it is stuck there; `answer` is its response. */
  async function stick(step: RegExp | 'COMMIT') {
    const h = held.hold(step);
    release = h.release;
    const from = Date.now();
    const answer = put({ staleDays: 30 }).then((res) => ({ status: res.status, body: res.body as unknown, ms: Date.now() - from }));
    await h.reached;
    return { answer };
  }
  /** Once the stuck transaction has ended: the stored value and the one the server answers from, then a save that must go through. */
  async function settlesAt(staleDays: number) {
    expect(await row()).toEqual({ ...DEFAULTS, staleDays });
    expect((await get()).body).toEqual({ ...DEFAULTS, staleDays });
    app!.get(SettingsService).saveLimitMs = SAVE_LIMIT_MS;
    expect((await put({ staleDays: 60 }).expect(200)).body.staleDays).toBe(60);
    expect(await row()).toEqual({ ...DEFAULTS, staleDays: 60 });
    expect((await get()).body).toEqual({ ...DEFAULTS, staleDays: 60 });
  }

  it('the limit is 10 s', async () => {
    expect(SAVE_LIMIT_MS).toBe(10_000);
    await boot();
    expect(app!.get(SettingsService).saveLimitMs).toBe(SAVE_LIMIT_MS);
  });

  it.each([
    ['UPDATE', UPDATE],
    ['last SELECT', LAST_SELECT]
  ])('%s held: nothing is stored, no further statement runs and nothing is logged', async (_name, step) => {
    const { answer } = await stick(step);
    const { status, body, ms } = await answer;
    expect({ status, body }).toEqual({ status: 503, body: NOTHING_STORED });
    expect(ms).toBeGreaterThanOrEqual(LIMIT - 10);
    expect(ms).toBeLessThan(LIMIT * 10);

    const sent = [...held.statements];
    expect(sent.at(-1)).toMatch(step);
    release();
    expect(await row()).toEqual(DEFAULTS);
    expect(held.statements).toEqual(sent);
    expect(warn).not.toHaveBeenCalled();
    await settlesAt(14);
  });

  it('UPDATE held and then failed by the database: nothing is stored or logged', async () => {
    const { answer } = await stick(UPDATE);
    expect(await answer).toMatchObject({ status: 503, body: NOTHING_STORED });
    release(new Error('canceling statement due to statement timeout'));
    await settlesAt(14);
    expect(warn).not.toHaveBeenCalled();
  });

  it('COMMIT held: the save may still be stored, and the copy follows when it is', async () => {
    const { answer } = await stick('COMMIT');
    expect(await answer).toMatchObject({ status: 503, body: MAY_BE_STORED });
    expect((await get()).body.staleDays).toBe(14);
    release();
    await settlesAt(30);
  });

  it('COMMIT held and then failed: the log says the save was lost', async () => {
    const { answer } = await stick('COMMIT');
    expect(await answer).toMatchObject({ status: 503, body: MAY_BE_STORED });
    release(new Error('connection lost'));
    await settlesAt(14);
    expect(warn.mock.calls).toEqual([['could not save the board settings: connection lost']]);
  });

  it.each([
    ['UPDATE', UPDATE, NOTHING_STORED, 14],
    ['COMMIT', 'COMMIT', MAY_BE_STORED, 30]
  ] as const)('%s held: a second save waits its limit out in the queue and never reaches the database', async (_name, step, first, stored) => {
    const { answer } = await stick(step);
    const sent = [...held.statements];
    const asked = jest.spyOn(service(), 'sql');
    const second = await put({ staleDays: 60 }).expect(503);
    expect(second.body).toEqual(NOTHING_STORED);
    expect(await answer).toMatchObject({ status: 503, body: first });
    release();
    expect(await row()).toEqual({ ...DEFAULTS, staleDays: stored });
    expect(held.statements).toEqual(sent);
    expect(asked).not.toHaveBeenCalledWith('board');
    await settlesAt(stored);
  });

  it('a COMMIT that rolled back and said so before the limit is unavailable, with one warning', async () => {
    app!.get(SettingsService).saveLimitMs = SAVE_LIMIT_MS;
    const { answer } = await stick('COMMIT');
    release(new Error('connection lost'));
    expect(await answer).toMatchObject({ status: 503, body: { message: MESSAGES.unavailable, code: 'unavailable' } });
    await settlesAt(14);
    expect(warn.mock.calls).toEqual([['could not save the board settings: connection lost']]);
  });

  it('a wrong value is a 400 at once while a save is stuck', async () => {
    app!.get(SettingsService).saveLimitMs = SAVE_LIMIT_MS;
    const { answer } = await stick(UPDATE);
    expect((await put({ staleDays: 15 }).expect(400)).body.message).toBe('Unknown value for staleDays: 15');
    release();
    expect((await answer).status).toBe(200);
  });

  it('a database that fails before the limit is unavailable, as ever', async () => {
    const { answer } = await stick(UPDATE);
    release(new Error('connection refused'));
    expect(await answer).toMatchObject({ status: 503, body: { message: MESSAGES.unavailable, code: 'unavailable' } });
    await settlesAt(14);
  });
});
