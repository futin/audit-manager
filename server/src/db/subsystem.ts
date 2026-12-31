import { isReadTimeout, reason } from './errors';
import type { Sql } from './sql';

export type Migration = readonly string[] | ((sql: Sql) => Promise<void>);
/** Table → `[column, information_schema data_type, nullable]`, in column order. */
export type Columns = Record<string, [string, string, boolean][]>;

/** One PostgreSQL schema the server owns, and how to bring it to its version. */
export type Subsystem = {
  /** The PostgreSQL schema. */
  name: string;
  /** Equals `migrations.length`. */
  version: number;
  migrations: readonly Migration[];
  /** The stored shape at `version`, the `schema_version` table included. */
  expectedColumns(): Columns;
  /**
   * Called only while the schema is absent: true = moved in, its version row written (later migrations then run), false = nothing to adopt,
   * SchemaError = refuse.
   */
  adopt?(sql: Sql): Promise<boolean>;
  /** An extra condition on every pass; throws SchemaError. */
  check?(sql: Sql): Promise<void>;
};

/**
 * The one typed failure for a database the server cannot trust: tables but no version, a newer version, a damaged version table, a schema that differs
 * from the contract or a migration that fails. Nothing is ever dropped or recreated to recover.
 */
export class SchemaError extends Error {
  readonly code = 'unsupported-schema';
  constructor(message: string) {
    super(`unsupported-schema: ${message}`);
    this.name = 'SchemaError';
  }
}

const NAME = /^[a-z][a-z0-9_]*$/;

type ColumnRow = { table_name: string; column_name: string; data_type: string; is_nullable: string };

export async function columnsOf(sql: Sql, schema: string): Promise<Columns> {
  const { rows } = await sql.query<ColumnRow>(
    'SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position',
    [schema]
  );
  const columns: Columns = {};
  for (const r of rows) (columns[r.table_name] ??= []).push([r.column_name, r.data_type, r.is_nullable === 'YES']);
  return columns;
}

async function storedVersion(t: Sql, name: string): Promise<number> {
  const found = await t.query("SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'schema_version'", [name]);
  if (!found.rows.length) throw new SchemaError(`schema ${name} holds no schema_version table`);
  const { rows } = await t.query<{ version: unknown }>(`SELECT version FROM ${name}.schema_version`);
  if (rows.length !== 1) throw new SchemaError(`${name}.schema_version holds ${rows.length} rows, not one`);
  const version = Number(rows[0].version);
  if (!Number.isInteger(version) || version < 1) throw new SchemaError(`${name}.schema_version holds ${String(rows[0].version)}, not a version`);
  return version;
}

/**
 * Whether the transaction's connection still answers after a failure. A live one either runs the probe (the failure was not a statement's) or rejects
 * it as part of an aborted transaction (SQLSTATE 25P02); anything else means the connection is gone.
 */
async function answers(t: Sql): Promise<boolean> {
  try {
    await t.query('SELECT 1');
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === '25P02';
  }
}

/**
 * A statement that ran out of time: cancelled by the server (SQLSTATE 57014) or given up on by `pg`. Neither says anything about the schema, and the probe
 * below could not tell: it would be refused as aborted, or answered once a slow statement ends.
 */
const timedOut = (err: unknown) => (err as { code?: unknown }).code === '57014' || isReadTimeout(err);

/** Runs one step that changes the schema: a failing statement is a SchemaError naming the step, a lost connection or a timeout is rethrown as it is. */
export async function changeStep(t: Sql, name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (timedOut(err) || !(await answers(t))) throw err;
    throw new SchemaError(`${name} failed: ${reason(err)}; nothing was changed`);
  }
}

/** Runs the migrations that take the schema from version `from` to the contract's. */
async function migrate(t: Sql, s: Subsystem, from: number): Promise<void> {
  for (let step = from + 1; step <= s.version; step++) {
    const migration = s.migrations[step - 1];
    await changeStep(t, `${s.name} migration ${step}`, async () => {
      if (typeof migration === 'function') await migration(t);
      else for (const statement of migration) await t.query(statement);
    });
  }
}

/** `migrate`, then the version row, which must already be there. */
async function upgrade(t: Sql, s: Subsystem, from: number): Promise<void> {
  await migrate(t, s, from);
  await t.query(`UPDATE ${s.name}.schema_version SET version = $1`, [s.version]);
}

async function verify(t: Sql, s: Subsystem): Promise<void> {
  const version = await storedVersion(t, s.name);
  if (version !== s.version) throw new SchemaError(`${s.name}.schema_version holds ${version}, not ${s.version}`);
  const stored = await columnsOf(t, s.name);
  const expected = s.expectedColumns();
  const differs = [...new Set([...Object.keys(expected), ...Object.keys(stored)])]
    .filter((table) => JSON.stringify(expected[table] ?? null) !== JSON.stringify(stored[table] ?? null))
    .sort();
  if (differs.length) throw new SchemaError(`${s.name} schema ${version} differs from this server's in: ${differs.join(', ')}; nothing was changed`);
  await s.check?.(t);
}

async function change(t: Sql, s: Subsystem): Promise<'created' | 'adopted' | 'migrated' | 'ready'> {
  const schema = await t.query('SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1', [s.name]);
  if (!schema.rows.length) {
    if (await s.adopt?.(t)) {
      // Adoption lands at the version the old layout corresponds to, which may be behind the contract's.
      const adopted = await storedVersion(t, s.name);
      if (adopted < s.version) await upgrade(t, s, adopted);
      return 'adopted';
    }
    await t.query(`CREATE SCHEMA ${s.name}`);
    await migrate(t, s, 0);
    await t.query(`INSERT INTO ${s.name}.schema_version (version) VALUES ($1)`, [s.version]);
    return 'created';
  }
  const version = await storedVersion(t, s.name);
  if (version > s.version) {
    throw new SchemaError(`the database has ${s.name} schema ${version}, newer than this server's ${s.version}; update the board, nothing was changed`);
  }
  if (version === s.version) return 'ready';
  await upgrade(t, s, version);
  return 'migrated';
}

/**
 * Brings the subsystem's schema to its version and verifies it, all in one transaction: a step that throws leaves the database as it was. SchemaError
 * for a database the server cannot trust; the adapter's own errors are rethrown as they are, and after one of those only the next pass can tell what is stored.
 */
export async function bringUp(sql: Sql, s: Subsystem): Promise<'created' | 'adopted' | 'migrated' | 'ready'> {
  // The name is spliced into SQL.
  if (!NAME.test(s.name)) throw new Error(`invalid subsystem name: ${s.name}`);
  if (s.migrations.length !== s.version) throw new Error(`${s.name} has ${s.migrations.length} migrations for version ${s.version}`);
  return sql.tx(async (t) => {
    // Held until the transaction ends, so two server processes never migrate one schema at once.
    await t.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`audit-manager:${s.name}`]);
    const outcome = await change(t, s);
    await verify(t, s);
    return outcome;
  });
}
