import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';

import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, Optional } from '@nestjs/common';
import type { Pool as PgPool } from 'pg';

import { amHome } from '../paths';
import type { EvidenceSchemaModule } from '../skill/skill';
import { ensureSchema, loadContract } from './schema';
import { pgSql, type Sql } from '../db/sql';

/**
 * The evidence ingester, the only writer of the evidence database (audit-observability spec §2 "Ingester"). The host skill stages each finished run
 * as a package directory in `<AM_HOME>/coverage/pending/` (skills/audit/evidence-package.mjs); this applies one package at a time, oldest first by
 * the manifest's `stagedAt` (ties by name), each in one transaction with bound parameters, and removes it after COMMIT. A crash between COMMIT and
 * the removal is an identical no-op on the next scan. A package that cannot be trusted moves to `coverage/rejected/<name>/` (`<name>-2`, … when
 * taken) with a `reason.json` (code and digests, never a path) and is never deleted; moving it back to pending/ re-queues it.
 */

export type IngestResult = 'inserted' | 'upgraded' | 'unchanged' | 'rejected' | 'incomplete' | 'skipped';

/** How long a package directory without a readable manifest is treated as still arriving, from its modification time. */
export const INCOMPLETE_GRACE_MS = 10 * 60_000;
/** The scan period: file-system events do not cross the Docker Desktop mount reliably, so the queue is polled. */
export const SCAN_INTERVAL_MS = 5_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
/** Bound parameters per multi-row INSERT, well under PostgreSQL's 65535. */
const PARAMS_PER_INSERT = 10_000;
const ALLOWED_ENTRIES = new Set(['manifest.json', 'facts.json', 'reason.json']);

export type IngestOptions = {
  now?: () => Date;
  contract?: EvidenceSchemaModule;
  /** Test seam: runs inside the transaction (`tx`) after every row is inserted and before COMMIT; a throw rolls the package back. */
  afterInsert?: (name: string, tx: Sql) => Promise<void> | void;
};

type Manifest = { package: number; kind: string; name: string; projectKey: string; stagedAt: string; digest: string; facts: { sha256: string; length: number } };
type Reason = { code: string; detail?: string; sqlstate?: string; constraint?: string; digests?: Record<string, string> };

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

/** Thrown for a coverage/, pending/ or rejected/ folder that is a link or not a directory: the queue is not read through it. */
export class QueuePathError extends Error {}

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** False when absent; throws QueuePathError unless `p` is a real directory. Creates it 0700 with `create`. */
function realDir(p: string, create = false): boolean {
  let st = lstatOrNull(p);
  if (!st && create) {
    mkdirSync(p, { mode: 0o700 });
    st = lstatSync(p);
  }
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new QueuePathError(`refusing ${p}: not a real directory`);
  return true;
}

/** Reads a regular file without following a link; null when it is missing. */
function readRegular(file: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function parseManifest(dir: string): Manifest | null {
  try {
    const st = lstatOrNull(join(dir, 'manifest.json'));
    if (!st?.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
    const bytes = readRegular(join(dir, 'manifest.json'));
    const value: unknown = bytes ? JSON.parse(bytes.toString('utf8')) : null;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Manifest) : null;
  } catch {
    return null;
  }
}

/** Why a manifest that parsed cannot be used, or null when it is well formed for its kind. */
function manifestProblem(m: Manifest, c: EvidenceSchemaModule): Reason | null {
  if (m.package !== c.PACKAGE_SCHEMA) return { code: 'unknown-package-schema', detail: `package ${JSON.stringify(m.package)}; this server reads ${c.PACKAGE_SCHEMA}` };
  if (typeof m.kind !== 'string' || !Object.hasOwn(c.PACKAGE_KINDS, m.kind)) return { code: 'unknown-kind' };
  const wellFormed =
    c.parsePackageName(m.kind, m.name) !== null &&
    typeof m.projectKey === 'string' &&
    c.HEX64.test(m.projectKey) &&
    typeof m.digest === 'string' &&
    c.HEX64.test(m.digest) &&
    typeof m.stagedAt === 'string' &&
    ISO.test(m.stagedAt) &&
    typeof m.facts?.sha256 === 'string' &&
    c.HEX64.test(m.facts.sha256) &&
    Number.isSafeInteger(m.facts.length);
  return wellFormed ? null : { code: 'bad-manifest' };
}

/** The first entry of a package directory that is not one of its regular files. */
function entryProblem(dir: string): Reason | null {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return { code: 'link-entry' };
    if (!entry.isFile()) return { code: 'non-regular-entry' };
    if (!ALLOWED_ENTRIES.has(entry.name)) return { code: 'unexpected-entry' };
  }
  return null;
}

