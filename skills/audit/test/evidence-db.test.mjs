import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  READER_BUSY_TIMEOUT_MS, WRITER_BUSY_TIMEOUT_MS, WRITER_RETRY_DELAY_MS, databasePath, loadSqlite, publish, readEvidence,
} from "../evidence-db.mjs";
import { BATCH_TABLES, SCHEMA_VERSION, TABLES } from "../evidence-schema.mjs";
import { BASELINE_REVISION, readBaseline, runFrozenScenario } from "./fixture-observability/scenario.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(__dirname, "..");
const DB_URL = pathToFileURL(path.join(SKILL_DIR, "evidence-db.mjs")).href;
// Through the writer's own loader, so the test process prints no SQLite ExperimentalWarning either.
const { DatabaseSync } = loadSqlite();

/** A fresh temporary AM_HOME (never the developer's) and a database path inside it. */
function tmpHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evidence-")));
  return { home, dbPath: databasePath(home, "/abs/repo", ".") };
}

const HEX = (c) => c.repeat(64);

/** One row for every Batch table, all referencing each other, under evidence UUID `e`. */
function sampleBatch(e = randomUUID()) {
  return {
    runs: [{
      e, run_id: "20261201T093000-ac2cd54", scope: ".", commit_sha: "ac2cd54bf687bcc4ddec587fe96c05c67778c6fd", dirty: false, git_mode: "git",
      captured_at: "2026-12-01T09:30:00.000Z", input_digest: HEX("a"), ledger_digest: HEX("b"), ledger_status: "written", preview_status: "ok",
      inventory_status: "complete", policy_version: "1", parent_session: null, surface: "audit", actual_inputs: HEX("c"), next_inputs: HEX("d"),
      observed_at: "2026-12-01T09:31:00.000Z", attempt_digest: HEX("e"),
    }],
    files: [
      { e, file_id: 1, path: "src/server.js", version: "6c5010f", byte_sha256: HEX("1"), lines: 9, inventory_state: "captured", version_state: "current" },
      { e, file_id: 2, path: "src/util.js", version: "062adaa", byte_sha256: HEX("2"), lines: 9, inventory_state: "captured", version_state: "current" },
    ],
    dimensions: [{
      e, phase: "actual", dim: "bugs", mode: "delta", reason: null, template_hash: HEX("f"), dispatch_state: "dispatched", target_lines: 6000,
      max_shards: 6, sample_fraction: 0.25, reserve_lines: 0, tests_override: null, census_only: false,
    }],
    decisions: [{
      e, phase: "actual", dim: "bugs", file_id: 1, initial_reason: "unread", bucket: "unread", cause: null, baseline_state: "known", grep_hit: false,
      budget_units: 9, prior_kind: null, prior_run: null, prior_version: null, prior_tier: null, prior_tpl: null, resulting_kind: "read",
      resulting_run: "20261201T093000-ac2cd54", ledger_lines: 9, expected_disposition: "read", exception_code: null,
    }],
    shards: [{ e, phase: "actual", dim: "bugs", k: 1, dispatch_hash: HEX("9"), dispatch_bytes: 8558, status: "reported" }],
    assignments: [
      { e, phase: "actual", dim: "bugs", k: 1, file_id: 1, position: 1 },
      { e, phase: "actual", dim: "bugs", k: 1, file_id: 2, position: 2 },
    ],
    agents: [{
      e, agent_id: "a1000000000000002", role: "auditor", dim: "bugs", k: 1, attempt: 1, accepted: true, status: "replied", session_id: "session-1",
      input_tokens: 10, cache_read: 2000, cache_creation: 300, output_tokens: 40, peak_context: 2350, messages: 6,
    }],
    events: [
      { e, agent_id: "a1000000000000002", tool_id: "toolu_1", ordinal: 1, tool_kind: "Read", outcome: "ok", timestamp: null },
      { e, agent_id: "a1000000000000002", tool_id: "toolu_2", ordinal: 2, tool_kind: "Grep", outcome: "empty", timestamp: null },
    ],
    event_files: [
      { e, agent_id: "a1000000000000002", tool_id: "toolu_1", file_id: 1, kind: "read" },
      { e, agent_id: "a1000000000000002", tool_id: "toolu_2", file_id: 2, kind: "search" },
    ],
    spans: [{ e, agent_id: "a1000000000000002", tool_id: "toolu_1", fragment: 1, file_id: 1, lo: 1, hi: 9, confidence: "shown" }],
    issues: [{ e, ordinal: 1, code: "shard-missing", phase: "actual", dim: "bugs", k: 1, file_id: null, agent_id: null, count: 1 }],
  };
}

