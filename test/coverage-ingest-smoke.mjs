#!/usr/bin/env node
// End-to-end smoke of the evidence queue across the real Docker Desktop mount: the host stages packages with skills/audit/evidence-package.mjs, the
// server container's ingester applies them to the `db` service, and a server killed mid-transaction leaves no partial run. Run by hand, never by CI:
//
//   node test/coverage-ingest-smoke.mjs
//
// It runs its own Compose project (am-smoke-<random>, so its own containers and volumes, the db volume included) against a fresh temporary AM_HOME
// and projects root, starts only `db` and `server`, and tears the project and its volumes down at the end, pass or fail. Every Compose call passes the
// temporary AM_HOME, so the real home is never touched. Exit 0 passes, 1 fails (a partial or double run included), 3 means Docker is not available.
//
// Before the stack starts, the real skill publishes Checkpoint A's missing-shard run into that home (the board is stopped, so its package waits); once
// the server is up it must be ingested whole. At the end a `pg_dump` of the database is restored into a second database in the same container and
// every table's rows must come back identical.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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

const KEY = projectKey("/repos/smoke", ".");
function batch(e) {
  return {
    runs: [{ e, run_id: "2026-12-21-1", scope: ".", commit_sha: "abc123", dirty: false, git_mode: "git", captured_at: "2026-12-21T09:30:00.000Z" }],
    files: [{ file_id: 1, path: "src/a.js", lines: 10 }, { file_id: 2, path: "src/b.js", lines: 20 }],
    dimensions: [{ phase: "actual", dim: "bugs", mode: "full", sample_fraction: 1, tests_override: null }],
    decisions: [{ phase: "actual", dim: "bugs", file_id: 1, bucket: "read", expected_disposition: "read", ledger_lines: 10 }],
    shards: [{ phase: "actual", dim: "bugs", k: 1, dispatch_bytes: 100 }],
    assignments: [{ phase: "actual", dim: "bugs", k: 1, file_id: 1, position: 1 }, { phase: "actual", dim: "bugs", k: 1, file_id: 2, position: 2 }],
    agents: [{ agent_id: "agent-1", role: "auditor", dim: "bugs", k: 1, attempt: 1, accepted: true, input_tokens: 1000 }],
    events: [{ agent_id: "agent-1", tool_id: "t1", ordinal: 1, tool_kind: "Read", outcome: "ok", timestamp: "2026-12-21T09:31:00.000Z" }],
    event_files: [{ agent_id: "agent-1", tool_id: "t1", file_id: 1, kind: "read" }],
    spans: [{ agent_id: "agent-1", tool_id: "t1", fragment: 1, file_id: 1, lo: 1, hi: 10, confidence: "observed" }],
    issues: [{ ordinal: 1, code: "transcript-gap", phase: "actual", dim: "bugs", k: 1, agent_id: "agent-1", count: 1 }],
  };
}
const EXPECTED = { runs: 1, files: 2, dimensions: 1, decisions: 1, shards: 1, assignments: 2, agents: 1, events: 1, event_files: 1, spans: 1, issues: 1 };
const stage = (e) => stagePackage(HOME, { kind: "run", name: `run-${e}`, projectKey: KEY, scope: ".", facts: batch(e) });
const pendingNames = () => listPackages(HOME).pending.map((p) => p.name);
const counts = (e, db) => {
  const out = psql(["runs", ...CHILD_TABLES].map((t) => `SELECT '${t}', count(*) FROM ${t} WHERE e = '${e}'`).join(" UNION ALL "), db);
  return Object.fromEntries(out.split("\n").map((l) => l.split("|")).map(([t, n]) => [t, Number(n)]));
};
/** Every table's row count and an md5 over its rows in a stable order, so two databases compare by content, not by size alone. */
const fingerprint = (db) =>
  Object.fromEntries(
    ["runs", ...CHILD_TABLES].map((t) => [t, psql(`SELECT count(*) || ':' || coalesce(md5(string_agg(r::text, '|' ORDER BY r::text)), '-') FROM ${t} r`, db)]),
  );
const ingesterInTransaction = () =>
  psql("SELECT count(*) FROM pg_stat_activity WHERE application_name = 'audit-manager-ingest' AND state = 'idle in transaction'") === "1";