/** Moves `pending/<name>` to the first free `rejected/<name>[-n]` and writes its reason.json (0600). */
function reject(coverage: string, name: string, reason: Reason, now: Date): 'rejected' {
  const rejectedDir = join(coverage, 'rejected');
  realDir(rejectedDir, true);
  let target = name;
  for (let n = 2; lstatOrNull(join(rejectedDir, target)); n += 1) target = `${name}-${n}`;
  renameSync(join(coverage, 'pending', name), join(rejectedDir, target));
  const dir = join(rejectedDir, target);
  rmSync(join(dir, 'reason.json'), { recursive: true, force: true });
  const tmp = join(dir, `.reason-${randomBytes(6).toString('hex')}`);
  writeFileSync(tmp, `${JSON.stringify({ ...reason, rejectedAt: now.toISOString() }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, join(dir, 'reason.json'));
  return 'rejected';
}

/** A statement the data broke (SQLSTATE class 22 data exception, 23 integrity violation): the package is at fault, not the connection. */
const isDataError = (err: unknown): err is { code: string; constraint?: string } =>
  typeof (err as { code?: unknown })?.code === 'string' && /^2[23]/.test((err as { code: string }).code);

async function insertRows(t: Sql, table: string, columns: string[], rows: unknown[][]): Promise<void> {
  const per = Math.max(1, Math.floor(PARAMS_PER_INSERT / columns.length));
  const head = `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(', ')}) VALUES `;
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    const values = chunk.map((_, r) => `(${columns.map((__, k) => `$${r * columns.length + k + 1}`).join(', ')})`).join(', ');
    await t.query(head + values, chunk.flat());
  }
}

type Applied = { result: 'inserted' | 'unchanged' } | { result: 'conflict'; stored: string };

async function applyRun(sql: Sql, c: EvidenceSchemaModule, name: string, m: Manifest, rows: Record<string, Record<string, unknown>[]>, opts: IngestOptions, now: Date): Promise<Applied> {
  const e = rows.runs[0].e as string;
  return sql.tx(async (t): Promise<Applied> => {
    const prior = await t.query<{ facts_digest: string }>('SELECT facts_digest FROM runs WHERE e = $1', [e]);
    if (prior.rows.length) return prior.rows[0].facts_digest === m.digest ? { result: 'unchanged' } : { result: 'conflict', stored: prior.rows[0].facts_digest };
    const internal: Record<string, unknown> = { project_key: m.projectKey, revision: 1, observed_at: now.toISOString(), facts_digest: m.digest };
    for (const tableName of c.BATCH_TABLES) {
      const table = c.tableOf(tableName)!;
      const columns = table.columns.map((col) => col.name);
      const values = rows[tableName].map((row) => columns.map((col) => (tableName === 'runs' && col in internal ? internal[col] : (row[col] ?? null))));
      if (values.length) await insertRows(t, tableName, columns, values);
    }
    await opts.afterInsert?.(name, t);
    return { result: 'inserted' };
  });
}

type RoundFacts = { loop_id: string; n: number; e: string; reused: boolean; final: boolean; session_id: string | null };

/**
 * A round link (spec §3.4 `rounds`): inserted when `(loop_id, n)` is new, "unchanged" when the stored row says the same, "conflict" when it says
 * something else (never overwritten). There is no foreign key to `runs`: a link whose run is not ingested yet is kept, and joins once it is.
 */
async function applyRound(sql: Sql, f: RoundFacts, projectKey: string): Promise<'inserted' | 'unchanged' | 'conflict' | 'project-mismatch'> {
  return sql.tx(async (t) => {
    // Checked only while the run is stored: `rounds` has no project column, so a link ingested first is not re-checked when its run arrives.
    const run = await t.query<{ project_key: string }>('SELECT project_key FROM runs WHERE e = $1', [f.e]);
    if (run.rows.length && run.rows[0].project_key !== projectKey) return 'project-mismatch';
    const prior = await t.query<Omit<RoundFacts, 'loop_id' | 'n'>>('SELECT e, reused, final, session_id FROM rounds WHERE loop_id = $1 AND n = $2 FOR UPDATE', [f.loop_id, f.n]);
    if (prior.rows.length) {
      const r = prior.rows[0];
      return r.e === f.e && r.reused === f.reused && r.final === f.final && (r.session_id ?? null) === f.session_id ? 'unchanged' : 'conflict';
    }
    await insertRows(t, 'rounds', ['loop_id', 'n', 'e', 'reused', 'final', 'session_id'], [[f.loop_id, f.n, f.e, f.reused, f.final, f.session_id]]);
    return 'inserted';
  });
}

type Upgrade = { e: string; attempt: number; attempt_digest: string; ledger_status: string; ledger_digest: string | null };

/**
 * An upgrade's effect on its stored run (spec §3.3 step 4): "waiting" while the run is not ingested (the package stays pending), "attempt-mismatch" when
 * the run was finalized by another attempt or another project, "upgraded" when it lifts a non-written ledger outcome to `written` (raising `revision`),
 * "unchanged" for anything else: an identical outcome, or a downgrade, which is never applied.
 */
async function applyUpgrade(sql: Sql, m: Manifest, up: Upgrade): Promise<'waiting' | 'attempt-mismatch' | 'upgraded' | 'unchanged'> {
  return sql.tx(async (t) => {
    const stored = await t.query<{ attempt_digest: string | null; ledger_status: string | null; project_key: string }>(
      'SELECT attempt_digest, ledger_status, project_key FROM runs WHERE e = $1 FOR UPDATE',
      [up.e],
    );
    if (!stored.rows.length) return 'waiting';
    const run = stored.rows[0];
    if (run.attempt_digest !== up.attempt_digest || run.project_key !== m.projectKey) return 'attempt-mismatch';
    if (run.ledger_status === 'written' || up.ledger_status !== 'written') return 'unchanged';
    await t.query("UPDATE runs SET ledger_status = 'written', ledger_digest = $2, revision = revision + 1 WHERE e = $1", [up.e, up.ledger_digest]);
    return 'upgraded';
  });
}

/**
 * Applies the one package `pending/<name>` under `<home>/coverage`:
 * - "skipped": a `.staging-*` (or other dot) name, an entry that is gone, a link or non-directory at the top of pending/ (never followed), or an
 *   `upgrade-…` package whose run is not ingested yet, which waits untouched.
 * - "upgraded": an `upgrade-…` package with its run's attempt digest lifted a failed ledger outcome to `written` and raised `revision`; removed.
 *   One that changes nothing (the same outcome, or a downgrade, never applied) is "unchanged" and removed too.
 * - "incomplete": no readable manifest yet, within INCOMPLETE_GRACE_MS of the directory's modification time; untouched.
 * - "inserted" / "unchanged": applied in one transaction, or identical facts already stored; the directory is then removed. A `round-…` link is
 *   inserted whether or not its run is ingested (no foreign key); one that differs from the stored link of that loop and round is rejected as `conflict`, and one whose project key differs from its stored run's as
 *   `project-mismatch` (not re-checked when the run arrives later: the table has no project column).
 * - "rejected": moved to rejected/ with its reason (incomplete-package, unknown-package-schema, unknown-kind, bad-manifest, link-entry,
 *   non-regular-entry, unexpected-entry, facts-missing, digest-mismatch, bad-facts, invalid-facts, name-mismatch, conflict, constraint,
 *   attempt-mismatch).
 * A database failure that is not the package's fault (connection, shutdown, the `afterInsert` seam) rolls back and is thrown; the package stays.
 */
export async function ingestOne(sql: Sql, home: string, name: string, opts: IngestOptions = {}): Promise<IngestResult> {
  const c = opts.contract ?? (await loadContract());
  const now = (opts.now ?? (() => new Date()))();
  const coverage = join(home, 'coverage');
  if (name.startsWith('.') || name.includes('/')) return 'skipped';
  const dir = join(coverage, 'pending', name);
  const st = lstatOrNull(dir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return 'skipped';

  const entries = entryProblem(dir);
  if (entries) return reject(coverage, name, entries, now);
  const m = parseManifest(dir);
  if (!m) return now.getTime() - st.mtimeMs < INCOMPLETE_GRACE_MS ? 'incomplete' : reject(coverage, name, { code: 'incomplete-package' }, now);
  const bad = manifestProblem(m, c);
  if (bad) return reject(coverage, name, bad, now);

  const bytes = readRegular(join(dir, 'facts.json'));
  if (!bytes) return reject(coverage, name, { code: 'facts-missing' }, now);
  const actual = sha256(bytes);
  if (bytes.length !== m.facts.length || actual !== m.facts.sha256) {
    return reject(coverage, name, { code: 'digest-mismatch', detail: 'facts.json does not match the manifest', digests: { manifest: m.facts.sha256, facts: actual } }, now);
  }
  let facts: unknown;
  try {
    facts = JSON.parse(bytes.toString('utf8'));
  } catch {
    return reject(coverage, name, { code: 'bad-facts' }, now);
  }
  const parsed = c.parsePackageName(m.kind, m.name)!;

  if (m.kind !== 'run') {
    const valid = facts && typeof facts === 'object' && !Array.isArray(facts) && c.absoluteLocations(facts).length === 0;
    if (!valid) return reject(coverage, name, { code: 'invalid-facts' }, now);
    const digest = sha256(c.digestInput(m.kind, m.projectKey, facts));
    if (digest !== m.digest) return reject(coverage, name, { code: 'digest-mismatch', detail: 'the facts digest differs', digests: { manifest: m.digest, facts: digest } }, now);
    if (m.kind === 'round') {
      const bad = c.roundProblem(facts, parsed as { loopId: string; n: number });
      if (bad) return reject(coverage, name, { code: 'invalid-facts', detail: bad }, now);
      let outcome: 'inserted' | 'unchanged' | 'conflict' | 'project-mismatch';
      try {
        outcome = await applyRound(sql, facts as RoundFacts, m.projectKey);
      } catch (err) {
        if (!isDataError(err)) throw err;
        return reject(coverage, name, { code: 'constraint', sqlstate: err.code, ...(err.constraint ? { constraint: err.constraint } : {}) }, now);
      }
      if (outcome === 'conflict') return reject(coverage, name, { code: 'conflict', detail: 'another link is stored for this loop and round' }, now);
      if (outcome === 'project-mismatch') return reject(coverage, name, { code: 'project-mismatch', detail: 'the link names another project than its run' }, now);
      rmSync(dir, { recursive: true });
      return outcome;
    }
    if (m.kind !== 'upgrade') return 'skipped';
    const problem = c.upgradeProblem(facts, parsed as { e: string; attempt: number });
    if (problem) return reject(coverage, name, { code: 'invalid-facts', detail: problem }, now);
    const up = await applyUpgrade(sql, m, facts as Upgrade);
    if (up === 'waiting') return 'skipped';
    if (up === 'attempt-mismatch') return reject(coverage, name, { code: 'attempt-mismatch', detail: 'the upgrade names another finalization attempt of this run' }, now);
    rmSync(dir, { recursive: true });
    return up;
  }

  let rows: Record<string, Record<string, unknown>[]>;
  try {
    ({ rows } = c.validateBatch(facts));
  } catch (err) {
    return reject(coverage, name, { code: 'invalid-facts', detail: (err as Error).message }, now);
  }
  if (rows.runs[0].e !== parsed.e) return reject(coverage, name, { code: 'name-mismatch' }, now);
  const digest = sha256(c.digestInput('run', m.projectKey, rows));
  if (digest !== m.digest) return reject(coverage, name, { code: 'digest-mismatch', detail: 'the facts digest differs', digests: { manifest: m.digest, facts: digest } }, now);

  let applied: Applied;
  try {
    applied = await applyRun(sql, c, name, m, rows, opts, now);
  } catch (err) {
    if (!isDataError(err)) throw err;
    return reject(coverage, name, { code: 'constraint', sqlstate: err.code, ...(err.constraint ? { constraint: err.constraint } : {}) }, now);
  }
  if (applied.result === 'conflict') {
    return reject(coverage, name, { code: 'conflict', detail: 'another run is stored under this evidence id', digests: { package: m.digest, stored: applied.stored } }, now);
  }
  rmSync(dir, { recursive: true });
  return applied.result;
}

/**
 * One pass over the queue: checks the schema (a SchemaError stops the pass before any package is read), then applies every pending package in order,
 * one at a time. A database failure ends the pass with the remaining packages untouched; the next pass retries.
 */
export async function scan(sql: Sql, home: string, opts: IngestOptions = {}): Promise<{ name: string; result: IngestResult }[]> {
  const contract = opts.contract ?? (await loadContract());
  await ensureSchema(sql, contract);
  const coverage = join(home, 'coverage');
  const pendingDir = join(coverage, 'pending');
  if (!realDir(coverage) || !realDir(pendingDir)) return [];
  const queue = readdirSync(pendingDir)
    .filter((n) => !n.startsWith('.'))
    .map((name) => {
      const stagedAt = parseManifest(join(pendingDir, name))?.stagedAt;
      const at = typeof stagedAt === 'string' && ISO.test(stagedAt) ? Date.parse(stagedAt) : Number.POSITIVE_INFINITY;
      return { name, at: Number.isNaN(at) ? Number.POSITIVE_INFINITY : at };
    })
    .sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: { name: string; result: IngestResult }[] = [];
  for (const { name } of queue) out.push({ name, result: await ingestOne(sql, home, name, { ...opts, contract }) });
  return out;
}

export type IngestStatus = 'not-configured' | 'unavailable' | 'unsupported-schema' | 'ready';
type Log = { log(message: string): void; warn(message: string): void; error(message: string): void };

export type IngestDeps = {
  env?: NodeJS.ProcessEnv;
  /** Opens the writer connection for `AM_PG_URL`; defaults to a small `pg` pool. */
  makeSql?: (url: string) => Sql;
  now?: () => Date;
  intervalMs?: number;
  log?: Log;
};
export const INGEST_DEPS = Symbol('INGEST_DEPS');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function defaultSql(url: string, log: Log): Sql {
  // Loaded here, not at the top: test/fixtures.ts pulls AppModule into the jsdom client suites, where pg's top-level TextEncoder use would throw.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pool } = require('pg') as { Pool: typeof PgPool };
  const pool = new Pool({ connectionString: url, max: 1, application_name: 'audit-manager-ingest', connectionTimeoutMillis: 5_000 });
  // An idle client losing its connection (the db restarting) is reported here; unhandled, it would crash the server.
  pool.on('error', (err) => log.warn(`evidence database connection lost: ${err.message}`));
  return pgSql(pool);
}

/**
 * Runs the scan at boot and every SCAN_INTERVAL_MS, without delaying boot: no connection is awaited before the server listens. With `AM_PG_URL`
 * unset (the server run on the host without Compose) it stays idle and packages keep waiting. `status` is what the coverage routes report.
 * `AM_INGEST_TEST_DELAY_MS`, a smoke-test seam (test/coverage-ingest-smoke.mjs), holds each package's transaction open that long before COMMIT.
 */
@Injectable()
export class IngestService implements OnApplicationBootstrap, OnModuleDestroy {
  status: IngestStatus = 'not-configured';
  private sql?: Sql;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private logged?: IngestStatus;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: Log;

  constructor(@Optional() @Inject(INGEST_DEPS) private readonly deps: IngestDeps = {}) {
    this.env = deps.env ?? process.env;
    this.log = deps.log ?? new Logger('IngestService');
  }

  onApplicationBootstrap(): void {
    const url = this.env.AM_PG_URL;
    if (!url) {
      this.log.log('AM_PG_URL is unset: the evidence ingester is idle and packages wait in coverage/pending/');
      return;
    }
    this.sql = (this.deps.makeSql ?? ((u: string) => defaultSql(u, this.log)))(url);
    this.status = 'unavailable';
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? SCAN_INTERVAL_MS);
    this.timer.unref();
    void this.tick();
  }

  /** One scan; a call while one is running joins it. Never throws. */
  tick(): Promise<void> {
    if (!this.sql) return Promise.resolve();
    this.running ??= this.scanOnce().finally(() => (this.running = undefined));
    return this.running;
  }

  private async scanOnce(): Promise<void> {
    const delay = Number(this.env.AM_INGEST_TEST_DELAY_MS) || 0;
    try {
      const results = await scan(this.sql!, amHome(this.env), { now: this.deps.now, afterInsert: delay > 0 ? () => sleep(delay) : undefined });
      this.setStatus('ready', 'the evidence database is ready');
      for (const { name, result } of results) {
        if (result === 'rejected') this.log.warn(`evidence package ${name} rejected; see coverage/rejected/`);
        else if (result === 'inserted' || result === 'upgraded' || result === 'unchanged') this.log.log(`evidence package ${name} ${result}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if ((err as { code?: unknown }).code === 'unsupported-schema') this.setStatus('unsupported-schema', message);
      else this.setStatus('unavailable', `evidence ingest paused, will retry: ${message}`);
    }
  }

  /** Sets the status and logs it when it differs from the last one logged, so a database that stays down is reported once, not every scan. */
  private setStatus(status: IngestStatus, message: string): void {
    this.status = status;
    if (this.logged === status) return;
    this.logged = status;
    if (status === 'unsupported-schema') this.log.error(message);
    else if (status === 'unavailable') this.log.warn(message);
    else this.log.log(message);
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
    await this.sql?.end?.();
    this.sql = undefined;
  }
}
