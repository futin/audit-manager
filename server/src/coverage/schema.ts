import { type EvidenceSchemaModule, loadSkill } from '../skill/skill';
import type { Sql } from './sql';

/**
 * The one typed failure for a database the server cannot trust (audit-observability spec §2 "Schema"): tables but no version, an unknown or newer
 * version, a damaged version table or a schema that differs from the contract. Ingestion stops, packages stay pending, readers answer
 * `unsupported-schema`. Nothing is ever dropped, altered or recreated to recover.
 */
export class SchemaError extends Error {
  readonly code = 'unsupported-schema';
  constructor(message: string) {
    super(`unsupported-schema: ${message}`);
    this.name = 'SchemaError';
  }
}

/** The evidence table contract, `skills/audit/evidence-schema.mjs`, loaded once through the skill bridge. */
export async function loadContract(): Promise<EvidenceSchemaModule> {
  return (await loadSkill()).evidence;
}

type ColumnRow = { table_name: string; column_name: string; data_type: string; is_nullable: string };

/**
 * Makes sure the database holds the contract's schema: "created" — in one transaction, and only when the current schema has no tables at all — or
 * "ready" when the stored version and every table's columns (name, type, nullability, order) match. Throws SchemaError for anything else and leaves
 * the database as it was.
 */
export async function ensureSchema(sql: Sql, contract?: EvidenceSchemaModule): Promise<'created' | 'ready'> {
  const c = contract ?? (await loadContract());
  return sql.tx(async (t) => {
    const tables = (
      await t.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")
    ).rows.map((r) => r.table_name);
    if (tables.length === 0) {
      for (const statement of c.schemaStatements()) await t.query(statement);
      await t.query(`INSERT INTO ${c.VERSION_TABLE} (version) VALUES ($1)`, [c.SCHEMA_VERSION]);
      return 'created';
    }
    if (!tables.includes(c.VERSION_TABLE)) throw new SchemaError(`the database holds tables (${tables.sort().join(', ')}) but no ${c.VERSION_TABLE}`);
    const versions = (await t.query<{ version: unknown }>(`SELECT version FROM ${c.VERSION_TABLE}`)).rows;
    if (versions.length !== 1) throw new SchemaError(`${c.VERSION_TABLE} holds ${versions.length} rows, not one`);
    const version = Number(versions[0].version);
    if (version !== c.SCHEMA_VERSION) {
      const which = version > c.SCHEMA_VERSION ? 'newer' : 'older';
      throw new SchemaError(`the database has evidence schema ${version}, ${which} than this server's ${c.SCHEMA_VERSION}; update the board, nothing was changed`);
    }
    const stored: Record<string, [string, string, boolean][]> = {};
    const columns = await t.query<ColumnRow>(
      'SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position'
    );
    for (const r of columns.rows) (stored[r.table_name] ??= []).push([r.column_name, r.data_type, r.is_nullable === 'YES']);
    const expected = c.expectedColumns();
    const differs = [...new Set([...Object.keys(expected), ...Object.keys(stored)])]
      .filter((name) => JSON.stringify(expected[name] ?? null) !== JSON.stringify(stored[name] ?? null))
      .sort();
    if (differs.length) throw new SchemaError(`evidence schema ${version} differs from this server's in: ${differs.join(', ')}; nothing was changed`);
    return 'ready';
  });
}
