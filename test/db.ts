import type { PGlite } from '@electric-sql/pglite';

/** Drops every non-system schema and recreates an empty `public`. Not in `test/fixtures.ts`: PGlite does not load under jsdom. */
export async function resetDb(db: PGlite): Promise<void> {
  const { rows } = await db.query<{ nspname: string }>("SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'");
  for (const { nspname } of rows) await db.exec(`DROP SCHEMA "${nspname}" CASCADE`);
  await db.exec('CREATE SCHEMA public');
}