const serverLogs = () => compose(["logs", "--no-color", "server"]);
const expectEq = (label, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`ok - ${label}`);
};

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

  compose(["build", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  compose(["up", "-d", "db", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  await waitFor("the ingester to apply the skill's run on start", () => !pendingNames().includes(`run-${M.evidenceId}`) && counts(M.evidenceId).runs === 1);
  expectEq("the skill's run stored with every child row of its package", counts(M.evidenceId),
    Object.fromEntries(["runs", ...CHILD_TABLES].map((t) => [t, (mFacts[t] ?? []).length])));
  expectEq("the lost shard is stored as dispatched with its missing-evidence issue",
    psql(`SELECT s.status || '|' || i.code FROM shards s JOIN issues i ON i.e = s.e AND i.dim = s.dim WHERE s.e = '${M.evidenceId}' AND s.phase = 'actual' AND s.dim = 'security'`),
    "dispatched|evidence_missing");

  // 1. One package through the whole path.
  expectEq("A staged with the real stagePackage", stage(A), "staged");
  await waitFor("the ingester to apply A", () => !pendingNames().includes(`run-${A}`) && counts(A).runs === 1);
  expectEq("A stored exactly once with every child row", counts(A), EXPECTED);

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
  expectEq("C staged", stage(C), "staged");
  await waitFor("the ingester to hold C's transaction open", ingesterInTransaction);
  compose(["kill", "server"]);
  await waitFor("the killed connection to end", () => !ingesterInTransaction(), 60_000);
  expectEq("C has no rows after the kill mid-transaction", counts(C), Object.fromEntries(Object.keys(EXPECTED).map((t) => [t, 0])));
  expectEq("C still pending after the kill", pendingNames().includes(`run-${C}`), true);

  // 4. Restart without the delay: C is applied once.
  env.AM_SMOKE_DELAY_MS = "0";
  compose(["up", "-d", "--force-recreate", "--no-deps", "server"], { stdio: ["ignore", "inherit", "inherit"] });
  await waitFor("the restarted ingester to apply C", () => !pendingNames().includes(`run-${C}`) && counts(C).runs === 1);
  expectEq("C stored exactly once with every child row", counts(C), EXPECTED);
  expectEq("A still stored exactly once", counts(A), EXPECTED);

  // 5. The half-staged packages are untouched on disk and absent from the database.
  clearInterval(keepFresh);
  expectEq("half-staged .staging-* still on disk", fs.readdirSync(path.join(pending, ".staging-smoke")), ["facts.json"]);
  expectEq("final-named package without a manifest still on disk", fs.readdirSync(path.join(pending, `run-${HALF}`)), ["facts.json"]);
  expectEq("half-staged run absent from the database", counts(HALF).runs, 0);
  expectEq("nothing rejected", listPackages(HOME).rejected, []);
  expectEq("the host's view holds only the half-staged package", pendingNames(), [`run-${HALF}`]);

  // 6. An identical restage of A: staged once (a second call sees it pending, unchanged), then a no-op for the ingester, which removes it.
  expectEq("A restaged", stage(A), "staged");
  expectEq("A restaged again while pending is unchanged", stage(A), "unchanged");
  await waitFor("the ingester to take the restaged A", () => !pendingNames().includes(`run-${A}`));
  await waitFor("the ingester to log A unchanged", () => serverLogs().includes(`evidence package run-${A} unchanged`), 30_000);
  expectEq("A still stored exactly once after the restage", counts(A), EXPECTED);
  expectEq("exactly three runs in the database", psql("SELECT count(*) FROM runs"), "3");

  // 7. pg_dump / pg_restore round trip into a second database in the same throwaway container.
  const before = fingerprint("audit_manager");
  inDb("pg_dump", "-U", "audit_manager", "-d", "audit_manager", "-Fc", "-f", "/tmp/am-smoke.dump");
  inDb("createdb", "-U", "audit_manager", "am_restore_check");
  inDb("pg_restore", "-U", "audit_manager", "-d", "am_restore_check", "--exit-on-error", "/tmp/am-smoke.dump");
  expectEq("pg_restore brings back every table's rows unchanged", fingerprint("am_restore_check"), before);
  expectEq("the restored copy holds the skill's run whole", counts(M.evidenceId, "am_restore_check"), counts(M.evidenceId));
}

let code = 0;
try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  console.error("docker is not available");
  process.exit(3);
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
  const down = spawnSync("docker", ["compose", "-p", PROJECT, "-f", path.join(ROOT, "docker-compose.yml"), "-f", OVERRIDE, "down", "-v", "--remove-orphans"], {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  if (down.status !== 0) {
    console.error(`teardown failed: remove project ${PROJECT} by hand`);
    code ||= 1;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}
process.exit(code);
