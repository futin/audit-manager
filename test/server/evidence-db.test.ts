import { PGlite } from '@electric-sql/pglite';

import { V1_COLUMNS, evidenceSubsystem } from '../../server/src/coverage/evidence-db';
import { DbService } from '../../server/src/db/db.service';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { SchemaError, bringUp, type Subsystem } from '../../server/src/db/subsystem';
import { loadSkill, type EvidenceSchemaModule } from '../../server/src/skill/skill';
import { resetDb } from '../db';
import { ensureSchemaV1 } from '../evidence-v1/ensure-schema';
import v1 from '../evidence-v1/v1.json';

/** The evidence subsystem against PGlite: a fresh database, the move of a version 1 database into `evidence`, and the state of `public` that is refused. */
const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };
const V1_TABLES = Object.keys(v1.columns).sort();
const INDEXES = ['assignments_by_file', 'spans_by_file', 'rounds_by_run', 'event_files_by_file', 'decisions_by_file', 'issues_by_file'];
/** What version 5 drops. */
const DROPPED = ['files_by_path', 'decisions_by_bucket', 'agents_by_shard', 'runs_by_project'];
const BOARD: Subsystem = {
  name: 'board',
  version: 1,
  migrations: [['CREATE TABLE board.schema_version (version integer NOT NULL)']],
  expectedColumns: () => ({ schema_version: [['version', 'integer', false]] })
};

let db: PGlite;
let sql: Sql;
let contract: EvidenceSchemaModule;
let evidence: Subsystem;

beforeAll(async () => {
  contract = (await loadSkill()).evidence;
  evidence = evidenceSubsystem(contract);
  db = new PGlite();
  sql = pgliteSql(db);
});
beforeEach(() => resetDb(db));
afterAll(() => db.close());

async function buildV1(): Promise<void> {
  for (const statement of [...v1.statements, ...v1.rows]) await db.query(statement);
}