const CHILD_TABLES = BATCH_TABLES.filter((t) => t !== "runs");

/** Row counts per Batch table (of run `e` when given), read with a plain connection; a table not created yet counts 0. */
function counts(dbPath, e) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const exists = (t) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(t);
    const count = (t) => (e ? db.prepare(`SELECT count(*) AS n FROM ${t} WHERE e = ?`).get(e) : db.prepare(`SELECT count(*) AS n FROM ${t}`).get()).n;
    return Object.fromEntries(BATCH_TABLES.map((t) => [t, exists(t) ? count(t) : 0]));
  } finally {
    db.close();
  }
}
const zeros = () => Object.fromEntries(BATCH_TABLES.map((t) => [t, 0]));

const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const code = (expected) => (err) => {
  assert.equal(err.code, expected, `expected ${expected}, got ${err.code}: ${err.message}`);
  return true;
};
/** `batch` with every runs field but observed_at, so a comparison ignores the publication time. */
const withoutObserved = (batch) => ({ ...batch, runs: batch.runs.map(({ observed_at, ...rest }) => rest) });

/** A raw database at `dbPath` built by `sql`, outside the writer. */
function rawDb(dbPath, sql) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
}

/** Spawns `node --input-type=module -e src` and resolves once its stdout prints `ready`; returns the child and its pid. */
function spawnReady(src, args = []) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", src, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("ready")) resolve(child);
    });
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("exit", (status) => reject(new Error(`child exited ${status} before ready: ${out}${err}`)));
  });
}

/** A separate process holding BEGIN EXCLUSIVE on `dbPath` until `release` appears. */
const EXCLUSIVE_HOLDER = `
const { loadSqlite } = await import(${JSON.stringify(DB_URL)});
const { DatabaseSync } = loadSqlite();
const fs = await import("node:fs");
const [dbPath, release] = process.argv.slice(1);
const db = new DatabaseSync(dbPath);
db.exec("BEGIN EXCLUSIVE");
console.log("ready");
const pause = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(release)) Atomics.wait(pause, 0, 0, 10);
db.exec("ROLLBACK");
db.close();
`;

describe("databasePath", () => {
  test("is <home>/coverage/<sha256 of [repo, scope]>.sqlite", () => {
    const { home } = tmpHome();
    const key = createHash("sha256").update(JSON.stringify(["/abs/repo", "packages/api"]), "utf8").digest("hex");
    assert.equal(databasePath(home, "/abs/repo", "packages/api"), path.join(home, "coverage", `${key}.sqlite`));
    assert.notEqual(databasePath(home, "/abs/repo", "."), databasePath(home, "/abs/repo", "packages/api"));
  });

  test("a file named by a malicious scope is still a 64-hex digest under the temporary home", () => {
    const { home } = tmpHome();
    for (const scope of ["../../../etc/passwd", "/etc/passwd", "a\0b", "x/../../..", "\\..\\..\\windows"]) {
      const file = databasePath(home, "/abs/repo", scope);
      assert.equal(path.dirname(file), path.join(home, "coverage"));
      assert.match(path.basename(file), /^[0-9a-f]{64}\.sqlite$/);
    }
  });

  test("refuses a relative repo and a non-string scope", () => {
    const { home } = tmpHome();
    assert.throws(() => databasePath(home, "repo", "."), code("EVIDENCE_INVALID"));
    assert.throws(() => databasePath(home, "/abs/repo", undefined), code("EVIDENCE_INVALID"));
  });
});

