import { PGlite } from '@electric-sql/pglite';

import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { SchemaError, bringUp, columnsOf, type Columns, type Subsystem } from '../../server/src/db/subsystem';
import { resetDb } from '../db';

/** The per-subsystem migration runner against PGlite, with two toy subsystems. */
const versionColumns: Columns[string] = [['version', 'integer', false]];
const itemColumns: Columns[string] = [['id', 'integer', false]];

const ALPHA: Subsystem = {
  name: 'alpha',
  version: 1,
  migrations: [['CREATE TABLE alpha.schema_version (version integer NOT NULL)', 'CREATE TABLE alpha.things (id integer NOT NULL)']],
  expectedColumns: () => ({ schema_version: versionColumns, things: itemColumns })
};

const BETA_1 = ['CREATE TABLE beta.schema_version (version integer NOT NULL)', 'CREATE TABLE beta.items (id integer NOT NULL)'];
const BETA_2 = ['ALTER TABLE beta.items ADD COLUMN label text'];
const BETA: Subsystem = {
  name: 'beta',
  version: 2,
  migrations: [BETA_1, BETA_2],
  expectedColumns: () => ({ items: [...itemColumns, ['label', 'text', true]], schema_version: versionColumns })
};
const BETA_V1: Subsystem = { ...BETA, version: 1, migrations: [BETA_1], expectedColumns: () => ({ items: itemColumns, schema_version: versionColumns }) };

let db: PGlite;
let sql: Sql;

beforeAll(() => {
  db = new PGlite();
  sql = pgliteSql(db);
});
beforeEach(() => resetDb(db));
afterAll(() => db.close());

const versions = async (schema: string): Promise<number[]> => (await sql.query<{ version: number }>(`SELECT version FROM ${schema}.schema_version`)).rows.map((r) => r.version);
const exists = async (schema: string): Promise<boolean> =>
  (await sql.query('SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1', [schema])).rows.length > 0;
/** Everything a refusal must leave alone: every table's columns and the version rows. */
const snapshot = async (schema: string) => {
  const columns = await columnsOf(sql, schema);
  return { columns, versions: columns.schema_version ? await versions(schema) : null };
};