/** Every relation a user can read, as `schema.name`. */
async function relations(): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT table_schema || '.' || table_name AS name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1"
  );
  return rows.map((r) => r.name);
}
const schemas = async () => (await db.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'evidence'")).rows.length;
const stored = async (table: string) => (await db.query(`SELECT * FROM ${table} r ORDER BY r::text`)).rows;
const version = async (table: string) => (await db.query<{ version: number }>(`SELECT version FROM ${table}`)).rows;
const indexes = async () => (await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname = 'evidence'")).rows.map((r) => r.indexname);
/** The secondary indexes are those of the current version: every one that stays and none that version 5 drops. */
async function currentIndexes(): Promise<void> {
  const names = await indexes();
  expect(names).toEqual(expect.arrayContaining(INDEXES));
  expect(names.filter((name) => DROPPED.includes(name))).toEqual([]);
}
/** The columns versions 4 and 6 add, null in every row stored before them. */
const PAIR = { pair_dim: null, pair_k: null, pair_accepted: null };
const RETENTION = { removed_at: null, unregistered_since: null };
/** Rows a server of `v` stored, as the current version reads them. */
const upgraded = (table: string, rows: unknown[], v: number) =>
  rows.map((row) => ({ ...(row as object), ...(table === 'agents' && v < 4 ? PAIR : {}), ...(table === 'runs' && v < 6 ? RETENTION : {}) }));
/** The subsystem as an older server had it: its migrations up to `v`, and the tables without the columns later versions add. */
const olderServer = (v: 2 | 3 | 4 | 5 | 6): Subsystem => ({
  ...evidence, version: v, migrations: evidence.migrations.slice(0, v),
  expectedColumns: () => {
    const { agents, runs, ...rest } = evidence.expectedColumns();
    return { ...rest, agents: v < 4 ? agents.slice(0, -3) : agents, runs: v < 6 ? runs.slice(0, -2) : runs };
  }
});

/** A refusal leaves every relation where it was and creates no `evidence` schema. */
async function refused(...named: string[]): Promise<void> {
  const before = await relations();
  const err = await bringUp(sql, evidence).then(() => undefined, (e: unknown) => e as Error);
  expect(err).toBeInstanceOf(SchemaError);
  for (const text of named) expect(err!.message).toContain(text);
  expect(await relations()).toEqual(before);
  expect(await schemas()).toBe(0);
}

describe('a fresh database', () => {
  it('is created at version 7 with every index, and only the guard in public', async () => {
    expect(await bringUp(sql, evidence)).toBe('created');
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    await currentIndexes();
    expect((await relations()).filter((n) => n.startsWith('public.'))).toEqual(['public.schema_version']);
    expect(await version('public.schema_version')).toEqual([{ version: 2 }]);
    expect(await bringUp(sql, evidence)).toBe('ready');
  });

  it('a public holding only the guard is not an adoption: evidence is created fresh', async () => {
    await db.exec('CREATE TABLE public.schema_version ("version" integer NOT NULL CHECK ("version" >= 1)); INSERT INTO public.schema_version VALUES (2)');
    expect(await bringUp(sql, evidence)).toBe('created');
    expect(await version('public.schema_version')).toEqual([{ version: 2 }]);
  });
});

/** A key as one line: `files f (e) -> runs (e)`, `files p (e, file_id)`. */
const keyLine = (table: string, type: string, columns: readonly string[], parent?: string | null, referenced?: readonly string[] | null) =>
  `${table} ${type} (${columns.join(', ')})${parent ? ` -> ${parent} (${(referenced ?? []).join(', ')})` : ''}`;

/** The primary, unique and foreign keys PostgreSQL holds for the schema, each with its columns in key order. */
async function storedKeys(): Promise<string[]> {
  const named = (key: string, relation: string) =>
    `(SELECT array_agg(a.attname::text ORDER BY k.place) FROM unnest(c.${key}) WITH ORDINALITY AS k(num, place)
      JOIN pg_attribute a ON a.attrelid = c.${relation} AND a.attnum = k.num)`;
  const { rows } = await db.query<{ table: string; type: string; columns: string[]; parent: string | null; referenced: string[] | null }>(
    `SELECT t.relname::text AS "table", c.contype::text AS type, ${named('conkey', 'conrelid')} AS columns, p.relname::text AS parent,
       ${named('confkey', 'confrelid')} AS referenced
     FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class p ON p.oid = c.confrelid
     WHERE c.connamespace = 'evidence'::regnamespace AND c.contype IN ('p', 'u', 'f')`
  );
  return rows.map((r) => keyLine(r.table, r.type, r.columns, r.parent, r.referenced)).sort();
}

/** The same lines from `TABLES`. */
const statedKeys = () =>
  contract.TABLES.flatMap((t) => [
    keyLine(t.name, 'p', t.primaryKey),
    ...t.unique.map((columns) => keyLine(t.name, 'u', columns)),
    ...t.foreignKeys.map(([columns, parent, referenced]) => keyLine(t.name, 'f', columns, parent, referenced))
  ]).sort();

// The skill's suite reasons from this metadata (that every foreign key has an index, for one) and cannot open a database, so it is held to one here.
describe('the metadata of TABLES and INDEXES', () => {
  beforeEach(() => bringUp(sql, evidence));

  it('names every primary, unique and foreign key of the database, and no other', async () => {
    expect(statedKeys().length).toBeGreaterThan(30);
    expect(await storedKeys()).toEqual(statedKeys());
  });

  it('differs from a database that holds one key more', async () => {
    await db.query('ALTER TABLE evidence.rounds ADD FOREIGN KEY ("e") REFERENCES evidence.runs ("e")');
    const stored = await storedKeys();
    expect(stored).not.toEqual(statedKeys());
    expect(stored.filter((key) => !statedKeys().includes(key))).toEqual(['rounds f (e) -> runs (e)']);
  });

  it('names every index of the database that is not a key’s own', async () => {
    const { rows } = await db.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'evidence'
         AND indexname NOT IN (SELECT conname FROM pg_constraint WHERE connamespace = 'evidence'::regnamespace)`
    );
    const statedIndexes = contract.INDEXES.map(([name, table, columns]) => `CREATE INDEX ${name} ON evidence.${table} USING btree (${columns.join(', ')})`);
    expect(rows.map((r) => r.indexdef).sort()).toEqual(statedIndexes.sort());
  });

  it('names every check over more than one column', async () => {
    const plain = (condition: string) => condition.replace(/^CHECK|[()"]/g, '').trim();
    const { rows } = await db.query<{ name: string; definition: string }>(
      `SELECT conname::text AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE connamespace = 'evidence'::regnamespace AND contype = 'c' AND cardinality(conkey) > 1`
    );
    const statedChecks = contract.TABLES.flatMap((t) => t.checks.map(([name, condition]) => [`${t.name}_${name}`, plain(condition)]));
    expect(statedChecks).toEqual([['spans_lo_le_hi', 'lo <= hi']]);
    expect(rows.map((r) => [r.name, plain(r.definition)])).toEqual(statedChecks);
  });
});

describe('a version 2 database', () => {
  it('gains the event_files index on its way to version 7, its rows untouched', async () => {
    await buildV1();
    await bringUp(sql, olderServer(2));
    expect(await version('evidence.schema_version')).toEqual([{ version: 2 }]);
    expect(await indexes()).not.toContain('event_files_by_file');
    const before = await stored('evidence.event_files');
    expect(await bringUp(sql, evidence)).toBe('migrated');
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    await currentIndexes();
    expect(await stored('evidence.event_files')).toEqual(before);
    expect(await bringUp(sql, evidence)).toBe('ready');
  });

  it('is not read again by a version 2 server once upgraded: version 7 is refused as newer', async () => {
    await bringUp(sql, evidence);
    await expect(bringUp(sql, olderServer(2))).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('newer') });
  });
});

const shape = async () =>
  (await db.query("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'evidence' ORDER BY table_name, ordinal_position")).rows;

describe('a version 3 database', () => {
  it('gains the pair columns of agents on its way to version 7: its rows untouched, the new columns null, the shape of a fresh database', async () => {
    await bringUp(sql, evidence);
    const fresh = await shape();
    await resetDb(db);

    await buildV1();
    await bringUp(sql, olderServer(3));
    expect(await version('evidence.schema_version')).toEqual([{ version: 3 }]);
    const before: Record<string, Record<string, unknown>[]> = {};
    for (const t of V1_TABLES.filter((name) => name !== 'schema_version')) before[t] = (await stored(`evidence.${t}`)) as Record<string, unknown>[];
    expect(await bringUp(sql, evidence)).toBe('migrated');
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    expect(before.agents.length).toBeGreaterThan(0);
    for (const [t, rows] of Object.entries(before)) {
      expect(await stored(`evidence.${t}`)).toEqual(upgraded(t, rows, 3));
    }
    expect(await shape()).toEqual(fresh);
    expect(await bringUp(sql, evidence)).toBe('ready');
  });
});

describe('a version 4 database', () => {
  it.each([
    ['with all eight indexes', undefined],
    ['with one of the four already dropped by hand', 'DROP INDEX evidence.agents_by_shard']
  ])('%s loses the four redundant ones on its way to version 7, its rows untouched', async (_what, byHand) => {
    await buildV1();
    await bringUp(sql, olderServer(4));
    expect((await version('evidence.schema_version')).map((r) => r.version)).toEqual([4]);
    expect(await indexes()).toEqual(expect.arrayContaining([...INDEXES.filter((name) => !['decisions_by_file', 'issues_by_file'].includes(name)), ...DROPPED]));
    if (byHand) await db.exec(byHand);
    const before: Record<string, unknown[]> = {};
    for (const t of V1_TABLES.filter((name) => name !== 'schema_version')) before[t] = await stored(`evidence.${t}`);
    expect(await bringUp(sql, evidence)).toBe('migrated');
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    await currentIndexes();
    for (const [t, rows] of Object.entries(before)) {
      expect(rows.length).toBeGreaterThan(0);
      expect(await stored(`evidence.${t}`)).toEqual(upgraded(t, rows, 4));
    }
    expect(await bringUp(sql, evidence)).toBe('ready');
  });

  it('is not read again by a version 4 server once upgraded: version 7 is refused as newer', async () => {
    await bringUp(sql, evidence);
    await expect(bringUp(sql, olderServer(4))).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('newer') });
  });
});

describe('a version 5 database', () => {
  it('gains the retention columns and the decisions index on its way to version 7: its rows untouched, both columns null, the shape of a fresh database', async () => {
    await bringUp(sql, evidence);
    const fresh = await shape();
    await resetDb(db);

    await buildV1();
    await bringUp(sql, olderServer(5));
    expect((await version('evidence.schema_version')).map((r) => r.version)).toEqual([5]);
    expect(await indexes()).not.toContain('decisions_by_file');
    const before: Record<string, unknown[]> = {};
    for (const t of V1_TABLES.filter((name) => name !== 'schema_version')) before[t] = await stored(`evidence.${t}`);
    expect(await bringUp(sql, evidence)).toBe('migrated');
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    await currentIndexes();
    for (const [t, rows] of Object.entries(before)) {
      expect(rows.length).toBeGreaterThan(0);
      expect(await stored(`evidence.${t}`)).toEqual(upgraded(t, rows, 5));
    }
    expect(await shape()).toEqual(fresh);
    expect(await bringUp(sql, evidence)).toBe('ready');
  });

  it('is not read again by a version 5 server once upgraded: version 7 is refused as newer', async () => {
    await bringUp(sql, evidence);
    await expect(bringUp(sql, olderServer(5))).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('newer') });
  });
});

describe('a version 6 database', () => {
  it('gains the issues index at version 7: its rows untouched, the shape of a fresh database', async () => {
    await bringUp(sql, evidence);
    const fresh = await shape();
    await resetDb(db);

    await buildV1();
    await bringUp(sql, olderServer(6));
    expect((await version('evidence.schema_version')).map((r) => r.version)).toEqual([6]);
    expect(await indexes()).toContain('decisions_by_file');
    expect(await indexes()).not.toContain('issues_by_file');
    const before: Record<string, unknown[]> = {};
    for (const t of V1_TABLES.filter((name) => name !== 'schema_version')) before[t] = await stored(`evidence.${t}`);
    expect(await bringUp(sql, evidence)).toBe('migrated');
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    await currentIndexes();
    for (const [t, rows] of Object.entries(before)) {
      expect(rows.length).toBeGreaterThan(0);
      expect(await stored(`evidence.${t}`)).toEqual(upgraded(t, rows, 6));
    }
    expect(await shape()).toEqual(fresh);
    expect(await bringUp(sql, evidence)).toBe('ready');
  });

  it('is not read again by a version 6 server once upgraded: version 7 is refused as newer', async () => {
    await bringUp(sql, evidence);
    await expect(bringUp(sql, olderServer(6))).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('newer') });
  });
});

describe('adoption of a version 1 database', () => {
  it('V1_COLUMNS is the frozen version 1 shape', () => {
    expect(V1_COLUMNS).toEqual(v1.columns);
  });

  it('moves every table with its rows, indexes and constraints, leaving only the guard in public', async () => {
    await buildV1();
    const tables = V1_TABLES.filter((t) => t !== 'schema_version');
    const before: Record<string, unknown[]> = {};
    for (const t of tables) before[t] = await stored(`public.${t}`);
    expect(await bringUp(sql, evidence)).toBe('adopted');
    for (const t of tables) {
      expect(before[t].length).toBeGreaterThan(0);
      expect(await stored(`evidence.${t}`)).toEqual(upgraded(t, before[t], 1));
    }
    expect(await version('evidence.schema_version')).toEqual([{ version: 7 }]);
    expect((await relations()).filter((n) => n.startsWith('public.'))).toEqual(['public.schema_version']);
    expect(await version('public.schema_version')).toEqual([{ version: 2 }]);
    await currentIndexes();
    const orphan = "INSERT INTO evidence.files (e, file_id, path) VALUES ('22222222-2222-4222-8222-222222222222', 1, 'x.js')";
    await expect(db.query(orphan)).rejects.toMatchObject({ code: '23503' });
    expect(await bringUp(sql, evidence)).toBe('ready');
  });

  it('a move that fails is unsupported-schema, and nothing is moved', async () => {
    await buildV1();
    // Fails the third table's move inside the real transaction, so the two before it must roll back.
    let moves = 0;
    const failing: Sql = {
      query: sql.query,
      tx: (fn) =>
        sql.tx((t) =>
          fn({
            query: (text, params) => t.query(/SET SCHEMA/.test(text) && ++moves === 3 ? 'ALTER TABLE public.absent SET SCHEMA evidence' : text, params),
            tx: t.tx
          })
        )
    };
    const before = await relations();
    await expect(bringUp(failing, evidence)).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('nothing was changed') });
    expect(await relations()).toEqual(before);
    expect(await schemas()).toBe(0);
  });

  it('a move whose connection is lost rethrows that error as it is, not a schema problem', async () => {
    await buildV1();
    const lost = new Error('Connection terminated unexpectedly');
    let moves = 0;
    let down = false;
    const through = (inner: Sql): Sql => ({
      query: async (text, params) => {
        if (down) throw new Error('Client has encountered a connection error and is not queryable');
        if (/SET SCHEMA/.test(text) && ++moves === 3) {
          down = true;
          throw lost;
        }
        return inner.query(text, params);
      },
      tx: (fn) => inner.tx((t) => fn(through(t)))
    });
    const before = await relations();
    await expect(bringUp(through(sql), evidence)).rejects.toBe(lost);
    expect(await relations()).toEqual(before);
    expect(await schemas()).toBe(0);
  });
});

describe('a public that is not version 1', () => {
  it('refuses an extra table, naming it, and leaves another subsystem ready', async () => {
    await buildV1();
    await db.exec('CREATE TABLE public.notes (body text)');
    await refused('notes');
    const service = new DbService({ env: { AM_PG_URL: 'postgres://unused' }, makeSql: () => sql, log: silent, intervalMs: 60_000 });
    service.register(evidence);
    service.register(BOARD);
    service.onApplicationBootstrap();
    expect(await service.check('board')).toBe('ready');
    expect(await service.check('evidence')).toBe('unsupported-schema');
    await service.onApplicationShutdown();
  });

  it.each([
    ['a view', 'CREATE VIEW public.extra_view AS SELECT 1 AS one', 'extra_view'],
    ['a materialized view', 'CREATE MATERIALIZED VIEW public.extra_matview AS SELECT 1 AS one', 'extra_matview'],
    ['a partitioned table', 'CREATE TABLE public.extra_parts (n integer) PARTITION BY RANGE (n)', 'extra_parts'],
    ['a changed column', 'ALTER TABLE public.files DROP CONSTRAINT files_lines_check; ALTER TABLE public.files ALTER COLUMN lines TYPE text', 'files'],
    ['version 3', 'UPDATE public.schema_version SET version = 3', '3'],
    ['an empty version table', 'DELETE FROM public.schema_version', 'schema_version']
  ])('refuses version 1 with %s', async (_what, change, named) => {
    await buildV1();
    await db.exec(change);
    await refused(named);
  });

  it('refuses a lone version table holding 1', async () => {
    await db.exec('CREATE TABLE public.schema_version ("version" integer NOT NULL); INSERT INTO public.schema_version VALUES (1)');
    await refused('schema_version');
  });
});

describe('a version 1 server', () => {
  it.each(['a fresh', 'an adopted'])('refuses %s database as newer and changes nothing', async (kind) => {
    if (kind === 'an adopted') await buildV1();
    await bringUp(sql, evidence);
    const before = await relations();
    await expect(ensureSchemaV1(sql)).rejects.toThrow(/newer/);
    expect(await relations()).toEqual(before);
  });
});

describe('public while evidence exists', () => {
  beforeEach(async () => {
    await bringUp(sql, evidence);
  });
  const rejects = () =>
    expect(bringUp(sql, evidence)).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('public holds pre-foundation tables') });

  it("refuses version 1's tables restored into public", async () => {
    await db.exec('DROP TABLE public.schema_version');
    await buildV1();
    await rejects();
  });

  it('refuses a guard at 1', async () => {
    await db.exec('UPDATE public.schema_version SET version = 1');
    await rejects();
  });

  it('refuses a guard with two rows', async () => {
    await db.exec('INSERT INTO public.schema_version VALUES (2)');
    await rejects();
  });

  it('refuses a guard of another shape, though it still holds 2', async () => {
    await db.exec('ALTER TABLE public.schema_version ADD COLUMN note text');
    await rejects();
  });

  it('recreates a missing guard when public holds nothing else', async () => {
    await db.exec('DROP TABLE public.schema_version');
    expect(await bringUp(sql, evidence)).toBe('ready');
    expect(await version('public.schema_version')).toEqual([{ version: 2 }]);
  });
});