describe("publish and readEvidence", () => {
  test("round trip: readEvidence answers the batch, with observed_at stamped; an unknown UUID or missing file answers null", () => {
    const { home, dbPath } = tmpHome();
    assert.equal(readEvidence(dbPath, randomUUID()), null, "no database yet");
    const batch = sampleBatch();
    delete batch.runs[0].observed_at;
    assert.equal(publish(dbPath, batch, { now: new Date("2026-12-02T10:00:00.000Z") }), "inserted");
    const read = readEvidence(dbPath, batch.runs[0].e);
    assert.equal(read.runs[0].observed_at, "2026-12-02T10:00:00.000Z");
    assert.deepEqual(withoutObserved(read), batch);
    assert.equal(readEvidence(dbPath, randomUUID()), null);
    assert.ok(!("rounds" in read), "no rounds until Task 7");
    assert.deepEqual(Object.keys(read).sort(), [...BATCH_TABLES].sort());
    assert.ok(fs.existsSync(home));
  });

  test("atomic publication: an interrupted insertion leaves zero child rows and an equal retry inserts once", () => {
    const { dbPath } = tmpHome();
    const earlier = sampleBatch();
    assert.equal(publish(dbPath, earlier), "inserted");
    const before = counts(dbPath);
    const batch = sampleBatch();
    let reached = false;
    assert.throws(() => publish(dbPath, batch, {
      beforeCommit: () => {
        reached = true;
        throw new Error("interrupted");
      },
    }), /interrupted/);
    assert.ok(reached, "the hook ran after every insert");
    assert.deepEqual(counts(dbPath, batch.runs[0].e), zeros());
    assert.deepEqual(counts(dbPath), before, "the earlier run is untouched");
    assert.equal(readEvidence(dbPath, batch.runs[0].e), null);

    assert.equal(publish(dbPath, batch), "inserted");
    const expected = Object.fromEntries(BATCH_TABLES.map((t) => [t, batch[t].length]));
    assert.deepEqual(counts(dbPath, batch.runs[0].e), expected);
    assert.equal(publish(dbPath, batch), "unchanged");
    assert.deepEqual(counts(dbPath, batch.runs[0].e), expected, "the retry inserted nothing");

    const { dbPath: fresh } = tmpHome();
    assert.throws(() => publish(fresh, sampleBatch(), { beforeCommit: () => { throw new Error("interrupted"); } }), /interrupted/);
    assert.deepEqual(counts(fresh), zeros(), "an interrupted first publication leaves not even the schema half-made");
    assert.equal(publish(fresh, batch), "inserted");
  });

  test("duplicate digest: identical facts are a no-op whatever the row order or publication time; a conflicting UUID throws", () => {
    const { dbPath } = tmpHome();
    const batch = sampleBatch();
    assert.equal(publish(dbPath, batch), "inserted");
    const reordered = { ...batch, files: [...batch.files].reverse(), events: [...batch.events].reverse() };
    reordered.runs = [{ ...batch.runs[0], observed_at: "2027-01-01T00:00:00.000Z" }];
    assert.equal(publish(dbPath, reordered), "unchanged");

    const conflicting = { ...batch, files: batch.files.map((f) => (f.file_id === 2 ? { ...f, lines: 10 } : f)) };
    assert.throws(() => publish(dbPath, conflicting), code("EVIDENCE_CONFLICT"));
    assert.deepEqual(readEvidence(dbPath, batch.runs[0].e).files, batch.files, "the stored run is untouched");
  });

  test("foreign key rollback: a child row naming a missing parent rolls the whole batch back", () => {
    const { dbPath } = tmpHome();
    const batch = sampleBatch();
    batch.spans = [{ ...batch.spans[0], file_id: 99 }];
    assert.throws(() => publish(dbPath, batch), code("EVIDENCE_CONSTRAINT"));
    assert.deepEqual(counts(dbPath), zeros());

    const orphanEvent = sampleBatch();
    orphanEvent.events = [...orphanEvent.events, { ...orphanEvent.events[0], tool_id: "toolu_9", ordinal: 9, agent_id: "nobody" }];
    assert.throws(() => publish(dbPath, orphanEvent), code("EVIDENCE_CONSTRAINT"));
    assert.equal(counts(dbPath).runs, 0);
  });

  test("schema checks: phases, positive ordinals, lo ≤ hi and unique assignments within a shard are enforced", () => {
    const { dbPath } = tmpHome();
    const cases = {
      "unknown phase": (b) => { b.dimensions[0].phase = "later"; b.decisions[0].phase = "later"; b.shards[0].phase = "later"; b.assignments.forEach((a) => (a.phase = "later")); },
      "zero ordinal": (b) => { b.events[0].ordinal = 0; },
      "lo above hi": (b) => { b.spans[0].lo = 9; b.spans[0].hi = 3; },
      "zero line": (b) => { b.spans[0].lo = 0; },
      "two files at one position": (b) => { b.assignments[1].position = 1; },
      "unknown disposition": (b) => { b.decisions[0].expected_disposition = "skimmed"; },
    };
    for (const [name, mutate] of Object.entries(cases)) {
      const batch = sampleBatch();
      mutate(batch);
      assert.throws(() => publish(dbPath, batch), (err) => ["EVIDENCE_CONSTRAINT", "EVIDENCE_INVALID"].includes(err.code), name);
    }
    assert.equal(counts(dbPath).runs, 0);
  });

  test("the batch is validated before any SQL: bad UUID, foreign e, unknown column, rounds, absolute path, wrong type", () => {
    const { home, dbPath } = tmpHome();
    const cases = {
      "bad UUID": (b) => { for (const t of BATCH_TABLES) for (const r of b[t]) r.e = "not-a-uuid"; },
      "uppercase UUID": (b) => { const up = b.runs[0].e.toUpperCase(); for (const t of BATCH_TABLES) for (const r of b[t]) r.e = up; },
      "child of another run": (b) => { b.files[0].e = randomUUID(); },
      "two runs rows": (b) => { b.runs.push({ ...b.runs[0] }); },
      "unknown column": (b) => { b.events[0].command = "cat .env"; },
      "rounds in a batch": (b) => { b.rounds = []; },
      "unknown table": (b) => { b.transcripts = []; },
      "absolute path": (b) => { b.files[0].path = "/Users/someone/repo/src/server.js"; },
      "parent path": (b) => { b.files[0].path = "../outside.js"; },
      "windows path": (b) => { b.files[0].path = "src\\server.js"; },
      "string for integer": (b) => { b.files[0].lines = "9"; },
      "fraction for integer": (b) => { b.spans[0].hi = 2.5; },
      "number for boolean": (b) => { b.runs[0].dirty = 0; },
      "missing NOT NULL": (b) => { b.runs[0].run_id = null; },
    };
    for (const [name, mutate] of Object.entries(cases)) {
      const batch = sampleBatch();
      mutate(batch);
      assert.throws(() => publish(dbPath, batch), code("EVIDENCE_INVALID"), name);
    }
    assert.equal(fs.existsSync(path.join(home, "coverage")), false, "nothing was created for an invalid batch");
  });

  test("private permissions: the coverage directory is 0700 and the database 0600", { skip: process.platform === "win32" }, () => {
    const { home, dbPath } = tmpHome();
    publish(dbPath, sampleBatch());
    assert.equal(fs.statSync(path.join(home, "coverage")).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  });

  test("the writer's database uses user_version 1, rollback journal DELETE and strict tables", () => {
    const { dbPath } = tmpHome();
    publish(dbPath, sampleBatch());
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
      for (const { name } of TABLES) assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name).sql, /\)\s*STRICT$/, name);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      db.close();
    }
    assert.equal(fs.existsSync(`${dbPath}-wal`), false);
  });
});

