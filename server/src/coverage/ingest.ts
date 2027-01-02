import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';

import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit, Optional } from '@nestjs/common';

import { DbService } from '../db/db.service';
import { reason } from '../db/errors';
import type { Sql } from '../db/sql';
import { amHome } from '../paths';
import { RegistryService } from '../registry/registry.service';
import { type EvidenceSchemaModule, SKILL, type Skill } from '../skill/skill';
import { evidenceSubsystem, loadContract } from './evidence-db';
import { SummaryMemo } from './memo';
import { projectKeyOf } from './project-key';
import { retain, RETENTION_INTERVAL_MS } from './retention';

/**
 * The evidence ingester, the only writer of the evidence database (audit-observability spec §2 "Ingester"). The host skill stages each finished run
 * as a package directory in `<AM_HOME>/coverage/pending/` (skills/audit/evidence-package.mjs); this applies one package at a time, oldest first by
 * the manifest's `stagedAt` (ties by name), each in one transaction with bound parameters, and removes it after COMMIT. A crash between COMMIT and
 * the removal is an identical no-op on the next scan. A package that cannot be trusted moves to `coverage/rejected/<name>/` (`<name>-2`, … when
 * taken) with a `reason.json` (code and digests, never a path) and is never deleted; moving it back to pending/ re-queues it.
 *
 * After a scan, at most once an hour, it also runs the retention pass (retention.ts), which deletes the detail rows of old runs.
 */

export type IngestResult = 'inserted' | 'upgraded' | 'unchanged' | 'rejected' | 'incomplete' | 'skipped' | 'failed';
/** What a scan did with one package; `cause` says why it `failed`. */
export type Scanned = { name: string; result: IngestResult; cause?: string };

/** How long a package directory without a readable manifest is treated as still arriving, from its modification time. */
export const INCOMPLETE_GRACE_MS = 10 * 60_000;
/** The scan period: file-system events do not cross the Docker Desktop mount reliably, so the queue is polled. */
export const SCAN_INTERVAL_MS = 5_000;
const MAX_MANIFEST_BYTES = 64 * 1024;
/** Bound parameters per multi-row INSERT, well under PostgreSQL's 65535. */
const PARAMS_PER_INSERT = 10_000;
const ALLOWED_ENTRIES = new Set(['manifest.json', 'facts.json', 'reason.json']);

/** A package whose facts about evidence id `e` are now in the database. */
export type Applied = { kind: 'run' | 'upgrade' | 'round'; e: string };

