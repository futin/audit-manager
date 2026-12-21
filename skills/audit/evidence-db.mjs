// evidence-db.mjs — the local evidence database's writer and reader (audit-observability spec §2, §3.3 step 4, §3.4).
//
// One SQLite file per registered project and scope: `<AM_HOME>/coverage/<sha256 of [canonical repo, scope]>.sqlite`. Only host skill code creates,
// migrates or writes it, one finished run per short transaction; the board opens it read-only. `node:sqlite` is a built-in loaded lazily, so a
// runtime without it fails only the evidence step, with a typed error.
//
// Writer: rollback journal DELETE (no WAL shared memory across the host and the Docker VM), foreign_keys=ON, trusted_schema=OFF,
// synchronous=FULL, BEGIN IMMEDIATE with a 2 s busy timeout, one retry after 250 ms. Hashing and validation happen before the transaction. A
// publication is all or nothing; identical facts (digest of the sorted rows, publication time excluded) are a no-op, conflicting facts under one
// evidence UUID throw. Schema: user_version 1, created only in an empty version-0 file; a newer version, a foreign or mismatched schema and a
// damaged file are refused with a diagnostic and never rewritten. Links and non-regular paths are refused.
//
// Library: import { databasePath, publish, readEvidence, loadSqlite } from "./evidence-db.mjs"
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { BATCH_TABLES, SCHEMA_SQL, SCHEMA_VERSION, UUID, batchColumns, kindOk, tableOf } from "./evidence-schema.mjs";
import { registryFile } from "./register.mjs";

export const WRITER_BUSY_TIMEOUT_MS = 2000;
export const WRITER_RETRY_DELAY_MS = 250;
export const READER_BUSY_TIMEOUT_MS = 100;
/** The oldest Node whose `node:sqlite` loads without a flag. */
export const MIN_NODE = [22, 13];

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_CONSTRAINT = 19;
const SQLITE_NOTADB = 26;

/** Every failure this module raises: `code` is one of the EVIDENCE_* codes the tests and callers switch on. */
export class EvidenceError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "EvidenceError";
    this.code = code;
  }
}

/**
 * `<home>/coverage/<key>.sqlite`, key = SHA-256 of UTF-8 `JSON.stringify([canonicalRepo, scope])`. `canonicalRepo` is the caller's canonical path —
 * `identityOf(repo)` on the host, the registry's path on the board — and `scope` the exact scope string. `home` defaults to registryFile's parent.
 * @param {string | undefined} home
 * @param {string} canonicalRepo
 * @param {string} scope
 * @returns {string}
 */
export function databasePath(home, canonicalRepo, scope) {
  if (typeof canonicalRepo !== "string" || !path.isAbsolute(canonicalRepo)) throw new EvidenceError("EVIDENCE_INVALID", "databasePath: the repo must be an absolute path");
  if (typeof scope !== "string") throw new EvidenceError("EVIDENCE_INVALID", "databasePath: the scope must be a string");
  const key = createHash("sha256").update(JSON.stringify([canonicalRepo, scope]), "utf8").digest("hex");
  return path.join(home ?? path.dirname(registryFile()), "coverage", `${key}.sqlite`);
}

let cached = null;

/**
 * The `node:sqlite` module, loaded once. Suppresses only Node's SQLite ExperimentalWarning, and only while loading; every other warning passes.
 * Throws EVIDENCE_UNSUPPORTED_RUNTIME on a Node older than MIN_NODE or without the module. Both seams exist for tests.
 * @param {{ getBuiltin?: (id: string) => any, version?: string }} [opts]
 */
export function loadSqlite({ getBuiltin = process.getBuiltinModule?.bind(process), version = process.versions.node } = {}) {
  const seamed = arguments.length > 0;
  if (!seamed && cached) return cached;
  const [major, minor] = String(version).split(".").map(Number);
  const unsupported = (why, cause) =>
    new EvidenceError("EVIDENCE_UNSUPPORTED_RUNTIME", `evidence needs Node ${MIN_NODE.join(".")}+ with node:sqlite; this is Node ${version}: ${why}`, { cause });
  if (!(major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]))) throw unsupported("too old");
  if (typeof getBuiltin !== "function") throw unsupported("process.getBuiltinModule is missing");
  let mod;
  const original = process.emitWarning;
  process.emitWarning = function quiet(warning, ...rest) {
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0]?.type ?? warning?.name);
    const message = typeof warning === "string" ? warning : warning?.message;
    if (type === "ExperimentalWarning" && /\bSQLite\b/.test(String(message))) return undefined;
    return original.call(process, warning, ...rest);
  };
  try {
    mod = getBuiltin("node:sqlite");
  } catch (err) {
    throw unsupported(err.message, err);
  } finally {
    process.emitWarning = original;
  }
  if (!mod?.DatabaseSync) throw unsupported("node:sqlite has no DatabaseSync");
  if (!seamed) cached = mod;
  return mod;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const primary = (err) => (Number.isInteger(err?.errcode) ? err.errcode & 0xff : null);
