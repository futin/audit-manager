import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { Pool as PgPool } from 'pg';

import { reason } from './errors';
import { pgSql, type Sql } from './sql';
import { SchemaError, bringUp, type Subsystem } from './subsystem';

export type DbStatus = 'not-configured' | 'unavailable' | 'unsupported-schema' | 'ready';
export type DbLog = { log(message: string): void; warn(message: string): void; error(message: string): void };
export type DbDeps = {
  env?: NodeJS.ProcessEnv;
  /** Opens the pool for `AM_PG_URL`; defaults to a small `pg` pool. */
  makeSql?: (url: string) => Sql;
  intervalMs?: number;
  log?: DbLog;
};

export const DB_DEPS = Symbol('DB_DEPS');
export const CHECK_INTERVAL_MS = 5_000;

type Entry = {
  subsystem: Subsystem;
  onReady?: (sql: Sql) => Promise<void>;
  status: DbStatus;
  /** The last line logged, as `ready` or status plus message. */
  logged?: string;
  running?: Promise<DbStatus>;
};

export type QueryLimits = { statement_timeout: number; query_timeout: number };
/**
 * Per statement, so a database that is connected but not answering cannot hold a pass or a save for ever. Two limits: at `statement_timeout` PostgreSQL
 * cancels the statement and frees its locks, so a retry does not queue behind it; `query_timeout` is this side giving up when no answer comes at all, and
 * is later so the server's own cancellation normally arrives first. A migration with a statement over 30 s needs its own limit.
 */
export const QUERY_LIMITS: QueryLimits = { statement_timeout: 30_000, query_timeout: 35_000 };

export function defaultSql(url: string, log: DbLog, limits: QueryLimits = QUERY_LIMITS): Sql {
  // Loaded here, not at the top: test/fixtures.ts pulls AppModule into the jsdom client suites, where pg's top-level TextEncoder use would throw.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pool } = require('pg') as { Pool: typeof PgPool };
  const pool = new Pool({ connectionString: url, max: 4, application_name: 'audit-manager', connectionTimeoutMillis: 5_000, ...limits });
  // An idle client losing its connection (the db restarting) is reported here; unhandled, it would crash the server.
  pool.on('error', (err) => log.warn(`database connection lost: ${reason(err)}`));
  return pgSql(pool);
}

/**
 * The server's one connection to its database, and the status of each subsystem registered on it. A pass at boot and every CHECK_INTERVAL_MS brings each
 * schema to its version and verifies it, without delaying boot: nothing is awaited before the server listens. With `AM_PG_URL` unset no connection is
 * opened and every subsystem stays `not-configured`.
 */
@Injectable()
export class DbService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly entries = new Map<string, Entry>();
  private readonly url?: string;
  private readonly log: DbLog;
  private conn?: Sql;
  private timer?: NodeJS.Timeout;

  constructor(@Optional() @Inject(DB_DEPS) private readonly deps: DbDeps = {}) {
    this.url = (deps.env ?? process.env).AM_PG_URL || undefined;
    this.log = deps.log ?? new Logger('DbService');
  }

  /**
   * Call from a consumer's `onModuleInit`. `onReady` runs on each change to `ready`, before the status says so. It must not call `check()` for its own
   * subsystem: that joins the pass awaiting `onReady`, which would then wait on itself.
   */
  register(subsystem: Subsystem, opts: { onReady?: (sql: Sql) => Promise<void> } = {}): void {
    if (this.entries.has(subsystem.name)) throw new Error(`database subsystem registered twice: ${subsystem.name}`);
    this.entries.set(subsystem.name, { subsystem, onReady: opts.onReady, status: this.url ? 'unavailable' : 'not-configured' });
  }

  onApplicationBootstrap(): void {
    if (!this.url) {
      if (this.entries.size) this.log.log('AM_PG_URL is unset: no database is configured');
      return;
    }
    this.conn = (this.deps.makeSql ?? ((url: string) => defaultSql(url, this.log)))(this.url);
    this.timer = setInterval(() => this.pass(), this.deps.intervalMs ?? CHECK_INTERVAL_MS);
    this.timer.unref();
    this.pass();
  }

  status(name: string): DbStatus {
    return this.entry(name).status;
  }

  /** One pass over one subsystem; a call while one is running joins it. Never rejects for a database failure. */
  check(name: string): Promise<DbStatus> {
    const entry = this.entry(name);
    const conn = this.conn;
    if (!conn) return Promise.resolve(entry.status);
    entry.running ??= this.checkOnce(entry, conn).finally(() => (entry.running = undefined));
    return entry.running;
  }

  sql(name: string): Sql | null {
    return this.entry(name).status === 'ready' ? (this.conn ?? null) : null;
  }

  /**
   * For a consumer that no longer knows what its rows hold: the subsystem is not `ready` until the next pass, which then runs its `onReady`. Nothing is
   * logged, and a status other than `ready` stays as it is, since that pass runs `onReady` anyway.
   */
  markStale(name: string): void {
    const entry = this.entry(name);
    if (entry.status === 'ready') entry.status = 'unavailable';
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /** After the consumers' `onModuleDestroy`, so their work in flight still has the pool. */
  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.timer);
    const conn = this.conn;
    this.conn = undefined;
    await Promise.all([...this.entries.values()].map((e) => e.running));
    await conn?.end?.();
  }

  private entry(name: string): Entry {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`unknown database subsystem: ${name}`);
    return entry;
  }

  private pass(): void {
    for (const name of this.entries.keys()) void this.check(name);
  }

  private async checkOnce(entry: Entry, sql: Sql): Promise<DbStatus> {
    const { name } = entry.subsystem;
    let verified = false;
    try {
      const outcome = await bringUp(sql, entry.subsystem);
      verified = true;
      if (entry.status !== 'ready') await entry.onReady?.(sql);
      this.setStatus(entry, 'ready', `${name} database is ready (${outcome})`);
    } catch (err) {
      const message = reason(err);
      // The hook's failure is never a verdict on the schema, whatever it throws.
      if (!verified && err instanceof SchemaError) this.setStatus(entry, 'unsupported-schema', `${name} database: ${message}`);
      else this.setStatus(entry, 'unavailable', `${name} database is unavailable, will retry: ${message}`);
    }
    return entry.status;
  }

  /**
   * Sets the status and logs it when the status or its cause differs from the last one logged, so a database that stays down is reported once, not every
   * pass. `ready` is logged once however it was reached: its message changes from the first pass to the next.
   */
  private setStatus(entry: Entry, status: DbStatus, message: string): void {
    entry.status = status;
    const line = status === 'ready' ? status : `${status} ${message}`;
    if (entry.logged === line) return;
    entry.logged = line;
    if (status === 'unsupported-schema') this.log.error(message);
    else if (status === 'unavailable') this.log.warn(message);
    else this.log.log(message);
  }
}