describe("existing databases are never rewritten on error", () => {
  test("newer schema untouched: user_version 2 is refused by the writer and the reader, bytes unchanged", () => {
    const { dbPath } = tmpHome();
    rawDb(dbPath, "CREATE TABLE future (x INTEGER) STRICT; PRAGMA user_version = 2;");
    const before = sha(dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_SCHEMA_NEWER"));
    assert.throws(() => readEvidence(dbPath, randomUUID()), code("EVIDENCE_SCHEMA_NEWER"));
    assert.equal(sha(dbPath), before);
  });

  test("unknown nonempty schema: a version-0 database holding tables is refused, bytes unchanged", () => {
    const { dbPath } = tmpHome();
    rawDb(dbPath, "CREATE TABLE someone_else (x TEXT);");
    const before = sha(dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_SCHEMA_UNKNOWN"));
    assert.throws(() => readEvidence(dbPath, randomUUID()), code("EVIDENCE_SCHEMA_UNKNOWN"));
    assert.equal(sha(dbPath), before);
  });

  test("a version-1 database whose tables differ from the contract is a schema mismatch, bytes unchanged", () => {
    const { dbPath } = tmpHome();
    publish(dbPath, sampleBatch());
    rawDb(dbPath, "DROP INDEX IF EXISTS spans_by_file; CREATE TABLE extra (x INTEGER) STRICT;");
    const before = sha(dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_SCHEMA_MISMATCH"));
    assert.throws(() => readEvidence(dbPath, randomUUID()), code("EVIDENCE_SCHEMA_MISMATCH"));
    assert.equal(sha(dbPath), before);
  });

  test("a damaged file is refused without being opened for write", () => {
    const { dbPath } = tmpHome();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "this is not a database at all, just some bytes\n".repeat(20));
    const before = sha(dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_DAMAGED"));
    assert.throws(() => readEvidence(dbPath, randomUUID()), code("EVIDENCE_DAMAGED"));
    assert.equal(sha(dbPath), before);
  });
});

describe("runtime", () => {
  test("unsupported runtime: a Node without node:sqlite fails typed, before anything is created", () => {
    const { home, dbPath } = tmpHome();
    const old = () => loadSqlite({ version: "22.12.0" });
    assert.throws(old, code("EVIDENCE_UNSUPPORTED_RUNTIME"));
    const missing = () => loadSqlite({ getBuiltin: () => { throw Object.assign(new Error("No such built-in module: node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" }); } });
    assert.throws(missing, code("EVIDENCE_UNSUPPORTED_RUNTIME"));
    assert.throws(() => loadSqlite({ getBuiltin: null }), code("EVIDENCE_UNSUPPORTED_RUNTIME"));
    assert.throws(() => publish(dbPath, sampleBatch(), { loadSqlite: old }), code("EVIDENCE_UNSUPPORTED_RUNTIME"));
    assert.throws(() => readEvidence(dbPath, randomUUID(), { loadSqlite: missing }), code("EVIDENCE_UNSUPPORTED_RUNTIME"));
    assert.equal(fs.existsSync(path.join(home, "coverage")), false);
  });

  test("only SQLite's ExperimentalWarning is suppressed around the load; any other warning still arrives and emitWarning is restored", async () => {
    const original = process.emitWarning;
    const seen = [];
    const listener = (w) => seen.push(`${w.name}: ${w.message}`);
    process.on("warning", listener);
    try {
      const fake = { DatabaseSync: class {} };
      const mod = loadSqlite({
        getBuiltin: () => {
          process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
          process.emitWarning("some other experiment", "ExperimentalWarning");
          process.emitWarning("old api", "DeprecationWarning");
          return fake;
        },
      });
      assert.equal(mod, fake);
      assert.equal(process.emitWarning, original);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(seen.sort(), ["DeprecationWarning: old api", "ExperimentalWarning: some other experiment"]);
    } finally {
      process.off("warning", listener);
    }
  });

  test("in a fresh process the real load prints no SQLite warning while a later warning still reaches stderr", () => {
    const { dbPath } = tmpHome();
    const src = `
      const { publish } = await import(${JSON.stringify(DB_URL)});
      const batch = JSON.parse(process.argv[2]);
      console.log(publish(process.argv[1], batch));
      process.emitWarning("after the load", "UserWarning");
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", src, dbPath, JSON.stringify(sampleBatch())], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "inserted");
    assert.doesNotMatch(r.stderr, /SQLite/);
    assert.match(r.stderr, /UserWarning: after the load/);
  });

  test("busy defaults follow the spec: writer 2 s plus one retry after 250 ms, reader 100 ms", () => {
    assert.equal(WRITER_BUSY_TIMEOUT_MS, 2000);
    assert.equal(WRITER_RETRY_DELAY_MS, 250);
    assert.equal(READER_BUSY_TIMEOUT_MS, 100);
  });
});

describe("links and non-regular paths", () => {
  test("reject links: a symlinked database, a dangling link, a directory and a symlinked coverage folder", { skip: process.platform === "win32" }, () => {
    const { home, dbPath } = tmpHome();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const target = path.join(home, "target.sqlite");
    publish(target, sampleBatch());
    const before = sha(target);
    fs.symlinkSync(target, dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_PATH"));
    assert.throws(() => readEvidence(dbPath, randomUUID()), code("EVIDENCE_PATH"));
    assert.equal(sha(target), before, "the link target is untouched");
    fs.unlinkSync(dbPath);

    const nowhere = path.join(home, "nowhere.sqlite");
    fs.symlinkSync(nowhere, dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_PATH"));
    assert.equal(fs.existsSync(nowhere), false, "nothing was created through a dangling link");
    fs.unlinkSync(dbPath);

    fs.mkdirSync(dbPath);
    assert.throws(() => publish(dbPath, sampleBatch()), code("EVIDENCE_PATH"));
    assert.throws(() => readEvidence(dbPath, randomUUID()), code("EVIDENCE_PATH"));
    fs.rmdirSync(dbPath);

    const other = tmpHome();
    const real = path.join(other.home, "elsewhere");
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(other.home, "coverage"));
    assert.throws(() => publish(other.dbPath, sampleBatch()), code("EVIDENCE_PATH"));
    assert.deepEqual(fs.readdirSync(real), []);

    assert.throws(() => publish("relative.sqlite", sampleBatch()), code("EVIDENCE_INVALID"));
  });
});

describe("parallel writers", () => {
  test("separate processes racing to insert one UUID: exactly one inserts, the rest find it unchanged", async () => {
    const { home, dbPath } = tmpHome();
    const batchFile = path.join(home, "batch.json");
    const go = path.join(home, "go");
    fs.writeFileSync(batchFile, JSON.stringify(sampleBatch()));
    const src = `
      const fs = await import("node:fs");
      const { publish } = await import(${JSON.stringify(DB_URL)});
      const [dbPath, batchFile, go] = process.argv.slice(1);
      const batch = JSON.parse(fs.readFileSync(batchFile, "utf8"));
      console.log("ready");
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(go)) Atomics.wait(pause, 0, 0, 2);
      console.log(publish(dbPath, batch));
    `;
    const children = await Promise.all(Array.from({ length: 4 }, () => spawnReady(src, [dbPath, batchFile, go])));
    const results = children.map((child) => new Promise((resolve) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("exit", (status) => resolve({ status, out: out.replace("ready", "").trim(), err }));
    }));
    fs.writeFileSync(go, "");
    const done = await Promise.all(results);
    for (const r of done) assert.equal(r.status, 0, r.err);
    assert.deepEqual(done.map((r) => r.out).sort(), ["inserted", "unchanged", "unchanged", "unchanged"]);
    assert.equal(counts(dbPath).runs, 1);
  });

  test("a bounded busy failure: another process's exclusive lock makes the writer and the reader fail typed, in bounded time", async () => {
    const { home, dbPath } = tmpHome();
    const first = sampleBatch();
    publish(dbPath, first);
    const release = path.join(home, "release");
    const holder = await spawnReady(EXCLUSIVE_HOLDER, [dbPath, release]);
    const exited = new Promise((resolve) => holder.on("exit", resolve));
    try {
      let started = Date.now();
      assert.throws(() => publish(dbPath, sampleBatch(), { busyTimeoutMs: 150, retryDelayMs: 100 }), code("EVIDENCE_BUSY"));
      const writerMs = Date.now() - started;
      assert.ok(writerMs >= 300 && writerMs < 3000, `writer gave up after ${writerMs} ms`);

      started = Date.now();
      assert.throws(() => readEvidence(dbPath, first.runs[0].e), code("EVIDENCE_BUSY"));
      const readerMs = Date.now() - started;
      assert.ok(readerMs >= READER_BUSY_TIMEOUT_MS - 20 && readerMs < 2000, `reader gave up after ${readerMs} ms`);
    } finally {
      fs.writeFileSync(release, "");
      await exited;
    }
    assert.equal(counts(dbPath).runs, 1);
    assert.equal(publish(dbPath, sampleBatch()), "inserted", "the lock released, the writer proceeds");
  });
});

describe("frozen pre-feature scenario", () => {
  test("the baseline records the pre-feature revision and its outputs", () => {
    const baseline = readBaseline();
    assert.equal(baseline.revision, BASELINE_REVISION);
    assert.ok(baseline.outputs.ledger.includes('"schema": 1'));
    assert.deepEqual(Object.keys(baseline.outputs.dispatch), ["dispatch-architecture.md", "dispatch-bugs.md", "dispatch-security.md"]);
    assert.doesNotMatch(JSON.stringify(baseline), new RegExp(os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test("the current skill reproduces the frozen ledger, scores and dispatch bytes, identically on a second execution", () => {
    const { outputs } = readBaseline();
    const first = runFrozenScenario({ skillDir: SKILL_DIR });
    const second = runFrozenScenario({ skillDir: SKILL_DIR });
    assert.deepEqual(second, first, "two executions differ");
    assert.equal(first.ledger, outputs.ledger);
    assert.equal(first.grades, outputs.grades);
    assert.deepEqual(first.dispatch, outputs.dispatch);
  });
});
