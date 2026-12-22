import { SchemaError } from '../../server/src/db/subsystem';
import type { Sql } from '../../server/src/db/sql';
import v1 from './v1.json';

/**
 * History: how a server with evidence schema version 1 checked its database at boot, copied from that code and reading `v1.json` instead of the live
 * contract. Never updated: it stands for the servers already installed, which tests run against a later database.
 */

const SCHEMA_VERSION = 1;
const VERSION_TABLE = 'schema_version';

type ColumnRow = { table_name: string; column_name: string; data_type: string; is_nullable: string };

export async function ensureSchemaV1(sql: Sql): Promise<'created' | 'ready'> {
  return sql.tx(async (t) => {
    const tables = (
      await t.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")
    ).rows.map((r) => r.table_name);
    if (tables.length === 0) {
      for (const statement of v1.statements) await t.query(statement);
      await t.query(`INSERT INTO ${VERSION_TABLE} (version) VALUES ($1)`, [SCHEMA_VERSION]);
      return 'created';
    }
    if (!tables.includes(VERSION_TABLE)) throw new SchemaError(`the database holds tables (${tables.sort().join(', ')}) but no ${VERSION_TABLE}`);
    const versions = (await t.query<{ version: unknown }>(`SELECT version FROM ${VERSION_TABLE}`)).rows;
    if (versions.length !== 1) throw new SchemaError(`${VERSION_TABLE} holds ${versions.length} rows, not one`);
    const version = Number(versions[0].version);
    if (version !== SCHEMA_VERSION) {
      const which = version > SCHEMA_VERSION ? 'newer' : 'older';
      throw new SchemaError(`the database has evidence schema ${version}, ${which} than this server's ${SCHEMA_VERSION}; update the board, nothing was changed`);
    }
    const stored: Record<string, [string, string, boolean][]> = {};
    const columns = await t.query<ColumnRow>(
      'SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position'
    );
    for (const r of columns.rows) (stored[r.table_name] ??= []).push([r.column_name, r.data_type, r.is_nullable === 'YES']);
    const expected = v1.columns as unknown as Record<string, [string, string, boolean][]>;
    const differs = [...new Set([...Object.keys(expected), ...Object.keys(stored)])]
      .filter((name) => JSON.stringify(expected[name] ?? null) !== JSON.stringify(stored[name] ?? null))
      .sort();
    if (differs.length) throw new SchemaError(`evidence schema ${version} differs from this server's in: ${differs.join(', ')}; nothing was changed`);
    return 'ready';
  });
}