const isBusy = (err) => [SQLITE_BUSY, SQLITE_LOCKED].includes(primary(err)) || /database (is|table is) locked/.test(String(err?.message));

/** The validated, canonical rows of `batch` per table (every column present, null for missing), and its evidence UUID. */
function validate(batch) {
  const fail = (why) => new EvidenceError("EVIDENCE_INVALID", `invalid evidence batch: ${why}`);
  if (!batch || typeof batch !== "object") throw fail("not an object");
  for (const key of Object.keys(batch)) if (!BATCH_TABLES.includes(key)) throw fail(`unknown table ${key}${key === "rounds" ? " (rounds are linked separately)" : ""}`);
  if (!Array.isArray(batch.runs) || batch.runs.length !== 1) throw fail("runs must hold exactly one row");
  const e = batch.runs[0]?.e;
  if (typeof e !== "string" || !UUID.test(e)) throw fail(`evidence UUID ${JSON.stringify(e)} is not a lowercase UUID`);
  const rows = {};
  for (const name of BATCH_TABLES) {
    const table = tableOf(name);
    const cols = batchColumns(table);
    const given = batch[name] ?? [];
    if (!Array.isArray(given)) throw fail(`${name} must be an array`);
    rows[name] = given.map((row, i) => {
      if (!row || typeof row !== "object") throw fail(`${name}[${i}] is not an object`);
      for (const key of Object.keys(row)) if (!cols.some((c) => c.name === key)) throw fail(`${name}[${i}] has unknown column ${key}`);
      const out = {};
      for (const c of cols) {
        let v = row[c.name] ?? null;
        if (c.name === "e") v ??= e;
        if (c.name === "e" && v !== e) throw fail(`${name}[${i}] belongs to another run`);
        if (name === "runs" && c.name === "observed_at" && v === null) {
          out[c.name] = null;
          continue;
        }
        if (v === null) {
          if (c.notNull) throw fail(`${name}[${i}].${c.name} is required`);
        } else if (!kindOk(c.kind, v)) {
          throw fail(`${name}[${i}].${c.name} is not a valid ${c.kind}: ${JSON.stringify(v)}`);
        }
        out[c.name] = v;
      }
      return out;
    });
  }
  return { e, rows };
}

/** SHA-256 of the batch's facts: every table's rows as column arrays, sorted, publication time excluded. */
export function factsDigest(rows) {
  const facts = {};
  for (const name of BATCH_TABLES) {
    const cols = batchColumns(tableOf(name)).filter((c) => !(name === "runs" && c.name === "observed_at"));
    facts[name] = rows[name].map((r) => JSON.stringify(cols.map((c) => r[c.name]))).sort();
  }
  return createHash("sha256").update(JSON.stringify({ schema: SCHEMA_VERSION, facts }), "utf8").digest("hex");
}

/** Refuses a path that is a link or not a regular file; answers its lstat, or null when absent. */
function regularOrAbsent(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) throw new EvidenceError("EVIDENCE_PATH", `refusing ${file}: it is a symbolic link`);
  if (!st.isFile()) throw new EvidenceError("EVIDENCE_PATH", `refusing ${file}: not a regular file`);
  return st;
}

/** Refuses a non-SQLite header (damage) and a WAL-mode file (not ours); never opens the file for write. */
function checkHeader(file, size) {
  if (size === 0) return;
  const head = Buffer.alloc(100);
  const fd = fs.openSync(file, "r");
  let n;
  try {
    n = fs.readSync(fd, head, 0, 100, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (n < 100 || !head.subarray(0, 16).equals(SQLITE_MAGIC)) throw new EvidenceError("EVIDENCE_DAMAGED", `${file} is not an SQLite database; left untouched`);
  if (head[18] === 2 || head[19] === 2) throw new EvidenceError("EVIDENCE_SCHEMA_UNKNOWN", `${file} is in WAL mode, which evidence databases never use; left untouched`);
}

function checkSiblings(file) {
  regularOrAbsent(`${file}-journal`);
}

/** Creates the private coverage directory (0700) when missing and refuses a linked or non-directory one. */
function prepareDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new EvidenceError("EVIDENCE_PATH", `refusing ${dir}: not a real directory`);
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Owner-only where supported; a filesystem without modes keeps its own.
    }
  }
}