/** A refusal: a SchemaError whose message holds every `words` entry, with the schema as it was. */
async function refuses(s: Subsystem, ...words: string[]): Promise<void> {
  const before = await snapshot(s.name);
  const err = await bringUp(sql, s).then(
    () => undefined,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(SchemaError);
  expect((err as SchemaError).code).toBe('unsupported-schema');
  expect((err as SchemaError).message).toMatch(/^unsupported-schema: /);
  for (const word of words) expect((err as SchemaError).message).toContain(word);
  expect(await snapshot(s.name)).toEqual(before);
}

describe('bringUp: create and migrate', () => {
  it('creates a schema on an empty database, then finds it ready and changes nothing', async () => {
    expect(await bringUp(sql, ALPHA)).toBe('created');
    expect(await columnsOf(sql, 'alpha')).toEqual(ALPHA.expectedColumns());
    expect(await versions('alpha')).toEqual([1]);
    await sql.query('INSERT INTO alpha.things (id) VALUES (7)');

    expect(await bringUp(sql, ALPHA)).toBe('ready');
    expect(await versions('alpha')).toEqual([1]);
    expect((await sql.query('SELECT id FROM alpha.things')).rows).toEqual([{ id: 7 }]);
  });

  it('creates a schema at version 2 with both migrations applied', async () => {
    expect(await bringUp(sql, BETA)).toBe('created');
    expect(await columnsOf(sql, 'beta')).toEqual(BETA.expectedColumns());
    expect(await versions('beta')).toEqual([2]);
  });

  it('migrates a stored version 1 and keeps its rows', async () => {
    await bringUp(sql, BETA_V1);
    await sql.query('INSERT INTO beta.items (id) VALUES (1)');

    expect(await bringUp(sql, BETA)).toBe('migrated');
    expect(await versions('beta')).toEqual([2]);
    expect((await sql.query('SELECT id, label FROM beta.items')).rows).toEqual([{ id: 1, label: null }]);
  });

  it('runs a function migration inside the transaction: a later failure leaves neither its row nor the schema', async () => {
    let inserted: unknown[] = [];
    const s: Subsystem = {
      ...BETA,
      version: 3,
      migrations: [
        BETA_1,
        async (t) => {
          inserted = (await t.query('INSERT INTO beta.items (id) VALUES (1) RETURNING id')).rows;
        },
        async () => {
          throw new Error('seed file is damaged');
        }
      ]
    };
    await expect(bringUp(sql, s)).rejects.toThrow(/beta.*migration 3.*seed file is damaged/);
    await expect(bringUp(sql, s)).rejects.toBeInstanceOf(SchemaError);
    expect(inserted).toEqual([{ id: 1 }]);
    expect(await exists('beta')).toBe(false);
  });

  it('names the failing step and keeps the stored version', async () => {
    await bringUp(sql, BETA_V1);
    await refuses({ ...BETA, migrations: [BETA_1, [...BETA_2, 'ALTER TABLE beta.absent ADD COLUMN x text']] }, 'beta', 'migration 2');
    expect(await versions('beta')).toEqual([1]);
    expect(await columnsOf(sql, 'beta')).toEqual(BETA_V1.expectedColumns());
  });

  it('rethrows the error of a migration whose connection is lost, as it is', async () => {
    const lost = new Error('Connection terminated unexpectedly');
    let down = false;
    const through = (inner: Sql): Sql => ({
      query: async (text, params) => {
        if (down) throw new Error('Client has encountered a connection error and is not queryable');
        if (text === BETA_2[0]) {
          down = true;
          throw lost;
        }
        return inner.query(text, params);
      },
      tx: (fn) => inner.tx((t) => fn(through(t)))
    });
    await expect(bringUp(through(sql), BETA)).rejects.toBe(lost);
    expect(await exists('beta')).toBe(false);
  });
});

describe('bringUp: refusals', () => {
  it('refuses a newer stored version', async () => {
    await bringUp(sql, BETA);
    await sql.query('UPDATE beta.schema_version SET version = 3');
    await refuses(BETA, 'newer', 'update the board');
  });

  it.each([0, -1])('refuses a stored version of %i', async (version) => {
    await bringUp(sql, BETA);
    await sql.query('UPDATE beta.schema_version SET version = $1', [version]);
    await refuses(BETA, `holds ${version}, not a version`);
  });

  it.each([
    ['a fraction', 'numeric', '1.5'],
    ['not a number', 'text', 'two'],
    ['null', 'integer', null]
  ])('refuses a stored version that is %s', async (_, type, version) => {
    await db.exec(`CREATE SCHEMA beta; CREATE TABLE beta.schema_version (version ${type})`);
    await sql.query('INSERT INTO beta.schema_version (version) VALUES ($1)', [version]);
    await refuses(BETA, `holds ${version}, not a version`);
  });

  it('refuses a schema without schema_version', async () => {
    await db.exec('CREATE SCHEMA beta; CREATE TABLE beta.items (id integer NOT NULL)');
    await refuses(BETA, 'schema_version');
  });

  it.each([
    ['no', 'DELETE FROM beta.schema_version', '0 rows'],
    ['two', 'INSERT INTO beta.schema_version (version) VALUES (2)', '2 rows']
  ])('refuses %s rows in schema_version', async (_, damage, words) => {
    await bringUp(sql, BETA);
    await sql.query(damage);
    await refuses(BETA, words);
  });

  it('refuses an extra table in the schema, naming it', async () => {
    await bringUp(sql, BETA);
    await sql.query('CREATE TABLE beta.stray (id integer)');
    await refuses(BETA, 'stray');
  });

  it('refuses a column whose type changed, naming the table', async () => {
    await bringUp(sql, BETA);
    await sql.query('ALTER TABLE beta.items ALTER COLUMN id TYPE bigint');
    await refuses(BETA, 'items');
  });

  it('ignores tables in other schemas', async () => {
    await db.exec('CREATE SCHEMA other; CREATE TABLE other.x (id integer); CREATE TABLE public.y (id integer)');
    expect(await bringUp(sql, ALPHA)).toBe('created');
    expect(await bringUp(sql, ALPHA)).toBe('ready');
  });
});

describe('bringUp: adopt', () => {
  /** What an adopting subsystem does itself: the schema, its tables and the version row. */
  const moveIn = async (t: Sql) => {
    for (const statement of ['CREATE SCHEMA beta', ...BETA_1, ...BETA_2, 'INSERT INTO beta.schema_version (version) VALUES (2)']) await t.query(statement);
    return true;
  };
  const neverRun: Subsystem['migrations'] = [['SELECT 1/0'], ['SELECT 1/0']];

  it('skips the migrations when it returns true', async () => {
    expect(await bringUp(sql, { ...BETA, migrations: neverRun, adopt: moveIn })).toBe('adopted');
    expect(await versions('beta')).toEqual([2]);
  });

  /** BETA with one more migration than the adopted layout has. */
  const later = (statement: string): Subsystem => ({
    ...BETA,
    version: 3,
    migrations: [['SELECT 1/0'], ['SELECT 1/0'], [statement]],
    expectedColumns: () => ({ ...BETA.expectedColumns(), items: [...BETA.expectedColumns().items, ['extra', 'text', true]] })
  });
  /** Moves in at version 1 or 2, building what that version holds. */
  const moveInAt = (version: number) => async (t: Sql) => {
    for (const statement of ['CREATE SCHEMA beta', ...BETA_1, ...(version === 2 ? BETA_2 : [])]) await t.query(statement);
    await t.query('INSERT INTO beta.schema_version (version) VALUES ($1)', [version]);
    return true;
  };

  it.each([1, 2])('runs the migrations past an adoption at version %i', async (at) => {
    const subsystem = later('ALTER TABLE beta.items ADD COLUMN extra text');
    const migrations = [BETA_1, at === 1 ? BETA_2 : ['SELECT 1/0'], subsystem.migrations[2]];

    expect(await bringUp(sql, { ...subsystem, migrations, adopt: moveInAt(at) })).toBe('adopted');
    expect(await versions('beta')).toEqual([3]);
    expect(await columnsOf(sql, 'beta')).toEqual(subsystem.expectedColumns());
  });

  it('rolls the adoption back when a later migration fails', async () => {
    await expect(bringUp(sql, { ...later('SELECT 1/0'), adopt: moveInAt(2) })).rejects.toThrow(/beta migration 3 failed/);
    expect(await exists('beta')).toBe(false);
  });

  it('runs the migrations when it returns false', async () => {
    expect(await bringUp(sql, { ...BETA, adopt: async () => false })).toBe('created');
    expect(await columnsOf(sql, 'beta')).toEqual(BETA.expectedColumns());
  });

  it('creates nothing when it refuses', async () => {
    const refusal = new SchemaError('not the layout to adopt');
    const adopt = async (t: Sql) => {
      await t.query('CREATE SCHEMA beta');
      throw refusal;
    };
    await expect(bringUp(sql, { ...BETA, adopt })).rejects.toBe(refusal);
    expect(await exists('beta')).toBe(false);
  });

  it('is not called when the schema exists', async () => {
    await bringUp(sql, BETA);
    const adopt = jest.fn(async () => true);
    expect(await bringUp(sql, { ...BETA, adopt })).toBe('ready');
    expect(adopt).not.toHaveBeenCalled();
  });

  it('is held to the expected columns', async () => {
    const adopt = async (t: Sql) => {
      await moveIn(t);
      await t.query('CREATE TABLE beta.stray (id integer)');
      return true;
    };
    await expect(bringUp(sql, { ...BETA, adopt })).rejects.toThrow(/stray/);
    expect(await exists('beta')).toBe(false);
  });
});

describe('bringUp: check', () => {
  it('runs after a create, an equal version, a migration and an adoption', async () => {
    const seen: number[][] = [];
    const check = async (t: Sql) => {
      seen.push((await t.query<{ version: number }>('SELECT version FROM beta.schema_version')).rows.map((r) => r.version));
    };
    await bringUp(sql, { ...BETA_V1, check });
    await bringUp(sql, { ...BETA_V1, check });
    await bringUp(sql, { ...BETA, check });
    await resetDb(db);
    await bringUp(sql, {
      ...BETA,
      check,
      adopt: async (t) => {
        for (const statement of ['CREATE SCHEMA beta', ...BETA_1, ...BETA_2, 'INSERT INTO beta.schema_version (version) VALUES (2)']) await t.query(statement);
        return true;
      }
    });
    expect(seen).toEqual([[1], [1], [2], [2]]);
  });

  it('rolls a create back when it throws', async () => {
    const refusal = new SchemaError('public is not as expected');
    const check = async () => {
      throw refusal;
    };
    await expect(bringUp(sql, { ...BETA, check })).rejects.toBe(refusal);
    expect(await exists('beta')).toBe(false);
  });
});

describe('bringUp: before and around the database', () => {
  it.each([
    ['migrations of the wrong length', { ...BETA, version: 3 }],
    ['the name Bad-Name', { ...BETA, name: 'Bad-Name' }]
  ])('throws a plain Error and issues no query for %s', async (_, s: Subsystem) => {
    const calls: string[] = [];
    const recording: Sql = {
      query: async (text) => {
        calls.push(text);
        return { rows: [] };
      },
      tx: (fn) => {
        calls.push('tx');
        return fn(recording);
      }
    };
    const err = await bringUp(recording, s).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SchemaError);
    expect(calls).toEqual([]);
  });

  it('rethrows an adapter error as it is', async () => {
    const refused = new Error('ECONNREFUSED');
    const down: Sql = { query: async () => Promise.reject(refused), tx: async () => Promise.reject(refused) };
    await expect(bringUp(down, ALPHA)).rejects.toBe(refused);
  });

  it('takes the subsystem lock before anything else', async () => {
    const calls: [string, unknown[] | undefined][] = [];
    const recording = (inner: Sql): Sql => ({
      query: (text, params) => {
        calls.push([text, params]);
        return inner.query(text, params);
      },
      tx: (fn) => inner.tx((t) => fn(recording(t)))
    });
    await bringUp(recording(sql), ALPHA);
    expect(calls[0]).toEqual(['SELECT pg_advisory_xact_lock(hashtext($1))', ['audit-manager:alpha']]);
  });
});
