#!/usr/bin/env node
// End-to-end smoke of the evidence queue across the real Docker Desktop mount: the host stages packages with skills/audit/evidence-package.mjs, the
// server container's ingester applies them to the `db` service, and a server killed mid-transaction leaves no partial run. Run by hand, never by CI:
//
//   node test/coverage-ingest-smoke.mjs
//
// It runs its own Compose project (am-smoke-<random>, so its own containers and volumes, the db volume included) against a fresh temporary AM_HOME and projects
// root, starts only `db` and `server`, and tears the project, its volumes and its image down at the end, pass, fail or interrupted. Every Compose call passes
// the temporary AM_HOME, so the real home is never touched. Exit 0 passes, 1 fails (a partial or double run included), 3 means Docker is not available.
//
// Before the stack starts, the real skill publishes Checkpoint A's missing-shard run into that home (the board is stopped, so its package waits); once
// the server is up it must be ingested whole. Also before it starts: a version 1 evidence database (test/evidence-v1/v1.json) is restored into the still
// empty database, which the server must move into the `evidence` schema, and a `settings.json` is written, which it must import into the `board` schema.
//
// The coverage API is read while all of this happens: a poller of its own asks for one run from before its package is staged, through the transaction held
// open, the kill and the restart, and every answer must be either the run not there yet or the run whole.
//
// Against throwaway databases in the same `db` service, processes in the server container prove that two servers starting together migrate a schema
// once, that a failing migration rolls back as `unsupported-schema` and that a connection cut during one is only `unavailable`.
//
// At the end a `pg_dump` of the database is restored into a second database and every table's rows must come back identical; a dump of the `evidence`
// schema alone, restored into an empty database, must come up `ready`; and the version 1 dump restored over the running board's database must leave
// evidence `unsupported-schema` while the settings still save.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listPackages, projectKey, stagePackage } from "../skills/audit/evidence-package.mjs";
import { buildMissingShardScenario } from "../skills/audit/test/fixture-observability/scenario.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = `am-smoke-${randomBytes(4).toString("hex")}`;
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-ingest-smoke-")));
const HOME = path.join(TMP, "home");
const PROJECTS = path.join(TMP, "projects");
const OVERRIDE = path.join(TMP, "compose.override.yml");
const CHILD_TABLES = ["files", "dimensions", "decisions", "shards", "assignments", "agents", "events", "event_files", "spans", "issues"];
const DELAY_MS = 60_000;

// HOME is a fresh temporary directory, so it can never be the real home; a guard comparing the two could not fire. Every Compose call below passes it as AM_HOME.
fs.mkdirSync(HOME, { mode: 0o700 });
fs.mkdirSync(PROJECTS);
// The delay reaches the server only through this file, so the base compose file carries no test seam.
fs.writeFileSync(OVERRIDE, "services:\n  server:\n    environment:\n      AM_INGEST_TEST_DELAY_MS: ${AM_SMOKE_DELAY_MS:-0}\n");

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