export type IngestOptions = {
  /** Called after the COMMIT of each applied package, identical ones included. */
  onApplied?: (applied: Applied) => void;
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

export function lstatOrNull(p: string): Stats | null {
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
export function readRegular(file: string): Buffer | null {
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

type RunOutcome = { result: 'inserted' | 'unchanged' } | { result: 'conflict'; stored: string };

async function applyRun(sql: Sql, c: EvidenceSchemaModule, name: string, m: Manifest, rows: Record<string, Record<string, unknown>[]>, opts: IngestOptions, now: Date): Promise<RunOutcome> {
  const e = rows.runs[0].e as string;
  return sql.tx(async (t): Promise<RunOutcome> => {
    const prior = await t.query<{ facts_digest: string }>(`SELECT facts_digest FROM ${c.qualified('runs')} WHERE e = $1`, [e]);
    if (prior.rows.length) return prior.rows[0].facts_digest === m.digest ? { result: 'unchanged' } : { result: 'conflict', stored: prior.rows[0].facts_digest };
    const internal: Record<string, unknown> = { project_key: m.projectKey, revision: 1, observed_at: now.toISOString(), facts_digest: m.digest };
    for (const tableName of c.BATCH_TABLES) {
      const table = c.tableOf(tableName)!;
      const columns = table.columns.map((col) => col.name);
      const values = rows[tableName].map((row) => columns.map((col) => (tableName === 'runs' && col in internal ? internal[col] : (row[col] ?? null))));
      if (values.length) await insertRows(t, c.qualified(tableName), columns, values);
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
async function applyRound(sql: Sql, c: EvidenceSchemaModule, f: RoundFacts, projectKey: string): Promise<'inserted' | 'unchanged' | 'conflict' | 'project-mismatch'> {
  return sql.tx(async (t) => {
    // Checked only while the run is stored: `rounds` has no project column, so a link ingested first is not re-checked when its run arrives.
    const run = await t.query<{ project_key: string }>(`SELECT project_key FROM ${c.qualified('runs')} WHERE e = $1`, [f.e]);
    if (run.rows.length && run.rows[0].project_key !== projectKey) return 'project-mismatch';
    const prior = await t.query<Omit<RoundFacts, 'loop_id' | 'n'>>(`SELECT e, reused, final, session_id FROM ${c.qualified('rounds')} WHERE loop_id = $1 AND n = $2 FOR UPDATE`, [f.loop_id, f.n]);
    if (prior.rows.length) {
      const r = prior.rows[0];
      return r.e === f.e && r.reused === f.reused && r.final === f.final && (r.session_id ?? null) === f.session_id ? 'unchanged' : 'conflict';
    }
    await insertRows(t, c.qualified('rounds'), ['loop_id', 'n', 'e', 'reused', 'final', 'session_id'], [[f.loop_id, f.n, f.e, f.reused, f.final, f.session_id]]);
    return 'inserted';
  });
}

type Upgrade = { e: string; attempt: number; attempt_digest: string; ledger_status: string; ledger_digest: string | null };

/**
 * An upgrade's effect on its stored run (spec §3.3 step 4): "waiting" while the run is not ingested (the package stays pending), "attempt-mismatch" when
 * the run was finalized by another attempt or another project, "upgraded" when it lifts a non-written ledger outcome to `written` (raising `revision`),
 * "unchanged" for anything else: an identical outcome, or a downgrade, which is never applied.
 */
async function applyUpgrade(sql: Sql, c: EvidenceSchemaModule, m: Manifest, up: Upgrade): Promise<'waiting' | 'attempt-mismatch' | 'upgraded' | 'unchanged'> {
  return sql.tx(async (t) => {
    const stored = await t.query<{ attempt_digest: string | null; ledger_status: string | null; project_key: string }>(
      `SELECT attempt_digest, ledger_status, project_key FROM ${c.qualified('runs')} WHERE e = $1 FOR UPDATE`,
      [up.e],
    );
    if (!stored.rows.length) return 'waiting';
    const run = stored.rows[0];
    if (run.attempt_digest !== up.attempt_digest || run.project_key !== m.projectKey) return 'attempt-mismatch';
    if (run.ledger_status === 'written' || up.ledger_status !== 'written') return 'unchanged';
    await t.query(`UPDATE ${c.qualified('runs')} SET ledger_status = 'written', ledger_digest = $2, revision = revision + 1 WHERE e = $1`, [up.e, up.ledger_digest]);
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
 * A database failure that is not the package's fault (connection, shutdown, the `afterInsert` seam) is thrown and the package stays. If only the
 * answer to COMMIT was lost, its facts are stored, and the next scan finds them "unchanged". A file-system error is thrown too: one while the package is
 * read leaves nothing stored, one while the applied package is removed leaves its facts stored. Only `scan` answers "failed".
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
        outcome = await applyRound(sql, c, facts as RoundFacts, m.projectKey);
      } catch (err) {
        if (!isDataError(err)) throw err;
        return reject(coverage, name, { code: 'constraint', sqlstate: err.code, ...(err.constraint ? { constraint: err.constraint } : {}) }, now);
      }
      if (outcome === 'conflict') return reject(coverage, name, { code: 'conflict', detail: 'another link is stored for this loop and round' }, now);
      if (outcome === 'project-mismatch') return reject(coverage, name, { code: 'project-mismatch', detail: 'the link names another project than its run' }, now);
      opts.onApplied?.({ kind: 'round', e: (facts as RoundFacts).e });
      rmSync(dir, { recursive: true });
      return outcome;
    }
    if (m.kind !== 'upgrade') return 'skipped';
    const problem = c.upgradeProblem(facts, parsed as { e: string; attempt: number });
    if (problem) return reject(coverage, name, { code: 'invalid-facts', detail: problem }, now);
    const up = await applyUpgrade(sql, c, m, facts as Upgrade);
    if (up === 'waiting') return 'skipped';
    if (up === 'attempt-mismatch') return reject(coverage, name, { code: 'attempt-mismatch', detail: 'the upgrade names another finalization attempt of this run' }, now);
    opts.onApplied?.({ kind: 'upgrade', e: (facts as Upgrade).e });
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

  let applied: RunOutcome;
  try {
    applied = await applyRun(sql, c, name, m, rows, opts, now);
  } catch (err) {
    if (!isDataError(err)) throw err;
    return reject(coverage, name, { code: 'constraint', sqlstate: err.code, ...(err.constraint ? { constraint: err.constraint } : {}) }, now);
  }
  if (applied.result === 'conflict') {
    return reject(coverage, name, { code: 'conflict', detail: 'another run is stored under this evidence id', digests: { package: m.digest, stored: applied.stored } }, now);
  }
  opts.onApplied?.({ kind: 'run', e: rows.runs[0].e as string });
  rmSync(dir, { recursive: true });
  return applied.result;
}

/**
 * One pass over the queue, into a database whose schema the caller has checked: applies every pending package in order, one at a time. A database failure
 * is thrown and ends the pass with the remaining packages untouched, because they would meet it too; so is a queue that cannot be listed. Any other failure
 * is that package's own: it is "failed", stays where it is, and the pass goes on. The next pass retries both.
 */
export async function scan(sql: Sql, home: string, opts: IngestOptions = {}): Promise<Scanned[]> {
  const contract = opts.contract ?? (await loadContract());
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
  // Told apart by where the error came from, never by its shape: a `pg` connection error carries `code` and `syscall` just as a file-system one does.
  let dbFailure: { err: unknown } | undefined;
  const watched: Sql = {
    query: (text, params) => sql.query(text, params),
    tx: (fn) =>
      sql.tx(fn).catch((err: unknown) => {
        dbFailure = { err };
        throw err;
      })
  };
  const out: Scanned[] = [];
  for (const { name } of queue) {
    try {
      out.push({ name, result: await ingestOne(watched, home, name, { ...opts, contract }) });
    } catch (err) {
      if (dbFailure?.err === err) throw err;
      out.push({ name, result: 'failed', cause: reason(err) });
    }
  }
  return out;
}

type Log = { log(message: string): void; warn(message: string): void; error(message: string): void };

export type IngestDeps = {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  intervalMs?: number;
  log?: Log;
};
export const INGEST_DEPS = Symbol('INGEST_DEPS');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Registers the evidence subsystem and runs the scan at boot and every SCAN_INTERVAL_MS, without delaying boot. A scan runs only while the evidence
 * database is `ready` (DbService says why when it is not); otherwise, and with `AM_PG_URL` unset, packages keep waiting.
 * `AM_INGEST_TEST_DELAY_MS`, a smoke-test seam (test/coverage-ingest-smoke.mjs), holds each package's transaction open that long before COMMIT.
 */
@Injectable()
export class IngestService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  /** The scan failures logged since the last scan that succeeded. */
  private readonly logged = new Set<string>();
  /** The package failures, by name and cause, of the last scan that finished: each was warned about when it first came up. */
  private failed = new Set<string>();
  /** The same for the retention pass, and when it last succeeded. */
  private readonly retentionLogged = new Set<string>();
  private retainedAt = Number.NEGATIVE_INFINITY;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: Log;

  constructor(
    private readonly db: DbService,
    @Inject(SKILL) private readonly skill: Skill,
    @Optional() @Inject(INGEST_DEPS) private readonly deps: IngestDeps = {},
    @Optional() private readonly memo?: SummaryMemo,
    @Optional() private readonly registry?: RegistryService
  ) {
    this.env = deps.env ?? process.env;
    this.log = deps.log ?? new Logger('IngestService');
  }

  onModuleInit(): void {
    this.db.register(evidenceSubsystem(this.skill.evidence));
  }

  onApplicationBootstrap(): void {
    if (this.db.status('evidence') === 'not-configured') return;
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? SCAN_INTERVAL_MS);
    this.timer.unref();
    void this.tick();
  }

  /** One schema check, scan and, when it is due, retention pass; a call while one is running joins it. Never throws. */
  tick(): Promise<void> {
    this.running ??= this.scanOnce().finally(() => (this.running = undefined));
    return this.running;
  }

  private async scanOnce(): Promise<void> {
    await this.db.check('evidence');
    const sql = this.db.sql('evidence');
    if (!sql) return;
    const delay = Number(this.env.AM_INGEST_TEST_DELAY_MS) || 0;
    try {
      const results = await scan(sql, amHome(this.env), {
        now: this.deps.now,
        afterInsert: delay > 0 ? () => sleep(delay) : undefined,
        onApplied: (applied) => this.memo?.applied(applied)
      });
      this.logged.clear();
      const failed = new Set<string>();
      for (const { name, result, cause } of results) {
        if (result === 'failed') {
          const line = `evidence package ${name} could not be applied, will retry: ${cause}`;
          failed.add(line);
          if (!this.failed.has(line)) this.log.warn(line);
        } else if (result === 'rejected') this.log.warn(`evidence package ${name} rejected; see coverage/rejected/`);
        else if (result === 'inserted' || result === 'upgraded' || result === 'unchanged') this.log.log(`evidence package ${name} ${result}`);
      }
      this.failed = failed;
    } catch (err) {
      const message = reason(err);
      if (this.logged.has(message)) return;
      this.logged.add(message);
      this.log.warn(`evidence ingest paused, will retry: ${message}`);
      return;
    }
    await this.retainOnce(sql);
  }

  /** The retention pass, in the scan's turn so that it never overlaps an ingest. A failed one is retried on the next scan. */
  private async retainOnce(sql: Sql): Promise<void> {
    const now = (this.deps.now ?? (() => new Date()))();
    if (now.getTime() - this.retainedAt < RETENTION_INTERVAL_MS) return;
    let removed = 0;
    try {
      await retain(sql, this.skill.evidence, this.registered(), now, (e, confirmed) => {
        if (confirmed) removed += 1;
        // Unconfirmed too: the run may be removed, and an eviction that was not needed costs one read.
        this.memo?.applied({ kind: 'run', e });
      });
      this.retainedAt = now.getTime();
      this.retentionLogged.clear();
    } catch (err) {
      const message = reason(err);
      if (!this.retentionLogged.has(message)) this.log.warn(`evidence retention failed, will retry: ${message}`);
      this.retentionLogged.add(message);
    }
    if (removed > 0) this.log.log(`evidence retention removed the detail rows of ${removed} ${removed === 1 ? 'run' : 'runs'}`);
  }

  /**
   * The project keys on the board, or null when the registry cannot say: an unreadable one, and an empty one too, because a missing registry.json reads as
   * empty and must not pass for every repo having left.
   */
  private registered(): string[] | null {
    const read = this.registry?.read();
    if (!read?.readable || !read.entries.length) return null;
    return read.entries.map((entry) => projectKeyOf(entry.path, entry.scope));
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }
}
