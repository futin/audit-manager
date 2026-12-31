import type { Pool, PoolClient } from 'pg';

import { isReadTimeout } from './errors';

export type Row = Record<string, unknown>;

/**
 * The small query interface the server reaches its database through, with two adapters: `pg` against the Compose `db` service, and PGlite (PostgreSQL in
 * WebAssembly, in process) under Jest. Keep every statement to what both accept; one that PGlite cannot run is a test failure, not a second dialect.
 * Parameters are always bound (`$1`, `$2`, …), never spliced into the text.
 */
export interface Sql {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /**
   * Runs `fn` in one transaction: COMMIT when it resolves, ROLLBACK when it throws (and the error is rethrown). Not re-entrant.
   *
   * A rejection does not prove a rollback: the answer to COMMIT can be lost after PostgreSQL stored it. A caller that keeps a copy of what it writes must
   * drop or re-read the copy on a rejection too. `test/server/tx-outcome.test.ts` lists every caller and why it is safe.
   */
  tx<R>(fn: (sql: Sql) => Promise<R>): Promise<R>;
  /** Closes what the adapter opened, when it owns it. */
  end?(): Promise<void>;
}

const noNesting = (): never => {
  throw new Error('Sql.tx is not re-entrant');
};

function clientSql(client: PoolClient): Sql {
  return {
    query: async <T extends Row>(text: string, params: unknown[] = []) => ({ rows: (await client.query(text, params)).rows as T[] }),
    tx: noNesting
  };
}

/** The `pg` adapter over a pool it owns: a transaction holds one pooled client; a client whose transaction failed is discarded, not reused. */
export function pgSql(pool: Pool): Sql {
  return {
    query: async <T extends Row>(text: string, params: unknown[] = []) => ({ rows: (await pool.query(text, params)).rows as T[] }),
    async tx<R>(fn: (sql: Sql) => Promise<R>): Promise<R> {
      const client = await pool.connect();
      // The pool stops listening while a client is checked out, and a connection cut then is also an 'error' event, which unheard ends the process. The
      // failure itself reaches the caller through the rejected query.
      const ignore = () => undefined;
      client.on('error', ignore);
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const out = await fn(clientSql(client));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        broken = err instanceof Error ? err : new Error(String(err));
        // After a read timeout a ROLLBACK would only queue behind the unanswered statement and wait out a limit of its own; discarding the client ends the
        // transaction.
        if (!isReadTimeout(err)) await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.off('error', ignore);
        client.release(broken);
      }
    },
    end: () => pool.end()
  };
}

/** What the PGlite adapter needs of a PGlite instance; typed structurally so server code never imports the (dev-only) package. */
export type PGliteLike = {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  transaction<T>(fn: (tx: { query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }> }) => Promise<T>): Promise<T>;
};

/** The PGlite adapter. The instance stays the caller's: `end` is absent. */
export function pgliteSql(db: PGliteLike): Sql {
  return {
    query: async <T extends Row>(text: string, params: unknown[] = []) => ({ rows: (await db.query(text, params)).rows as T[] }),
    tx: <R>(fn: (sql: Sql) => Promise<R>) =>
      db.transaction((t) =>
        fn({
          query: async <T extends Row>(text: string, params: unknown[] = []) => ({ rows: (await t.query(text, params)).rows as T[] }),
          tx: noNesting
        })
      )
  };
}