const env = { ...process.env, AM_HOME: HOME, AM_PROJECTS_ROOT: PROJECTS, AM_SMOKE_DELAY_MS: "0" };
delete env.AM_PG_PASSWORD;
const compose = (args, opts = {}) =>
  execFileSync("docker", ["compose", "-p", PROJECT, "-f", path.join(ROOT, "docker-compose.yml"), "-f", OVERRIDE, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
/** Read-only psql in the db container: every statement runs in a read-only transaction. */
const psql = (query, db = "audit_manager") =>
  compose(["exec", "-T", "-e", "PGOPTIONS=-c default_transaction_read_only=on", "db", "psql", "-U", "audit_manager", "-d", db, "-At", "-v", "ON_ERROR_STOP=1", "-c", query]).trim();
/** A command in the db container as the database owner (the dump and restore below; never against the real home's volume). */
const inDb = (...args) => compose(["exec", "-T", "db", ...args]).trim();
/** SQL that writes, over stdin: only the throwaway version 1 database. */
const psqlWrite = (db, script) =>
  compose(["exec", "-T", "db", "psql", "-U", "audit_manager", "-d", db, "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
/** Runs `fn(arg)` in a new Node process in the server container, so it reaches `db` as the server does; `fn` must be self-contained. */
const inServer = (fn, arg) =>
  JSON.parse(
    compose(["exec", "-T", "server", "node", "-"], { input: `(${fn})(${JSON.stringify(arg)});`, stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 })
      .trim()
      .split("\n")
      .pop(),
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, check, timeoutMs = 300_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    let ok = false;
    try {
      ok = await check();
    } catch {}
    if (ok) return;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

/** The registered repo the API is read for; its two reports name the runs of A and C. */
const REPO = path.join(PROJECTS, "smoke");
const KEY = projectKey(REPO, ".");
const RUN_A = "20261220T090000-abc1234";
const RUN_C = "20261221T090000-abc1234";
function register(A, C) {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, "skills/audit/test/fixture-report/run.json"), "utf8"));
  fs.mkdirSync(path.join(REPO, "audits"), { recursive: true });
  for (const [date, runId, evidenceId] of [["2026-12-20", RUN_A, A], ["2026-12-21", RUN_C, C]]) {
    const run = { ...base, schema: 1, runId, tier: "deep", scope: ".", commit: "abc123", evidenceId, date, dimensions: {}, findings: [] };
    fs.writeFileSync(path.join(REPO, "audits", `${date}-audit.json`), JSON.stringify(run));
  }
  const file = path.join(HOME, "registry.json");
  const registry = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { schema: 1, repos: [] };
  const stamp = "2026-12-20T00:00:00.000Z";
  registry.repos.push({ path: REPO, scope: ".", name: "smoke", registeredAt: stamp, updatedAt: stamp });
  fs.writeFileSync(file, JSON.stringify(registry));
}

/** What one run's coverage says, as far as a partial run could change it: its own summary, the one over both runs and its file list. */
async function readCoverage(base) {
  const get = async (suffix) => {
    const res = await fetch(`${base}${suffix}`, { signal: AbortSignal.timeout(20_000) });
    // A body that is not JSON must not hide the status it came with.
    const body = await res.json().catch(() => ({}));
    if (res.status !== 200) return { http: res.status, code: body.code };
    if (suffix === "/files") return { status: body.status, listed: body.total };
    const t = body.totals;
    return { status: body.status, ...(t && { files: t.filesInScope, lines: t.lines, unique: t.uniqueLines, calls: t.calls, agents: t.agents, runs: t.runs }) };
  };
  return { one: await get(""), both: await get("?last=2"), list: await get("/files") };
}

/** The polling child while it runs, so that the cleanup can reach it on every way out. */
let poller = null;

/**
 * A process that reads `base` every 100 ms, apart from this one, whose Compose calls block it; `stop` gives what it saw, a server that does not answer
 * aside. It holds an IPC channel to this process and leaves by itself when that closes, so it cannot outlive a parent that was killed outright.
 */
function watch(base) {
  const child = spawn(
    process.execPath,
    ["-e", `process.on("disconnect", () => process.exit());\nconst read = ${readCoverage};\n(async () => { for (;;) { try { console.log(JSON.stringify(await read(${JSON.stringify(base)}))); } catch {} await new Promise((r) => setTimeout(r, 100)); } })();`],
    { stdio: ["ignore", "pipe", "inherit", "ipc"] },
  );
  poller = child;
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  return async () => {
    const done = new Promise((r) => child.once("close", r));
    child.kill();
    await done;
    poller = null;
    return out.split("\n").slice(0, -1);
  };
}

function batch(e, runId = "2026-12-21-1") {
  return {
    runs: [{ e, run_id: runId, scope: ".", commit_sha: "abc123", dirty: false, git_mode: "git", captured_at: "2026-12-21T09:30:00.000Z" }],
    // Scoped, with confirmed bytes, so that the coverage API counts them.
    files: [["src/a.js", 10, "a"], ["src/b.js", 20, "b"]].map(([path, lines, c], i) => ({
      file_id: i + 1, path, lines, inventory_state: "scoped", version_state: "confirmed", version: c.repeat(12), byte_sha256: c.repeat(64),
    })),
    dimensions: [{ phase: "actual", dim: "bugs", mode: "full", sample_fraction: 1, tests_override: null }],
    // Both files decided on: without a decision a file of a planned run is outside the coverage denominator.
    decisions: [
      { phase: "actual", dim: "bugs", file_id: 1, bucket: "read", expected_disposition: "read", ledger_lines: 10 },
      { phase: "actual", dim: "bugs", file_id: 2, bucket: "unread", expected_disposition: "absent", ledger_lines: 0 },
    ],
    shards: [{ phase: "actual", dim: "bugs", k: 1, dispatch_bytes: 100 }],
    assignments: [{ phase: "actual", dim: "bugs", k: 1, file_id: 1, position: 1 }, { phase: "actual", dim: "bugs", k: 1, file_id: 2, position: 2 }],
    agents: [{ agent_id: "agent-1", role: "auditor", dim: "bugs", k: 1, attempt: 1, accepted: true, input_tokens: 1000 }],
    events: [{ agent_id: "agent-1", tool_id: "t1", ordinal: 1, tool_kind: "Read", outcome: "ok", timestamp: "2026-12-21T09:31:00.000Z" }],
    event_files: [{ agent_id: "agent-1", tool_id: "t1", file_id: 1, kind: "read" }],
    spans: [{ agent_id: "agent-1", tool_id: "t1", fragment: 1, file_id: 1, lo: 1, hi: 10, confidence: "observed" }],
    issues: [{ ordinal: 1, code: "transcript-gap", phase: "actual", dim: "bugs", k: 1, agent_id: "agent-1", count: 1 }],
  };
}
const EXPECTED = { runs: 1, files: 2, dimensions: 1, decisions: 2, shards: 1, assignments: 2, agents: 1, events: 1, event_files: 1, spans: 1, issues: 1 };
const stage = (e, runId) => stagePackage(HOME, { kind: "run", name: `run-${e}`, projectKey: KEY, scope: ".", facts: batch(e, runId) });
const pendingNames = () => listPackages(HOME).pending.map((p) => p.name);
const counts = (e, db) => {
  const out = psql(["runs", ...CHILD_TABLES].map((t) => `SELECT '${t}', count(*) FROM evidence.${t} WHERE e = '${e}'`).join(" UNION ALL "), db);
  return Object.fromEntries(out.split("\n").map((l) => l.split("|")).map(([t, n]) => [t, Number(n)]));
};
/**
 * Every table's row count and an md5 over its rows in a stable order, so two databases compare by content, not by size alone. `without`: columns left out
 * of the hashed rows, for a comparison with a version that did not have them.
 */
const fingerprint = (db, { schema = "evidence", where = "", without = [] } = {}) =>
  Object.fromEntries(
    ["runs", ...CHILD_TABLES, "rounds"].map((t) => [
      t,
      psql(`SELECT count(*) || ':' || coalesce(md5(string_agg(v, '|' ORDER BY v)), '-') FROM (SELECT ${without.length ? `(to_jsonb(r) - ARRAY[${without.map((c) => `'${c}'`)}])::text` : "r::text"} AS v FROM ${schema}.${t} r ${where}) x`, db),
    ]),
  );
/** A schema's tables, comma-separated. */
const tablesIn = (schema, db) => psql(`SELECT coalesce(string_agg(table_name, ',' ORDER BY table_name), '') FROM information_schema.tables WHERE table_schema = '${schema}'`, db);
const guard = (db) => ({ tables: tablesIn("public", db), rows: psql("SELECT version FROM public.schema_version", db) });
const GUARD = { tables: "schema_version", rows: "2" };
// The ingester shares its pool, and so its application_name, with the schema checks, whose transactions last milliseconds. Only an ingest held open by the
// delay seam stays idle in one for seconds (state_change stays at its last statement), so the age is what singles it out. Returns its backend pids.
const heldIngests = () =>
  psql(
    "SELECT pid FROM pg_stat_activity WHERE application_name = 'audit-manager' AND state = 'idle in transaction' AND state_change < now() - interval '2 seconds'",
  )
    .split("\n")
    .filter(Boolean);
/** True while the backend is connected, whatever its state. */
const connected = (pid) => psql(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${Number(pid)}`) !== "0";
const serverLogs = () => compose(["logs", "--no-color", "server"]);
const expectEq = (label, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`ok - ${label}`);
};

/**
 * In the server container: `servers` DbServices, each with its own pool and both of the server's subsystems, started together against `database`, as
 * that many server processes would be.
 */
async function bringUpServers({ database, servers }) {
  // Its own AM_HOME, so nothing here can read or rename the smoke home's settings.json.
  process.env.AM_HOME = require("node:fs").mkdtempSync("/tmp/am-home-");
  const { DbService } = require("/app/dist/server/src/db/db.service");
  const { evidenceSubsystem, loadContract } = require("/app/dist/server/src/coverage/evidence-db");
  const { boardSubsystem } = require("/app/dist/server/src/settings/board-db");
  const contract = await loadContract();
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const env = { AM_PG_URL: `postgres://audit_manager@db:5432/${database}` };
  const services = Array.from({ length: servers }, () => {
    const db = new DbService({ env, log });
    db.register(evidenceSubsystem(contract));
    db.register(boardSubsystem());
    return db;
  });
  for (const db of services) db.onApplicationBootstrap();
  // Each call joins the pass bootstrap just started.
  const statuses = await Promise.all(services.flatMap((db) => db.names().map((name) => db.check(name))));
  for (const db of services) await db.onApplicationShutdown();
  console.log(JSON.stringify({ statuses, logs: logs.sort() }));
}

/** In the server container: toy subsystems in `database`, one whose second migration fails and one whose connection is cut mid-migration. */
async function migrationFailures({ database }) {
  const { DbService } = require("/app/dist/server/src/db/db.service");
  const { Pool } = require("/app/node_modules/pg");
  const url = `postgres://audit_manager@db:5432/${database}`;
  const probe = new Pool({ connectionString: url });
  const rows = async (text) => (await probe.query(text)).rows;
  const run = async (subsystem, during) => {
    const logs = [];
    const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
    const db = new DbService({ env: { AM_PG_URL: url }, log, intervalMs: 3_600_000 });
    db.register(subsystem);
    db.onApplicationBootstrap();
    const checked = db.check(subsystem.name);
    await during?.();
    const status = await checked;
    await db.onApplicationShutdown();
    return { status, logs };
  };
  const column = ["text", "text", true];
  const toy = (version, migrations) => ({ name: "toy", version, migrations, expectedColumns: () => ({ schema_version: [["version", "integer", false]], kept: [column] }) });
  const first = ["CREATE TABLE toy.schema_version (version integer NOT NULL)", "CREATE TABLE toy.kept (text text)"];
  const created = await run(toy(1, [first]));
  const failed = await run(toy(2, [first, ["CREATE TABLE toy.extra (id integer)", "SELECT no_such_column"]]));
  const afterFailure = {
    version: (await rows("SELECT version FROM toy.schema_version")).map((r) => r.version),
    tables: (await rows("SELECT table_name FROM information_schema.tables WHERE table_schema = 'toy' ORDER BY 1")).map((r) => r.table_name),
  };
  let terminated = false;
  const cut = await run(
    { name: "cut", version: 1, migrations: [["CREATE TABLE cut.schema_version (version integer NOT NULL)", "SELECT pg_sleep(30)"]], expectedColumns: () => ({}) },
    async () => {
      for (let i = 0; i < 100 && !terminated; i++) {
        await new Promise((r) => setTimeout(r, 100));
        terminated = (await rows("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(30)' AND state = 'active'")).length === 1;
      }
    },
  );
  const cutSchemas = (await rows("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'cut'")).length;
  await probe.end();
  console.log(JSON.stringify({ created, failed, afterFailure, terminated, cut, cutSchemas }));
}

/** DbService's log line for a subsystem that turned ready. */
const readyLine = (name, outcome) => `${name} database is ready (${outcome})`;

async function main() {
  const A = randomUUID();
  const C = randomUUID();
  const HALF = randomUUID();

  // A free host port, so the smoke never collides with a running board on 4323.
  env.AM_API_PORT = String(await freePort());
  console.log(`# project ${PROJECT}, home ${HOME}, API port ${env.AM_API_PORT}`);
  // 0. The board is stopped: the real skill publishes a whole deep run (one shard lost to a limit), and its package waits in pending/.
  const M = await buildMissingShardScenario(HOME);
  expectEq("the skill's run waits in pending/ while the board is stopped", pendingNames(), [`run-${M.evidenceId}`]);
  const mFacts = JSON.parse(fs.readFileSync(path.join(HOME, "coverage", "pending", `run-${M.evidenceId}`, "facts.json"), "utf8"));

  // A settings.json from before the database: the server imports it once, then renames it.
  const settingsFile = path.join(HOME, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ staleDays: 30 }), { mode: 0o600 });

  register(A, C);

  compose(["build", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  compose(["up", "-d", "db"], { stdio: ["ignore", "inherit", "inherit"] });
  // Over TCP: the image's first-run init serves on the socket only, and restarts afterwards.
  await waitFor("the database to accept connections", () => inDb("pg_isready", "-h", "127.0.0.1", "-U", "audit_manager", "-d", "audit_manager").includes("accepting"));

  // A version 1 evidence database, restored as a user would into the still empty audit_manager, for the server to adopt.
  const V1 = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "evidence-v1", "v1.json"), "utf8"));
  const V1_E = V1.batch.runs[0].e;
  inDb("createdb", "-U", "audit_manager", "am_v1");
  psqlWrite("am_v1", [...V1.statements, ...V1.rows].map((statement) => `${statement};`).join("\n"));
  const newer = ["pair_dim", "pair_k", "pair_accepted", "removed_at", "unregistered_since"];
  const v1Rows = fingerprint("am_v1", { schema: "public", without: newer });
  expectEq("the version 1 database holds its run and child rows", [v1Rows.runs.split(":")[0], Object.values(v1Rows).every((v) => !v.startsWith("0:"))], ["1", true]);
  inDb("pg_dump", "-U", "audit_manager", "-d", "am_v1", "-Fc", "-f", "/tmp/am-v1.dump");
  inDb("pg_restore", "-U", "audit_manager", "-d", "audit_manager", "--exit-on-error", "/tmp/am-v1.dump");

  compose(["up", "-d", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  await waitFor("the ingester to apply the skill's run on start", () => !pendingNames().includes(`run-${M.evidenceId}`) && counts(M.evidenceId).runs === 1);
  expectEq("the version 1 run and every child row moved into evidence unchanged", fingerprint("audit_manager", { where: `WHERE e = '${V1_E}'`, without: newer }), v1Rows);
  expectEq("evidence is at version 7", psql("SELECT version FROM evidence.schema_version"), "7");
  expectEq("public holds only the guard", guard("audit_manager"), GUARD);

  const api = `http://127.0.0.1:${env.AM_API_PORT}/api/settings`;
  const getSettings = async () => {
    const res = await fetch(api);
    return { status: res.status, source: res.headers.get("x-settings-source"), staleDays: (await res.json()).staleDays };
  };
  await waitFor("the API to serve the stored settings", async () => (await getSettings()).source === "database");
  expectEq("the API answers the imported settings from the database", await getSettings(), { status: 200, source: "database", staleDays: 30 });
  await waitFor("settings.json to be renamed", () => !fs.existsSync(settingsFile), 30_000);
  expectEq("settings.json is settings.json.imported on the host", [fs.existsSync(settingsFile), JSON.parse(fs.readFileSync(`${settingsFile}.imported`, "utf8"))], [false, { staleDays: 30 }]);

  // Two servers starting together on a fresh database, then toy subsystems that fail, each in a database of its own.
  inDb("createdb", "-U", "audit_manager", "am_pair");
  const pair = inServer(bringUpServers, { database: "am_pair", servers: 2 });
  expectEq("both servers find both subsystems ready", pair.statuses, ["ready", "ready", "ready", "ready"]);
  expectEq("one server created each schema, the other found it ready", pair.logs,
    [readyLine("board", "created"), readyLine("board", "ready"), readyLine("evidence", "created"), readyLine("evidence", "ready")]);
  expectEq("one version row per schema and one settings row",
    psql("SELECT (SELECT count(*) FROM evidence.schema_version), (SELECT count(*) FROM board.schema_version), (SELECT count(*) FROM board.settings)", "am_pair"), "1|1|1");

  inDb("createdb", "-U", "audit_manager", "am_toy");
  const toy = inServer(migrationFailures, { database: "am_toy" });
  expectEq("the toy subsystem starts at version 1", toy.created.status, "ready");
  expectEq("a failing migration statement is unsupported-schema, the step named", [toy.failed.status, toy.failed.logs],
    ["unsupported-schema", ['toy database: unsupported-schema: toy migration 2 failed: column "no_such_column" does not exist; nothing was changed']]);
  expectEq("the failed migration is rolled back whole", toy.afterFailure, { version: [1], tables: ["kept", "schema_version"] });
  expectEq("the migrating connection was terminated", toy.terminated, true);
  expectEq("a connection cut during a migration is unavailable, not unsupported-schema",
    [toy.cut.status, toy.cut.logs.length, toy.cut.logs[0]?.startsWith("cut database is unavailable, will retry: "), toy.cut.logs.join().includes("unsupported-schema")],
    ["unavailable", 1, true, false]);
  expectEq("nothing of the cut migration remains", toy.cutSchemas, 0);

  expectEq("the skill's run stored with every child row of its package", counts(M.evidenceId),
    Object.fromEntries(["runs", ...CHILD_TABLES].map((t) => [t, (mFacts[t] ?? []).length])));
  expectEq("the lost shard is stored as dispatched with its missing-evidence issue",
    psql(`SELECT s.status || '|' || i.code FROM evidence.shards s JOIN evidence.issues i ON i.e = s.e AND i.dim = s.dim WHERE s.e = '${M.evidenceId}' AND s.phase = 'actual' AND s.dim = 'security'`),
    "dispatched|evidence_missing");

  // 1. One package through the whole path.
  expectEq("A staged with the real stagePackage", stage(A, RUN_A), "staged");
  await waitFor("the ingester to apply A", () => !pendingNames().includes(`run-${A}`) && counts(A).runs === 1);
  expectEq("A stored exactly once with every child row", counts(A), EXPECTED);

  const rows = `http://127.0.0.1:${env.AM_API_PORT}/api/rows/${createHash("sha256").update(REPO).digest("hex").slice(0, 12)}/coverage`;
  const ofA = await readCoverage(`${rows}/${RUN_A}`);
  expectEq("the API reads A whole", [ofA.one.files, ofA.one.calls, ofA.one.runs, ofA.list.listed], [2, 1, 1, 2]);

  // 2. Half-staged packages: an unfinished .staging-* directory, and a final-named one whose manifest never arrived.
  const pending = path.join(HOME, "coverage", "pending");
  fs.mkdirSync(path.join(pending, ".staging-smoke"), { mode: 0o700 });
  fs.writeFileSync(path.join(pending, ".staging-smoke", "facts.json"), JSON.stringify(batch(HALF)), { mode: 0o600 });
  fs.mkdirSync(path.join(pending, `run-${HALF}`), { mode: 0o700 });
  fs.writeFileSync(path.join(pending, `run-${HALF}`, "facts.json"), JSON.stringify(batch(HALF)), { mode: 0o600 });
  // The ingester leaves a manifest-less package alone only for INCOMPLETE_GRACE_MS (10 min from the directory's mtime), and steps 3 and 4 may wait up
  // to 300 s each, so keep the mtime fresh while they run: a slow Docker run must not reject it for a reason unrelated to exactly-once ingest.
  const keepFresh = setInterval(() => {
    const now = new Date();
    try {
      fs.utimesSync(path.join(pending, `run-${HALF}`), now, now);
    } catch {
      // already moved: step 5's assertions report it
    }
  }, 30_000);
  keepFresh.unref();

  // 3. Kill the server while it holds C's transaction open (the delay seam sleeps after the inserts, before COMMIT).
  env.AM_SMOKE_DELAY_MS = String(DELAY_MS);
  compose(["up", "-d", "--force-recreate", "--no-deps", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  await waitFor("the API to be back", async () => (await readCoverage(`${rows}/${RUN_A}`)).one.status === ofA.one.status);
  const absent = await readCoverage(`${rows}/${RUN_C}`);
  const stopWatching = watch(`${rows}/${RUN_C}`);
  expectEq("C staged", stage(C, RUN_C), "staged");
  let held = [];
  await waitFor("the ingester to hold C's transaction open", () => (held = heldIngests()).length === 1);
  const during = await readCoverage(`${rows}/${RUN_C}`);
  expectEq("while C's transaction is held, the API has C pending and no number of it", [during.one.status, during.one.calls ?? 0, during.list.listed], ["pending", 0, 0]);
  // With its anchor not stored, the range over both has nothing to compare against and gives no totals at all.
  expectEq("nor has the range over both runs any total", during.both, { status: "pending" });
  compose(["kill", "server"]);
  await waitFor("the killed connection to end", () => !connected(held[0]), 60_000);
  expectEq("C has no rows after the kill mid-transaction", counts(C), Object.fromEntries(Object.keys(EXPECTED).map((t) => [t, 0])));
  expectEq("C still pending after the kill", pendingNames().includes(`run-${C}`), true);

  // 4. Restart without the delay: C is applied once.
  env.AM_SMOKE_DELAY_MS = "0";
  compose(["up", "-d", "--force-recreate", "--no-deps", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  await waitFor("the restarted ingester to apply C", () => !pendingNames().includes(`run-${C}`) && counts(C).runs === 1);
  expectEq("C stored exactly once with every child row", counts(C), EXPECTED);
  expectEq("A still stored exactly once", counts(A), EXPECTED);

  await waitFor("the API to read C", async () => (await readCoverage(`${rows}/${RUN_C}`)).list.listed > 0);
  const whole = await readCoverage(`${rows}/${RUN_C}`);
  await sleep(500);
  const seen = await stopWatching();
  expectEq("the API then reads C whole, and both runs together", [whole.one.files, whole.one.calls, whole.both.runs, whole.both.calls], [2, 1, 2, 2]);
  // In the order the poller may see them: before the package, waiting in the queue, stored.
  // Each route apart: one poll asks the three in turn, and a commit may fall between them. A refusal holds no number at all.
  for (const route of ["one", "both", "list"]) {
    const states = [absent, during, whole].map((a) => JSON.stringify(a[route]));
    const all = seen.map((line) => JSON.parse(line)[route]);
    // A server that is down or busy is no answer about the run; any other failure is a fault.
    expectEq(`${route}: nothing but 200 and 503 came back`, all.filter((a) => a.http !== undefined && a.http !== 503), []);
    const answers = all.filter((a) => a.http === undefined).map((a) => JSON.stringify(a));
    expectEq(`${route}: every answer across the ingest and the kill was one of the three whole states`, answers.filter((a) => !states.includes(a)), []);
    const order = answers.map((a) => states.indexOf(a));
    expectEq(`${route}: and they only ever moved forward`, order, [...order].sort((a, b) => a - b));
    expectEq(`${route}: the run was seen waiting and then whole (${answers.length} answers)`, [order.includes(1), order.includes(2)], [true, true]);
  }

  // 5. The half-staged packages are untouched on disk and absent from the database.
  clearInterval(keepFresh);
  expectEq("half-staged .staging-* still on disk", fs.readdirSync(path.join(pending, ".staging-smoke")), ["facts.json"]);
  expectEq("final-named package without a manifest still on disk", fs.readdirSync(path.join(pending, `run-${HALF}`)), ["facts.json"]);
  expectEq("half-staged run absent from the database", counts(HALF).runs, 0);
  expectEq("nothing rejected", listPackages(HOME).rejected, []);
  expectEq("the host's view holds only the half-staged package", pendingNames(), [`run-${HALF}`]);

  // 6. An identical restage of A: staged once (a second call sees it pending, unchanged), then a no-op for the ingester, which removes it.
  expectEq("A restaged", stage(A, RUN_A), "staged");
  expectEq("A restaged again while pending is unchanged", stage(A, RUN_A), "unchanged");
  await waitFor("the ingester to take the restaged A", () => !pendingNames().includes(`run-${A}`));
  await waitFor("the ingester to log A unchanged", () => serverLogs().includes(`evidence package run-${A} unchanged`), 30_000);
  expectEq("A still stored exactly once after the restage", counts(A), EXPECTED);
  expectEq("exactly four runs in the database, the adopted one included", psql("SELECT count(*) FROM evidence.runs"), "4");

  // 7. pg_dump / pg_restore round trip into a second database in the same throwaway container.
  const before = fingerprint("audit_manager");
  inDb("pg_dump", "-U", "audit_manager", "-d", "audit_manager", "-Fc", "-f", "/tmp/am-smoke.dump");
  inDb("createdb", "-U", "audit_manager", "am_restore_check");
  inDb("pg_restore", "-U", "audit_manager", "-d", "am_restore_check", "--exit-on-error", "/tmp/am-smoke.dump");
  expectEq("pg_restore brings back every table's rows unchanged", fingerprint("am_restore_check"), before);
  expectEq("the restored copy holds the skill's run whole", counts(M.evidenceId, "am_restore_check"), counts(M.evidenceId));

  // 8. The evidence schema alone, into an empty database: the server recreates the guard the dump does not hold.
  inDb("pg_dump", "-U", "audit_manager", "-d", "audit_manager", "-n", "evidence", "-Fc", "-f", "/tmp/am-evidence.dump");
  inDb("createdb", "-U", "audit_manager", "am_evidence_only");
  inDb("pg_restore", "-U", "audit_manager", "-d", "am_evidence_only", "--exit-on-error", "/tmp/am-evidence.dump");
  expectEq("the evidence dump restores no guard", tablesIn("public", "am_evidence_only"), "");
  const alone = inServer(bringUpServers, { database: "am_evidence_only", servers: 1 });
  expectEq("the restored evidence schema comes up ready", [alone.statuses, alone.logs], [["ready", "ready"], [readyLine("board", "created"), readyLine("evidence", "ready")]]);
  expectEq("the guard is back at 2", guard("am_evidence_only"), GUARD);
  expectEq("the evidence rows are unchanged", fingerprint("am_evidence_only"), before);

  // 9. Last, as it leaves evidence unusable: the version 1 dump restored over the running board's database.
  // In one transaction, so no tick can recreate the guard between the drop of public.schema_version and the dump's own.
  inDb("pg_restore", "-U", "audit_manager", "-d", "audit_manager", "--clean", "--if-exists", "--single-transaction", "/tmp/am-v1.dump");
  await waitFor("evidence to be refused within two ticks", () =>
    serverLogs().includes("evidence database: unsupported-schema: public holds pre-foundation tables"), 15_000);
  console.log("ok - the running board refuses the restored version 1 tables within two ticks");
  // One more check interval, so board's own check of that tick has ended before its status is read.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  const put = await fetch(api, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ staleDays: 60 }) });
  expectEq("the settings still save beside the refused evidence", [put.status, (await put.json()).staleDays], [200, 60]);
  expectEq("the board schema is untouched", serverLogs().includes("board database: unsupported-schema"), false);
}

let cleaned = false;
/** The poller first, then the project; synchronous throughout, so that a signal handler can run it and exit. False when the project could not be removed. */
function cleanup() {
  if (cleaned) return true;
  cleaned = true;
  poller?.kill("SIGKILL");
  const down = spawnSync("docker", ["compose", "-p", PROJECT, "-f", path.join(ROOT, "docker-compose.yml"), "-f", OVERRIDE, "down", "-v", "--remove-orphans", "--rmi", "local"], {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  if (down.status !== 0) console.error(`teardown failed: remove project ${PROJECT} by hand`);
  fs.rmSync(TMP, { recursive: true, force: true });
  return down.status === 0;
}

let code = 0;
try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  console.error("docker is not available");
  process.exit(3);
}
// A signal during a Compose call is handled when the call returns.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanup();
    process.exit(1);
  });
}
try {
  await main();
  console.log("# pass");
} catch (err) {
  code = 1;
  console.error(`not ok - ${err.message}`);
  try {
    console.error(serverLogs().split("\n").slice(-40).join("\n"));
  } catch {}
} finally {
  if (!cleanup()) code ||= 1;
}
process.exit(code);
