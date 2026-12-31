import type { Sql } from '../db/sql';
import type { EvidenceSchemaModule } from '../skill/skill';

/**
 * What keeps the evidence database from growing without bound: the detail rows of old runs, and of repos no longer on the board, are deleted. A run's row in
 * `runs` stays, with `removed_at`: the board says from it that the evidence was removed, and a package of the run that arrives later still finds it. Its
 * `rounds` rows stay too, because the loop picker is built from them.
 */

/** The newest runs of one project (a repo and scope) that keep their detail rows: as many as the longest range of the API selects (`filters.ts`). */
export const KEEP_RUNS = 50;
/** How long a repo is missing from the registry before the detail rows of its runs go, from the first pass that missed it. */
export const UNREGISTERED_GRACE_MS = 30 * 24 * 60 * 60_000;
/** How often the ingester runs a pass. */
export const RETENTION_INTERVAL_MS = 60 * 60_000;
/** The most runs one pass removes, so that a shutdown never waits for a long backlog; the rest waits for the next pass. */
export const MAX_REMOVED_PER_PASS = 20;

/** Records which runs belong to no registered project, since when, and forgets it for those that do again. */
async function markUnregistered(sql: Sql, runs: string, registered: string[], now: Date): Promise<void> {
  await sql.query(`UPDATE ${runs} SET unregistered_since = $2 WHERE removed_at IS NULL AND unregistered_since IS NULL AND NOT (project_key = ANY($1))`, [
    registered, now.toISOString()
  ]);
  await sql.query(`UPDATE ${runs} SET unregistered_since = NULL WHERE removed_at IS NULL AND unregistered_since IS NOT NULL AND project_key = ANY($1)`, [registered]);
}

/** The runs to remove now, oldest first. With `goneBefore` null no run is due for its registration. */
async function dueRuns(sql: Sql, runs: string, goneBefore: Date | null): Promise<string[]> {
  const { rows } = await sql.query<{ e: string }>(
    'SELECT e FROM (SELECT e, observed_at, unregistered_since, coalesce(captured_at, observed_at) AS at, ' +
      'row_number() OVER (PARTITION BY project_key ORDER BY coalesce(captured_at, observed_at) DESC, observed_at DESC, e DESC) AS place ' +
      `FROM ${runs} WHERE removed_at IS NULL) AS kept WHERE place > $1 OR unregistered_since <= $2::timestamptz ORDER BY at, observed_at, e LIMIT $3`,
    [KEEP_RUNS, goneBefore?.toISOString() ?? null, MAX_REMOVED_PER_PASS]
  );
  return rows.map((r) => r.e);
}

/** Deletes one run's rows in every table of its Batch but `runs`, children before parents, and records when. */
async function removeRun(sql: Sql, contract: EvidenceSchemaModule, e: string, now: Date): Promise<void> {
  const runs = contract.qualified('runs');
  await sql.tx(async (t) => {
    await t.query(`SELECT e FROM ${runs} WHERE e = $1 FOR UPDATE`, [e]);
    for (const table of [...contract.BATCH_TABLES].reverse()) {
      if (table !== 'runs') await t.query(`DELETE FROM ${contract.qualified(table)} WHERE e = $1`, [e]);
    }
    await t.query(`UPDATE ${runs} SET removed_at = $2 WHERE e = $1`, [e, now.toISOString()]);
  });
}

/**
 * One retention pass: removes the detail rows of at most MAX_REMOVED_PER_PASS runs that are past their project's newest KEEP_RUNS, or whose project has been
 * unregistered for UNREGISTERED_GRACE_MS. Each run goes in a transaction of its own, so a failure, which is thrown, leaves the ones before it removed.
 *
 * `onTried` is called once for each run whose removal was tried, after its transaction ended: `removed` is false when it threw. That run is reported too
 * because it may be gone all the same, its COMMIT stored and only the answer lost, and no later pass would name it: it is not due any more.
 *
 * `registered` holds the project keys on the board. Null means that the registry cannot be trusted: then no run is marked, cleared or removed for its
 * registration, and only the limit applies.
 */
export async function retain(
  sql: Sql, contract: EvidenceSchemaModule, registered: string[] | null, now: Date, onTried?: (e: string, removed: boolean) => void
): Promise<{ removed: string[] }> {
  const runs = contract.qualified('runs');
  if (registered) await markUnregistered(sql, runs, registered, now);
  const removed: string[] = [];
  for (const e of await dueRuns(sql, runs, registered && new Date(now.getTime() - UNREGISTERED_GRACE_MS))) {
    try {
      await removeRun(sql, contract, e, now);
    } catch (err) {
      onTried?.(e, false);
      throw err;
    }
    removed.push(e);
    onTried?.(e, true);
  }
  return { removed };
}