/** Opens `file` (absolute, regular, unlinked) and re-checks it is still the same regular file after SQLite opened it. */
function open(sqlite, file, { readOnly }) {
  const st = regularOrAbsent(file);
  if (!st) throw new EvidenceError("EVIDENCE_PATH", `${file} vanished`);
  checkHeader(file, st.size);
  checkSiblings(file);
  const db = new sqlite.DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
  try {
    const again = regularOrAbsent(file);
    if (!again || again.ino !== st.ino || again.dev !== st.dev) throw new EvidenceError("EVIDENCE_PATH", `${file} was replaced while opening`);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** Our schema objects, by name → stored CREATE text, from sqlite_schema (SQLite's own autoindexes excluded). */
function storedSchema(db) {
  const out = {};
  for (const row of db.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()) out[row.name] = row.sql;
  return out;
}

/** "ready" for a current schema, "empty" for an empty version-0 file; throws for anything else. Runs inside the caller's transaction. */
function schemaState(db, file) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version > SCHEMA_VERSION) {
    throw new EvidenceError("EVIDENCE_SCHEMA_NEWER", `${file} has evidence schema ${version}; this skill knows ${SCHEMA_VERSION}. Update the skill; the file is left untouched`);
  }
  const stored = storedSchema(db);
  if (version === 0) {
    if (Object.keys(stored).length === 0) return "empty";
    throw new EvidenceError("EVIDENCE_SCHEMA_UNKNOWN", `${file} holds tables (${Object.keys(stored).join(", ")}) but no evidence schema version; left untouched`);
  }
  const want = Object.keys(SCHEMA_SQL).sort();
  const have = Object.keys(stored).sort();
  const differs = want.length !== have.length || want.some((name, i) => have[i] !== name || stored[name] !== SCHEMA_SQL[name]);
  if (differs) {
    const missing = want.filter((n) => stored[n] === undefined);
    const extra = have.filter((n) => SCHEMA_SQL[n] === undefined);
    const changed = want.filter((n) => stored[n] !== undefined && stored[n] !== SCHEMA_SQL[n]);
    throw new EvidenceError("EVIDENCE_SCHEMA_MISMATCH",
      `${file} claims evidence schema ${version} but differs (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"}; changed: ${changed.join(", ") || "none"}); left untouched`);
  }
  return "ready";
}

function translate(err, file) {
  if (err instanceof EvidenceError) return err;
  const p = primary(err);
  if (isBusy(err)) return new EvidenceError("EVIDENCE_BUSY", `${file} is locked by another process: ${err.message}`, { cause: err });
  if (p === SQLITE_CONSTRAINT) return new EvidenceError("EVIDENCE_CONSTRAINT", `evidence rejected by ${file}: ${err.message}`, { cause: err });
  if (p === SQLITE_NOTADB || p === SQLITE_CORRUPT) return new EvidenceError("EVIDENCE_DAMAGED", `${file} is damaged: ${err.message}; left untouched`, { cause: err });
  return err;
}

function rollback(db) {
  try {
    if (db.isTransaction ?? true) db.exec("ROLLBACK");
  } catch {
    // No transaction open (BEGIN itself failed): nothing to undo.
  }
}

/** One publication attempt: "inserted" or "unchanged"; throws on conflict and on any failure, after rolling back. */
function attempt(sqlite, file, { e, rows, digest, observedAt, busyTimeoutMs, beforeCommit }) {
  const db = open(sqlite, file, { readOnly: false });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA trusted_schema = OFF");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (schemaState(db, file) === "empty") {
        for (const sql of Object.values(SCHEMA_SQL)) db.exec(sql);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      const existing = db.prepare("SELECT facts_digest FROM runs WHERE e = ?").get(e);
      if (existing) {
        rollback(db);
        if (existing.facts_digest === digest) return "unchanged";
        throw new EvidenceError("EVIDENCE_CONFLICT", `evidence ${e} is already stored in ${file} with different facts; the stored run is kept`);
      }
      for (const name of BATCH_TABLES) {
        const cols = tableOf(name).columns;
        const stmt = db.prepare(`INSERT INTO ${name} (${cols.map((c) => c.name).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`);
        for (const row of rows[name]) {
          const values = cols.map((c) => {
            if (name === "runs" && c.name === "facts_digest") return digest;
            if (name === "runs" && c.name === "observed_at") return row.observed_at ?? observedAt;
            const v = row[c.name];
            return typeof v === "boolean" ? (v ? 1 : 0) : v;
          });
          stmt.run(...values);
        }
      }
      if (beforeCommit) beforeCommit();
      db.exec("COMMIT");
      return "inserted";
    } catch (err) {
      rollback(db);
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Publishes one finished run's evidence in a single transaction: "inserted", or "unchanged" when the same facts are already stored. Throws an
 * EvidenceError (EVIDENCE_INVALID, _CONFLICT, _CONSTRAINT, _BUSY, _PATH, _DAMAGED, _SCHEMA_NEWER, _SCHEMA_UNKNOWN, _SCHEMA_MISMATCH,
 * _UNSUPPORTED_RUNTIME) and leaves no row behind on any failure.
 *
 * `batch` has one array per Batch table (BATCH_TABLES) holding row objects keyed by column; a row's `e` defaults to the run's. The runs row's
 * `observed_at` defaults to the publication time (`now`), and is left out of the digest. `loadSqlite`, `busyTimeoutMs`, `retryDelayMs` and
 * `beforeCommit` (called after every insert, before COMMIT; a throw rolls back) are test seams.
 * @param {string} dbPath
 * @param {Record<string, object[]>} batch
 * @param {{ now?: Date, loadSqlite?: () => any, busyTimeoutMs?: number, retryDelayMs?: number, beforeCommit?: () => void }} [opts]
 * @returns {"inserted" | "unchanged"}
 */
export function publish(dbPath, batch, opts = {}) {
  const { now, busyTimeoutMs = WRITER_BUSY_TIMEOUT_MS, retryDelayMs = WRITER_RETRY_DELAY_MS, beforeCommit } = opts;
  const sqlite = (opts.loadSqlite ?? loadSqlite)();
  if (typeof dbPath !== "string" || !path.isAbsolute(dbPath)) throw new EvidenceError("EVIDENCE_INVALID", "publish: the database path must be absolute");
  const { e, rows } = validate(batch);
  const digest = factsDigest(rows);
  const observedAt = (now ?? new Date()).toISOString();

  prepareDir(path.dirname(dbPath));
  if (!regularOrAbsent(dbPath)) {
    try {
      fs.closeSync(fs.openSync(dbPath, "wx", 0o600));
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
  for (let tries = 0; ; tries++) {
    try {
      return attempt(sqlite, dbPath, { e, rows, digest, observedAt, busyTimeoutMs, beforeCommit });
    } catch (err) {
      const out = translate(err, dbPath);
      if (out.code === "EVIDENCE_BUSY" && tries === 0) {
        sleep(retryDelayMs);
        continue;
      }
      throw out;
    }
  }
}

function decode(table, row) {
  const out = {};
  for (const c of batchColumns(table)) {
    const v = row[c.name];
    out[c.name] = c.kind === "bool" && v !== null ? v === 1 : v;
  }
  return out;
}

/**
 * The Batch stored for evidence UUID `e` (every Batch table, rows in key order, booleans decoded, observed_at included), or null when the file,
 * the schema or the run is absent. Opens read-only with query_only=ON and waits at most READER_BUSY_TIMEOUT_MS on a lock (EVIDENCE_BUSY).
 * @param {string} dbPath
 * @param {string} e
 * @param {{ loadSqlite?: () => any, busyTimeoutMs?: number }} [opts]
 * @returns {Record<string, object[]> | null}
 */
export function readEvidence(dbPath, e, opts = {}) {
  const sqlite = (opts.loadSqlite ?? loadSqlite)();
  if (typeof dbPath !== "string" || !path.isAbsolute(dbPath)) throw new EvidenceError("EVIDENCE_INVALID", "readEvidence: the database path must be absolute");
  if (typeof e !== "string" || !UUID.test(e)) throw new EvidenceError("EVIDENCE_INVALID", `readEvidence: ${JSON.stringify(e)} is not a lowercase UUID`);
  const st = regularOrAbsent(dbPath);
  if (!st || st.size === 0) return null;
  let db;
  try {
    db = open(sqlite, dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(opts.busyTimeoutMs ?? READER_BUSY_TIMEOUT_MS))}`);
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA trusted_schema = OFF");
    db.exec("BEGIN");
    try {
      if (schemaState(db, dbPath) === "empty") return null;
      if (!db.prepare("SELECT 1 FROM runs WHERE e = ?").get(e)) return null;
      const out = {};
      for (const name of BATCH_TABLES) {
        const table = tableOf(name);
        const rows = db.prepare(`SELECT * FROM ${name} WHERE e = ? ORDER BY ${table.primaryKey.join(", ")}`).all(e);
        out[name] = rows.map((r) => decode(table, r));
      }
      return out;
    } finally {
      rollback(db);
    }
  } catch (err) {
    throw translate(err, dbPath);
  } finally {
    db?.close();
  }
}
