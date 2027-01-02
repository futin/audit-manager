#!/usr/bin/env node
// The read-only coverage API at scale on real PostgreSQL. Run by hand, never by CI:
//
//   node test/coverage-benchmark.mjs
//
// It builds the server and runs its own Compose project (am-bench-<random>: own containers, volumes and image) over a temporary AM_HOME and projects root.
// Thirty runs of one repo are inserted straight into the database with COPY, each with 1,001 files (one of 100,000 lines), 10,000 events, event_files and
// spans. Two phases, so that it fits beside other projects on a small Docker VM:
//
//   1. Timings. Only `db` runs in Docker (capped at 768 MiB), published on a free loopback port by this script's own override file. The COMPILED server
//      (`node dist/server/src/main.js`, so the coverage worker pool is the real one) runs on the host with 512 MiB of old space in each of its isolates (the
//      main one and two workers each get the flag); its RSS is sampled and the run fails above 1.6 GB. Every query crosses Docker's port forwarding, so the
//      timings err on the slow side; the printed round trip says by how much for one statement.
//   2. The proofs that need the image (`/file/source` through the read-only mount, the image's git), with the server in a container capped at 512 MiB,
//      after the host server has stopped. They read no evidence rows.
//
// Before each phase it refuses to start unless the Docker VM has the sum of that phase's limits plus 512 MiB available. While it runs, a container of its
// own reports the VM's available memory every second; the script tears its own project down when that falls under 300 MiB, and fails if the reports end.
// It cannot look while it is blocked in a synchronous call (the server build, the VACUUM ANALYZE, the EXPLAIN children, `down`): what was reported
// meanwhile is acted on when the call returns. The image build and `up` do not block it, and a teardown stops them before `down`. It touches no other
// project, and fails if any other container was started, stopped or restarted meanwhile.
//
// Current coverage is timed on the same history: of the ten newest audits it keeps as many as the row limit allows, which is its largest window. It answers
// an unchanged window from memory, so a revision is raised before each sample that is to read it.
//
// It prints the environment, the timings of 20 warm samples per request (the whole body read), the refusal of a range over the row limit, two reads at
// once at the limit, the event loop's delay, memory, sizes and the query plans of the slowest request, then proves the refusals on real PostgreSQL:
// statement timeout, the read gate under 20 parallel requests, numbers for bigint columns and every state of `/file/source`. Everything is torn down at the
// end. Exit 0 passes, 1 means a missed target or a failed proof, 2 means too little memory to start, 3 means Docker is not available.
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listPackages, projectKey, stagePackage } from "../skills/audit/evidence-package.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = `am-bench-${randomBytes(4).toString("hex")}`;
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-bench-")));
const HOME = path.join(TMP, "home");
const PROJECTS = path.join(TMP, "projects");
const OVERRIDE = path.join(TMP, "compose.override.yml");

const RUNS = 30;
const FILES = 1000;
const BIG = FILES + 1;
const BIG_LINES = 100_000;
const EVENTS = 10_000;
const DIMS = ["architecture", "tests", "docs", "bugs", "security"];
const SHARDS = 4;
const SAMPLES = 20;
// The p95 targets: the summaries, and the first page of one file's detail (`/file`). The list routes and the refusals are timed and printed only.
const TARGET_SUMMARY_MS = 2_000;
const TARGET_FILE_MS = 500;
// The gate is proved on ranges of this many runs, or the most the row limit allows when that is fewer.
const GATE_RUNS = 5;
const MAX_RSS = 1.6e9;
const HOST_HEAP_MB = 512;
const DB_MB = 768;
const SERVER_MB = 512;
const RESERVE_MB = 512;
const WATCHDOG_MB = 300;
// Already on this machine for the client image's build; it only ever reads /proc/meminfo here.
const PROBE_IMAGE = "node:22-alpine";

// ---- Compose --------------------------------------------------------------------------------------------------------------------------------------

fs.mkdirSync(HOME, { mode: 0o700 });
fs.mkdirSync(PROJECTS);
const env = { ...process.env, AM_HOME: HOME, AM_PROJECTS_ROOT: PROJECTS, AM_PG_PASSWORD: randomBytes(12).toString("hex") };
const composeArgs = (args) => ["compose", "-p", PROJECT, "-f", path.join(ROOT, "docker-compose.yml"), "-f", OVERRIDE, ...args];
/** `db` published for the host server, and the compiled entry instead of the watch mode for the image proofs; the base compose file stays as it is. */
const override = (dbPort) =>
  fs.writeFileSync(
    OVERRIDE,
    `services:
  db:
    mem_limit: ${DB_MB}m
    memswap_limit: ${DB_MB}m
    ports: ["127.0.0.1:${dbPort}:5432"]
  server:
    command: ["node", "--max-old-space-size=384", "dist/server/src/main.js"]
    mem_limit: ${SERVER_MB}m
    memswap_limit: ${SERVER_MB}m
`,
  );
const compose = (args, opts = {}) =>
  execFileSync("docker", composeArgs(args), { cwd: ROOT, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...opts });
const PSQL = ["exec", "-T", "db", "psql", "-U", "audit_manager", "-d", "audit_manager", "-v", "ON_ERROR_STOP=1", "-At"];
const psql = (query) => compose([...PSQL, "-c", query]).trim();
const serverLogs = () => compose(["logs", "--no-color", "server"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, check, timeoutMs = 120_000, everyMs = 500) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    let ok = false;
    try {
      ok = await check();
    } catch {}
    if (ok) return;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

// ---- the machine ----------------------------------------------------------------------------------------------------------------------------------

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const probeArgs = (name, script) => ["run", "--rm", "--name", `${PROJECT}-${name}`, "--memory", "32m", PROBE_IMAGE, "sh", "-c", script];
const availableMb = () => Number(docker(...probeArgs("probe", "cat /proc/meminfo")).match(/MemAvailable:\s+(\d+) kB/)[1]) / 1024;

class TooLittleMemory extends Error {}
function precheck(phase, limitsMb) {
  const free = availableMb();
  const needed = limitsMb + RESERVE_MB;
  console.log(`# memory before ${phase}: ${free.toFixed(0)} MiB available in the VM, ${needed} MiB needed (${limitsMb} of limits + ${RESERVE_MB})`);
  if (free < needed) throw new TooLittleMemory(`${phase}: ${free.toFixed(0)} MiB available, ${needed} MiB needed; nothing was started`);
}

/** Every container that is not this run's, with what would change had it been started, stopped or restarted. */
const others = () =>
  docker("ps", "-a", "-q")
    .split("\n")
    .filter(Boolean)
    .map((id) => docker("inspect", id, "--format", "{{.Name}} {{.State.Status}} {{.State.StartedAt}}").slice(1))
    .filter((line) => !line.startsWith(PROJECT))
    .sort();

let watcher = null;
let lowest = Infinity;
/** One small container of our own that prints the VM's available memory every second. */
function watchMemory() {
  watcher = spawn("docker", probeArgs("watch", "while true; do grep MemAvailable /proc/meminfo; sleep 1; done"), { stdio: ["ignore", "pipe", "ignore"] });
  watcher.stdout.setEncoding("utf8").on("data", (d) => {
    for (const [, kb] of String(d).matchAll(/MemAvailable:\s+(\d+)/g)) {
      lowest = Math.min(lowest, kb / 1024);
      if (kb / 1024 >= WATCHDOG_MB) continue;
      abort(`the VM has ${(kb / 1024).toFixed(0)} MiB available`);
    }
  });
  watcher.on("close", (code, signal) => torn || abort(`the memory watcher ended (code ${code}, signal ${signal})`));
}

/** Ends the run from outside `main`: its project is torn down first. */
async function abort(why) {
  console.error(`not ok - ${why}: stopping this run's project`);
  await teardown();
  process.exit(1);
}

let server = null;
let serverOutput = "";
let serverDied = null;
let peakRss = 0;
let sampler = null;
/** The compiled server as a child process, its RSS sampled ten times a second. */
async function startHostServer(dbPort) {
  server = spawn(process.execPath, [`--max-old-space-size=${HOST_HEAP_MB}`, "dist/server/src/main.js"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, HOME, AM_HOME: HOME, AM_PROJECTS_ROOT: PROJECTS, PORT: env.AM_API_PORT, HOST: "127.0.0.1", AM_AGENTS_URL: "http://127.0.0.1:1",
      AM_PG_URL: `postgres://audit_manager@127.0.0.1:${dbPort}/audit_manager`, PGPASSWORD: env.AM_PG_PASSWORD,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const keep = (d) => (serverOutput = (serverOutput + d).slice(-200_000));
  server.stdout.setEncoding("utf8").on("data", keep);
  server.stderr.setEncoding("utf8").on("data", keep);
  server.on("exit", (code, signal) => (serverDied = `code ${code}, signal ${signal}`));
  sampler = setInterval(() => {
    if (!serverDied) execFile("ps", ["-o", "rss=", "-p", String(server.pid)], (err, out) => err || (peakRss = Math.max(peakRss, Number(out) * 1024)));
  }, 100);
  await waitFor("the server's schema", () => serverOutput.includes("evidence database is ready"));
}
async function stopHostServer() {
  clearInterval(sampler);
  if (!server || serverDied) return;
  const gone = once(server, "exit");
  server.kill("SIGTERM");
  await gone;
}
const mb = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;

// ---- the seed -------------------------------------------------------------------------------------------------------------------------------------

/** mulberry32: the same seed gives the same history on every machine. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rnd, n) => Math.floor(rnd() * n);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const runIdOf = (r) => `202611${String(r).padStart(2, "0")}T090000-abc1234`;
const BASE_REPORT = JSON.parse(fs.readFileSync(path.join(ROOT, "skills/audit/test/fixture-report/run.json"), "utf8"));

function gitRepo(dir) {
  const git = (...args) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  return () => {
    git("add", "-A", "--", ".", ":!audits");
    git("commit", "-qm", "seed");
    return git("rev-parse", "HEAD");
  };
}
function write(repo, rel, bytes) {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), bytes);
  return { path: rel, sha: sha256(bytes), lines: bytes.toString().split("\n").length - 1 };
}
function report(repo, date, runId, commit, evidenceId) {
  const run = { schema: 1, runId, tier: "deep", scope: ".", commit, evidenceId, date, dimensions: {}, findings: [] };
  fs.mkdirSync(path.join(repo, "audits"), { recursive: true });
  fs.writeFileSync(path.join(repo, "audits", `${date}-audit.json`), JSON.stringify({ ...BASE_REPORT, ...run }));
}

const srcPath = (i) => `src/m${String(Math.floor((i - 1) / 50)).padStart(2, "0")}/file${String(i).padStart(4, "0")}.js`;
const source = (i, lines, tag = "a") => Buffer.from(Array.from({ length: lines }, (_, n) => `export const v${i}_${n} = "${tag}";`).join("\n") + "\n");

/** The audited repo: two commits, the second changing every tenth file, which the runs from 16 on see. */
function seedRepo() {
  const repo = path.join(PROJECTS, "bench");
  fs.mkdirSync(repo);
  const commit = gitRepo(repo);
  const rnd = random(1);
  const first = [];
  for (let i = 1; i <= FILES; i++) first.push(write(repo, srcPath(i), source(i, 20 + pick(rnd, 381))));
  first.push(write(repo, "src/big.js", Buffer.from(Array.from({ length: BIG_LINES }, (_, n) => `// ${n}`).join("\n") + "\n")));
  const c1 = commit();
  const second = first.slice();
  for (let i = 1; i <= FILES; i += 10) second[i - 1] = write(repo, srcPath(i), source(i, first[i - 1].lines + 3, "b"));
  const c2 = commit();
  const versions = (r) => (r <= 15 ? { files: first, commit: c1 } : { files: second, commit: c2 });
  for (let r = 1; r <= RUNS; r++) report(repo, `2026-11-${String(r).padStart(2, "0")}`, runIdOf(r), versions(r).commit, uuid(r));
  return { repo, versions };
}

/** Who each agent of a run is: four accepted auditors per dimension, two retries that were not accepted and one skeptic. */
const AGENTS = [
  ...DIMS.flatMap((dim) => Array.from({ length: SHARDS }, (_, i) => ({ id: `${dim}-${i + 1}`, dim, k: i + 1, role: "auditor", accepted: true, attempt: 1, calls: 470 }))),
  { id: "bugs-1-first", dim: "bugs", k: 1, role: "auditor", accepted: false, attempt: 2, calls: 200 },
  { id: "security-2-first", dim: "security", k: 2, role: "auditor", accepted: false, attempt: 2, calls: 200 },
  { id: "bugs-skeptic", dim: "bugs", k: 1, role: "skeptic", accepted: null, attempt: 1, calls: 200 },
];
/** The bucket a dimension's decision on a file falls in, stable across runs but for the drift by run: about 60 % is picked, so assigned to a shard. */
const BUCKET_SHARE = [["unread", 25], ["sample", 10], ["changed", 10], ["dependents", 8], ["stale", 7], ["deferred", 10], ["skipped", 30]];
const bucketOf = (r, d, file) => {
  let at = (file * 37 + d * 11 + Math.floor((r + file) / 6) * 13) % 100;
  for (const [bucket, share] of BUCKET_SHARE) if ((at -= share) < 0) return bucket;
  return "skipped";
};
const picked = (bucket) => bucket !== "deferred" && bucket !== "skipped";
const shardOfFile = (file) => ((file - 1) % SHARDS) + 1;

/** One table's rows of one run, as arrays in the order of its COPY columns. */
function tables(key, versions) {
  const inputs = (r) => sha256(`inputs-${r}`);
  const at = (r, seconds) => new Date(Date.UTC(2026, 10, r, 9, 0, 0) + seconds * 1000).toISOString();
  const decisionRows = (r, phase) => {
    const { files } = versions(r);
    const out = [];
    DIMS.forEach((dim, d) => {
      for (let f = 1; f <= files.length; f++) {
        const bucket = bucketOf(phase === "next" ? r + 1 : r, d, f);
        const prior = bucket === "sample" || bucket === "stale";
        const expected = phase === "actual" ? (picked(bucket) ? "read" : "retained") : null;
        out.push([
          uuid(r), phase, dim, f, bucket, bucket, prior ? "read" : null, prior ? runIdOf(Math.max(1, r - 1)) : null, prior ? files[f - 1].sha.slice(0, 12) : null,
          picked(bucket) ? Math.min(files[f - 1].lines, 2000) : 0, expected,
          expected ? (picked(bucket) ? "read" : null) : null, expected ? files[f - 1].lines : null,
        ]);
      }
    });
    return out;
  };
  const assignmentRows = (r, phase) =>
    DIMS.flatMap((dim, d) => {
      const position = Array(SHARDS + 1).fill(0);
      return Array.from({ length: versions(r).files.length }, (_, i) => i + 1)
        .filter((f) => picked(bucketOf(phase === "next" ? r + 1 : r, d, f)))
        .map((f) => [uuid(r), phase, dim, shardOfFile(f), f, ++position[shardOfFile(f)]]);
    });
  /** Each agent's calls: mostly its own shard's files, a few elsewhere, one in twenty on the 100,000-line file. */
  function* calls(r) {
    const rnd = random(1000 + r);
    const { files } = versions(r);
    for (const agent of AGENTS) {
      const d = DIMS.indexOf(agent.dim);
      const own = Array.from({ length: FILES }, (_, i) => i + 1).filter((f) => shardOfFile(f) === agent.k && picked(bucketOf(r, d, f)));
      for (let n = 1; n <= agent.calls; n++) {
        const where = rnd();
        const file = where < 0.05 ? BIG : where < 0.09 ? 1 + pick(rnd, FILES) : own[pick(rnd, own.length)];
        const lines = files[file - 1].lines;
        const what = rnd();
        // Capped reads are `truncated`; `unsupported` is a read whose lines cannot be known; a search gives inferred ranges only.
        const outcome = what < 0.05 ? "truncated" : what < 0.07 ? "unsupported" : what < 0.1 ? "failed" : "ok";
        const searched = what >= 0.1 && what < 0.16;
        const lo = 1 + pick(rnd, lines);
        const hi = Math.min(lines, lo + (file === BIG ? 1999 : 20 + pick(rnd, 200)));
        const whole = file !== BIG && rnd() < 0.3;
        yield {
          agent: agent.id, tool: `t${n}`, n, file, kind: searched ? "search" : "read", toolKind: searched ? "Grep" : "Read", outcome,
          lo: whole ? 1 : lo, hi: whole ? lines : hi, confidence: searched ? "inferred" : "observed",
        };
      }
    }
  }
  const each = (make) =>
    function* () {
      for (let r = 1; r <= RUNS; r++) yield* make(r);
    };
  const both = (make) => each(function* (r) {
    yield* make(r, "actual");
    yield* make(r, "next");
  });

  return [
    ["runs", "e, project_key, revision, run_id, scope, commit_sha, git_mode, captured_at, ledger_status, preview_status, parent_session, actual_inputs, next_inputs, observed_at, facts_digest",
      each((r) => [[uuid(r), key, 1, runIdOf(r), ".", versions(r).commit, "git", at(r, 0), "written", "available", `parent-${r}`, inputs(r - 1), inputs(r), at(r, 600), sha256(`facts-${r}`)]])],
    ["files", "e, file_id, path, version, byte_sha256, lines, inventory_state, version_state",
      each((r) => versions(r).files.map((f, i) => [uuid(r), i + 1, f.path, f.sha.slice(0, 12), f.sha, f.lines, "scoped", "confirmed"]))],
    ["dimensions", "e, phase, dim, mode, dispatch_state, target_lines, max_shards, census_only",
      both((r, phase) => DIMS.map((dim) => [uuid(r), phase, dim, "full", phase === "actual" ? "dispatched" : null, 20000, SHARDS, false]))],
    ["decisions", "e, phase, dim, file_id, initial_reason, bucket, prior_kind, prior_run, prior_version, budget_units, expected_disposition, resulting_kind, ledger_lines",
      both(decisionRows)],
    ["shards", "e, phase, dim, k, dispatch_bytes, status",
      both((r, phase) => DIMS.flatMap((dim) => Array.from({ length: SHARDS }, (_, i) => [uuid(r), phase, dim, i + 1, 40000, phase === "actual" ? "dispatched" : null])))],
    ["assignments", "e, phase, dim, k, file_id, position", both(assignmentRows)],
    ["agents", "e, agent_id, role, dim, k, attempt, accepted, status, session_id, input_tokens, cache_read, cache_creation, output_tokens, messages",
      each((r) => AGENTS.map((a) => [uuid(r), a.id, a.role, a.dim, a.k, a.attempt, a.accepted, "captured", `session-${r}-${a.id}`, 3_000_000_000 + r, 1_000_000 + r, 20_000, 9_000, 120]))],
    ["events", 'e, agent_id, tool_id, ordinal, tool_kind, outcome, "timestamp"',
      each(function* (r) {
        let s = 0;
        for (const c of calls(r)) yield [uuid(r), c.agent, c.tool, c.n, c.toolKind, c.outcome, at(r, (s += 1) / 20)];
      })],
    ["event_files", "e, agent_id, tool_id, file_id, kind",
      each(function* (r) {
        for (const c of calls(r)) yield [uuid(r), c.agent, c.tool, c.file, c.kind];
      })],
    ["spans", "e, agent_id, tool_id, fragment, file_id, lo, hi, confidence",
      each(function* (r) {
        for (const c of calls(r)) yield [uuid(r), c.agent, c.tool, 1, c.file, c.lo, c.hi, c.confidence];
      })],
    ["issues", "e, ordinal, code, phase, dim, k, file_id, agent_id, count",
      each((r) => [
        [uuid(r), 1, "ledger_outcome_mismatch", "actual", "bugs", null, 7, null, 1],
        [uuid(r), 2, "dry_run_stats_changed", "actual", "docs", null, null, null, 1],
        // Three older runs have one agent whose transcript did not parse whole.
        ...(r % 9 === 4 ? [[uuid(r), 3, "record_malformed", "actual", "tests", 2, null, "tests-2", 1]] : []),
      ])],
  ];
}

/** Every row through one `COPY … FROM STDIN` per table, in parent-first order, over one psql. */
async function copyIn(specs) {
  const child = spawn("docker", composeArgs([...PSQL, "-q", "-f", "-"]), { cwd: ROOT, env, stdio: ["pipe", "ignore", "pipe"] });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (d) => (errors += d));
  const done = once(child, "close");
  let buffer = "";
  const push = async (text) => {
    buffer += text;
    if (buffer.length < 1 << 16) return;
    const chunk = buffer;
    buffer = "";
    if (!child.stdin.write(chunk)) await once(child.stdin, "drain");
  };
  for (const [table, columns, rows] of specs) {
    await push(`COPY evidence.${table} (${columns}) FROM STDIN;\n`);
    for (const row of rows()) await push(`${row.map((v) => v ?? "\\N").join("\t")}\n`);
    await push("\\.\n");
  }
  child.stdin.end(buffer);
  const [code] = await done;
  if (code !== 0) throw new Error(`the seed failed: ${errors.slice(-2000)}`);
}

/**
 * The states repo (every `/file/source` answer that needs its own report) and a registered folder with no Git, plus the rows of its one stored report
 * and of the report at a commit Git does not have.
 */
function seedStates() {
  const repo = path.join(PROJECTS, "states");
  fs.mkdirSync(repo);
  const commit = gitRepo(repo);
  const files = [
    write(repo, "ok.js", Buffer.from("const ok = 1;\n")),
    write(repo, "large.js", Buffer.from(`${"x".repeat(99)}\n`.repeat(21_000))),
    write(repo, "binary.js", Buffer.from("a\0b\n")),
    // The digest the database holds is not the committed bytes'.
    { ...write(repo, "other.js", Buffer.from("const other = 1;\n")), sha: "f".repeat(64) },
  ];
  const head = commit();
  const gone = "f".repeat(40);
  const runs = { ok: 101, gone: 102, missing: 103, pending: 104, rejected: 105 };
  const day = (n) => `2026-10-0${n - 100}`;
  const id = (n) => `202610${String(n - 100).padStart(2, "0")}T090000-abc1234`;
  for (const n of Object.values(runs)) report(repo, day(n), id(n), n === runs.gone ? gone : head, uuid(n));
  const rejected = path.join(HOME, "coverage", "rejected", `run-${uuid(runs.rejected)}`);
  fs.mkdirSync(rejected, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(rejected, "reason.json"), '{"code":"invalid-facts"}');

  const plain = path.join(PROJECTS, "plain");
  report(plain, "2026-10-09", id(109), head, uuid(109));

  const key = (dir) => projectKey(dir, ".");
  const run = (n, dir, sha) => [uuid(n), key(dir), 1, id(n), ".", sha, new Date(0).toISOString(), "f".repeat(64)];
  const rows = [run(runs.ok, repo, head), run(runs.gone, repo, gone), run(109, plain, head)];
  const fileRows = [runs.ok, runs.gone, 109].flatMap((n) => files.map((f, i) => [uuid(n), i + 1, f.path, f.sha, f.sha, f.lines, "scoped", "confirmed"]));
  return {
    repo, plain, runs, id,
    specs: [
      ["runs", "e, project_key, revision, run_id, scope, commit_sha, observed_at, facts_digest", () => rows],
      ["files", "e, file_id, path, version, byte_sha256, lines, inventory_state, version_state", () => fileRows],
    ],
  };
}

function register(entries) {
  const stamp = "2026-11-01T00:00:00.000Z";
  const repos = entries.map((p) => ({ path: p, scope: ".", name: path.basename(p), registeredAt: stamp, updatedAt: stamp }));
  fs.writeFileSync(path.join(HOME, "registry.json"), JSON.stringify({ schema: 1, repos }));
}

// ---- measuring ------------------------------------------------------------------------------------------------------------------------------------

let base = "";
/** server/src/registry/row-id.ts, as the built server computes it. */
const rowId = (repo) => createRequire(import.meta.url)(path.join(ROOT, "dist/server/src/registry/row-id.js")).rowId(repo);
const coverage = (repo, runId, suffix = "") => `${base}/api/rows/${rowId(repo)}/coverage/${runId}${suffix}`;

/** One request on its own connection: a reused one the server has closed while a `docker` call held this process would fail it. */
function timed(url) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    http
      .get(url, { agent: false }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ ms: performance.now() - start, status: res.statusCode, bytes: Buffer.concat(chunks), type: res.headers["content-type"] ?? "" }),
        );
      })
      .on("error", reject);
  });
}
async function json(url) {
  const r = await timed(url);
  return { status: r.status, body: JSON.parse(r.bytes.toString()) };
}
const stats = (samples) => {
  const s = [...samples].sort((a, b) => a - b);
  const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return { n: s.length, min: s[0], median, p95: s[Math.ceil(0.95 * s.length) - 1], max: s[s.length - 1] };
};
const ms = (v) => (v === undefined ? "—" : `${v.toFixed(0)} ms`);

/** Latencies of a trivial route asked again 20 ms after each answer: what the server's event loop owes a request that needs nearly nothing. */
function poller() {
  const samples = [];
  let on = true;
  let unanswered = 0;
  const loop = (async () => {
    while (on) {
      try {
        samples.push((await timed(`${base}/api/meta`)).ms);
      } catch {
        unanswered++;
      }
      await sleep(20);
    }
  })();
  return async () => {
    on = false;
    await loop;
    return { ...stats(samples), unanswered };
  };
}

/**
 * Two unmeasured requests, then the samples, one at a time. A 503 is counted and still timed: it is what the board would have got. A server that died
 * fails the run. `before` runs ahead of each request, outside its time.
 */
async function measure(url, expected, before) {
  const times = [];
  const refused = {};
  let size = 0;
  for (let i = -2; i < SAMPLES; i++) {
    before?.();
    const r = await timed(url);
    if (r.status === 200) {
      // A 200 can be a refusal or an empty answer, which is fast and proves nothing about this request.
      const { status } = JSON.parse(r.bytes.toString());
      if (!expected.includes(status)) throw new Error(`${url}: 200 with status ${status}, expected ${expected.join(" or ")}`);
      size = r.bytes.length;
    } else if (r.status !== 503) throw new Error(`${url}: ${r.status} ${r.bytes.toString().slice(0, 200)}`);
    if (i < 0) continue;
    times.push(r.ms);
    if (r.status !== 200) refused[r.status] = (refused[r.status] ?? 0) + 1;
  }
  return { ...stats(times), size, refused };
}

const failures = [];
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "ok" : "not ok"} - ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(label);
};
const same = (label, actual, expected) => check(label, JSON.stringify(actual) === JSON.stringify(expected), `${JSON.stringify(actual)}`);

/** A child of the compiled build: the reads of one request through the server's own reader, each followed by its EXPLAIN. */
async function explain({ root, context, range, fileKey, limit }) {
  const require = (file) => module.require(`${root}/dist/server/src/${file}`);
  const { pgSql } = require("db/sql");
  const { evidenceRows, ofFile, RUNS_ONLY } = require("coverage/queries");
  const { packageStates, readFacts } = require("coverage/reader");
  const { loadContract } = require("coverage/evidence-db");
  const { Pool } = module.require(`${root}/node_modules/pg`);
  const pool = new Pool({ connectionString: process.env.AM_PG_URL });
  const sql = pgSql(pool);
  const contract = await loadContract();
  const plans = [];
  const explained = {
    query: sql.query,
    tx: (fn) =>
      sql.tx((t) =>
        fn({
          tx: t.tx,
          query: async (text, params) => {
            if (!text.startsWith("SELECT")) return t.query(text, params);
            const { rows } = await t.query(`EXPLAIN (ANALYZE, BUFFERS) ${text}`, params);
            plans.push({ text, plan: rows.map((r) => r["QUERY PLAN"]) });
            // The evidence rows themselves are not kept: this process shares the server container's memory.
            return /^SELECT e, (?!run_id)/.test(text) ? { rows: [] } : t.query(text, params);
          },
        }),
      ),
  };
  let load;
  if (fileKey) {
    const [e, fileId] = fileKey.split(":");
    load = (t, c, runs) => evidenceRows(t, c, runs, ofFile(c, e, Number(fileId)));
  }
  await readFacts(explained, context, range, packageStates(context.home, contract), [], load, { rows: limit });
  await pool.end();
  console.log(JSON.stringify(plans));
}

// ---- proofs ---------------------------------------------------------------------------------------------------------------------------------------

/** Coverage reads inside a transaction right now, by the statements only they send: the ingester's own reads of these tables are not counted. */
const readers =
  "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'audit-manager' AND xact_start IS NOT NULL " +
  "AND query ~ '^SELECT (count\\(\\*\\) AS n|loop_id|e, (run_id|file_id|phase|agent_id|ordinal))'";

async function proveTimeout(repo) {
  console.log("\n## Statement timeout");
  const lock = spawn(
    "docker",
    composeArgs([...PSQL, "-c", "SET application_name = 'bench-lock'; BEGIN; LOCK TABLE evidence.spans IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(120); COMMIT"]),
    { cwd: ROOT, env, stdio: "ignore" },
  );
  const gone = once(lock, "close");
  try {
    await waitFor("the lock to be held", () => psql("SELECT count(*) FROM pg_locks WHERE mode = 'AccessExclusiveLock' AND relation = 'evidence.spans'::regclass") === "1");
    // More timed-out reads than the pool's four clients, two at a time.
    for (let round = 1; round <= 3; round++) {
      const answers = await Promise.all([1, 2].map(() => timed(coverage(repo, runIdOf(RUNS), "?last=1"))));
      same(`round ${round}: a read blocked past its statement timeout answers 503 busy`, answers.map((a) => [a.status, JSON.parse(a.bytes).code]), [[503, "busy"], [503, "busy"]]);
      console.log(`#   after ${answers.map((a) => ms(a.ms)).join(", ")}`);
    }
    same("no read is left in a transaction", psql(readers), "0");
  } finally {
    psql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'bench-lock'");
    await gone;
  }
  const after = [];
  for (let i = 0; i < 6; i++) after.push((await timed(coverage(repo, runIdOf(RUNS), "?last=1"))).status);
  same("the pool stays usable after six timed-out reads", after, [200, 200, 200, 200, 200, 200]);
}

async function proveGate(repo, runs) {
  console.log(`\n## Read gate: 20 parallel requests over ${runs} runs, an ingest beside them`);
  const e = uuid(900);
  const facts = {
    runs: [{ e, run_id: "20261201T090000-abc1234", scope: ".", commit_sha: "abc123" }],
    files: [{ file_id: 1, path: "src/a.js", lines: 10 }],
  };
  let most = 0;
  let polling = true;
  const watch = spawn("docker", composeArgs([...PSQL, "-f", "-"]), { cwd: ROOT, env, stdio: ["pipe", "pipe", "ignore"] });
  watch.stdout.setEncoding("utf8");
  watch.stdout.on("data", (d) => {
    for (const line of d.split("\n")) if (/^\d+$/.test(line)) most = Math.max(most, Number(line));
  });
  const closed = once(watch, "close");
  const feed = (async () => {
    while (polling) {
      watch.stdin.write(`${readers};\n`);
      await sleep(50);
    }
    watch.stdin.end();
  })();
  const requests = Array.from({ length: 20 }, () => timed(coverage(repo, runIdOf(RUNS), `?last=${runs}`)));
  stagePackage(HOME, { kind: "run", name: `run-${e}`, projectKey: projectKey(repo, "."), scope: ".", facts });
  const answers = await Promise.all(requests);
  polling = false;
  await feed;
  await closed;
  const tally = {};
  for (const a of answers) {
    const name = a.status === 200 ? "200" : `${a.status} ${JSON.parse(a.bytes).code}`;
    tally[name] = (tally[name] ?? 0) + 1;
  }
  console.log(`# answers: ${JSON.stringify(tally)}; slowest ${ms(Math.max(...answers.map((a) => a.ms)))}; most readers seen in a transaction: ${most}`);
  check("every answer is 200 or 503 busy", answers.every((a) => a.status === 200 || (a.status === 503 && JSON.parse(a.bytes).code === "busy")));
  check("some reads were served and some refused", (tally["200"] ?? 0) >= 2 && (tally["503 busy"] ?? 0) >= 1);
  check("never more than the gate's two reads in the database", most >= 1 && most <= 2, `${most}`);
  await waitFor("the staged run to be ingested", () => psql(`SELECT count(*) FROM evidence.runs WHERE e = '${e}'`) === "1", 60_000);
  same("the ingest beside them did not fail", [listPackages(HOME).pending.map((p) => p.name).includes(`run-${e}`), listPackages(HOME).rejected.map((p) => p.name ?? p)
    .filter((n) => String(n).includes(e)), serverOutput.includes(`run-${e} rejected`)], [false, [], false]);
  same("the API answers again afterwards", (await timed(coverage(repo, runIdOf(RUNS), "?last=1"))).status, 200);
}

async function proveNumbers(repo) {
  console.log("\n## bigint columns");
  const { body } = await json(coverage(repo, runIdOf(RUNS), "?last=1"));
  const stored = psql(
    `SELECT sum(input_tokens), sum(cache_read), sum(cache_creation), sum(output_tokens) FROM evidence.agents WHERE e = '${uuid(RUNS)}' AND accepted AND role = 'auditor'`,
  ).split("|").map(Number);
  same("usage tokens are JSON numbers equal to the database's bigint sums", [body.usage.input, body.usage.cacheRead, body.usage.cacheCreation, body.usage.output], stored);
  const agent = body.dimensions[0].shards[0].agent.tokens;
  same("an agent's own tokens are numbers above 2^31", [typeof agent.input, agent.input > 2 ** 31], ["number", true]);
}

async function proveSource(repo, states, big) {
  console.log("\n## /file/source through the container's read-only mount");
  const mounts = JSON.parse(execFileSync("docker", ["inspect", compose(["ps", "-q", "server"]).trim(), "--format", "{{json .Mounts}}"], { encoding: "utf8" }));
  same("the projects tree is mounted read-only", mounts.find((m) => m.Destination === PROJECTS)?.RW, false);
  const touch = spawnSync("docker", composeArgs(["exec", "-T", "server", "touch", path.join(repo, "written")]), { cwd: ROOT, env, encoding: "utf8" });
  check("a write into the audited repo fails in the container", touch.status !== 0, touch.stderr.trim().split("\n").pop());

  const ok = async (label, url, file) => {
    const r = await timed(url);
    same(label, [r.status, r.type, sha256(r.bytes) === file.sha], [200, "text/plain; charset=utf-8", true]);
  };
  await ok("200 with the committed bytes of a source file", coverage(repo, runIdOf(RUNS), `/file/source?file=${uuid(RUNS)}:2`), big.files[1]);
  await ok("200 with the committed bytes of the 100,000-line file", coverage(repo, runIdOf(RUNS), `/file/source?file=${uuid(RUNS)}:${BIG}`), big.files[BIG - 1]);

  const { runs, id } = states;
  // A package with no manifest yet: the ingester leaves it for ten minutes, so it is made here and not with the seed.
  fs.mkdirSync(path.join(HOME, "coverage", "pending", `run-${uuid(runs.pending)}`), { recursive: true, mode: 0o700 });
  const state = async (label, dir, n, fileId, expected) => {
    const { status, body } = await json(coverage(dir, id(n), `/file/source?file=${uuid(n)}:${fileId}`));
    same(label, [status, body], [200, expected]);
  };
  await ok("200 in the states repo", coverage(states.repo, id(runs.ok), `/file/source?file=${uuid(runs.ok)}:1`), { sha: sha256("const ok = 1;\n") });
  await state("too-large", states.repo, runs.ok, 2, { state: "too-large" });
  await state("binary", states.repo, runs.ok, 3, { state: "binary" });
  await state("mismatch", states.repo, runs.ok, 4, { state: "mismatch" });
  await state("commit-missing", states.repo, runs.gone, 1, { state: "commit-missing" });
  await state("not-mounted (a registered folder with no repository)", states.plain, 109, 1, { state: "not-mounted" });
  await state("missing", states.repo, runs.missing, 1, { state: "missing" });
  await state("pending", states.repo, runs.pending, 1, { state: "pending" });
  await state("rejected", states.repo, runs.rejected, 1, { state: "rejected", code: "invalid-facts" });
  const version = Number(psql("SELECT version FROM evidence.schema_version"));
  psql("UPDATE evidence.schema_version SET version = 99");
  try {
    await waitFor("the server to refuse the newer schema", () => serverLogs().includes("unsupported-schema"), 30_000);
    await state("unsupported-schema", states.repo, runs.ok, 1, { state: "unsupported-schema", code: "unsupported-schema" });
  } finally {
    psql(`UPDATE evidence.schema_version SET version = ${version}`);
  }
}

/** What the gate admits at once, both at the largest range the limit allows; five times over. */
async function proveTwoReads(repo, runs) {
  console.log(`\n## Two summaries over ${runs} runs at once, what the gate admits`);
  const answers = [];
  for (let i = 0; i < 5; i++) {
    answers.push(...(await Promise.all([1, 2].map(() => json(coverage(repo, runIdOf(RUNS), `?last=${runs}`)).then(
      (r) => [r.status, r.body.status],
      (e) => ["no answer", e.message],
    )))));
  }
  check("both of every pair answer with their numbers", answers.every(([code, status]) => code === 200 && status !== "range-too-large"), JSON.stringify(answers[0]));
  check("the server survives them", serverDied === null, serverDied ?? "alive");
}

// ---- main -----------------------------------------------------------------------------------------------------------------------------------------

async function main() {
  console.log(`# project ${PROJECT}, temporary root ${TMP}`);
  execFileSync("pnpm", ["run", "build:server"], { cwd: ROOT, stdio: "ignore" });
  env.AM_API_PORT = String(await freePort());
  base = `http://127.0.0.1:${env.AM_API_PORT}`;
  const dbPort = await freePort();
  override(dbPort);
  precheck("the timings", DB_MB);
  watchMemory();

  const started = performance.now();
  const bench = seedRepo();
  const states = seedStates();
  register([bench.repo, states.repo, states.plain]);
  await composeChild(["up", "-d", "db"]);
  await waitFor("the database", () => compose(["exec", "-T", "db", "pg_isready", "-h", "127.0.0.1", "-U", "audit_manager"]).includes("accepting"));
  await startHostServer(dbPort);
  await copyIn(tables(projectKey(bench.repo, "."), bench.versions));
  await copyIn(states.specs);
  psql("VACUUM ANALYZE");
  console.log(`# seeded in ${((performance.now() - started) / 1000).toFixed(0)} s`);

  console.log("\n## Environment");
  console.log(`host: ${os.type()} ${os.release()} ${os.arch()}, ${os.cpus()[0].model}, ${os.cpus().length} CPUs, ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB`);
  console.log(`server: on the host, Node ${process.version}, --max-old-space-size=${HOST_HEAP_MB} per isolate (main and 2 workers); the image has Node 24`);
  console.log(`docker: ${docker("info", "--format", "{{.ServerVersion}}, VM {{.NCPU}} CPUs {{.MemTotal}} bytes, {{.ContainersRunning}} containers running")}`);
  console.log(`database: in the VM, mem_limit ${DB_MB} MiB, through a published loopback port; ${psql("SELECT version()")}`);
  console.log(`database round trip from the host (SELECT 1, median of 50): ${(await roundTrip(dbPort)).toFixed(1)} ms`);

  console.log("\n## Seed");
  const counted = ["runs", "files", "dimensions", "decisions", "shards", "assignments", "agents", "events", "event_files", "spans", "issues"];
  console.log(psql(counted.map((t) => `SELECT '${t}', count(*) FROM evidence.${t}`).join(" UNION ALL ")).replaceAll("|", " "));
  console.log(`evidence rows of run ${RUNS}: ${psql(`SELECT ${counted.slice(1).map((t) => `(SELECT count(*) FROM evidence.${t} WHERE e = '${uuid(RUNS)}')`).join(" + ")}`)}`);
  console.log(`database size: ${psql("SELECT pg_size_pretty(pg_database_size('audit_manager'))")}`);

  const { repo } = bench;
  const anchor = runIdOf(RUNS);
  const bigKey = `${uuid(RUNS)}:${BIG}`;

  // What the limit allows of the seeded history: the refusal of the whole of it says how many of the newest runs fit.
  const whole = await json(coverage(repo, anchor, `?last=${RUNS}`));
  if (whole.body.status !== "range-too-large") throw new Error(`summary over ${RUNS} runs was not refused: ${whole.status} ${whole.body.status}`);
  const { fit, limit, rows } = whole.body.tooLarge;
  console.log(`\n# row limit ${limit}; ${RUNS} runs refused at ${rows} rows counted; the newest ${fit} run(s) fit`);
  if (fit < 1) throw new Error("not even the anchor run fits the limit");
  const over = await json(coverage(repo, anchor, `?last=${fit + 1}`));
  check(`one run more than fits is refused`, over.body.status === "range-too-large" && over.body.tooLarge.fit === fit, JSON.stringify(over.body.tooLarge));

  const first = await json(coverage(repo, anchor, `?last=${fit}`));
  if (first.status !== 200 || !first.body.totals) throw new Error(`summary over ${fit} runs: ${first.status} ${JSON.stringify(first.body)}`);
  const signal = Object.entries(first.body.signals).sort((a, b) => b[1] - a[1])[0];
  console.log(`summary over ${fit} runs: status ${first.body.status}, totals ${JSON.stringify(first.body.totals)}`);

  const now = await json(coverage(repo, "current"));
  if (now.status !== 200 || !now.body.totals) throw new Error(`current coverage: ${now.status} ${JSON.stringify(now.body)}`);
  const window = now.body.runs.included.length;
  console.log(`current coverage: ${window} audits in the window, ${now.body.leftOut} left out, status ${now.body.status}, totals ${JSON.stringify(now.body.totals)}`);
  same("current coverage keeps as many audits as the limit allows", window, Math.min(fit, 10));

  // Current coverage answers an unchanged window from memory. A raised revision is another window, so the answer is read and added up again.
  const renew = () => psql(`UPDATE evidence.runs SET revision = revision + 1 WHERE e = '${uuid(RUNS)}'`);
  // A range named in the query is never answered from the memo, so `?last=1` is the default summary's work without it.
  const requests = [
    ["summary, 1 run (?last=1, past the memo)", coverage(repo, anchor, "?last=1"), TARGET_SUMMARY_MS],
    [`summary, ${fit} runs`, coverage(repo, anchor, `?last=${fit}`), TARGET_SUMMARY_MS],
    ["/files first page, 1 run", coverage(repo, anchor, "/files")],
    [`/files first page, ${fit} runs`, coverage(repo, anchor, `/files?last=${fit}`)],
    [`/files?signal=${signal[0]}, 1 run`, coverage(repo, anchor, `/files?signal=${signal[0]}`)],
    [`/files?signal=${signal[0]}, ${fit} runs`, coverage(repo, anchor, `/files?signal=${signal[0]}&last=${fit}`)],
    ["/file first page, 100,000 lines, 1 run", coverage(repo, anchor, `/file?file=${bigKey}`), TARGET_FILE_MS],
    [`/file first page, 100,000 lines, ${fit} runs`, coverage(repo, anchor, `/file?file=${bigKey}&last=${fit}`), TARGET_FILE_MS],
    ["/next (run 29, compared with run 30)", coverage(repo, runIdOf(RUNS - 1), "/next")],
    [`/current, ${window} audits, read anew`, coverage(repo, "current"), TARGET_SUMMARY_MS, renew],
    [`/current/files first page, ${window} audits, read anew`, coverage(repo, "current", "/files"), undefined, renew],
    ["/current, the window unchanged", coverage(repo, "current")],
    [`/current/file first page, 100,000 lines, ${window} audits`, coverage(repo, "current", `/file?file=${bigKey}`), TARGET_FILE_MS],
    [`refusal: summary, ${RUNS} runs`, coverage(repo, anchor, `?last=${RUNS}`)],
    [`refusal: /files, ${RUNS} runs`, coverage(repo, anchor, `/files?last=${RUNS}`)],
    [`refusal: /file, ${RUNS} runs`, coverage(repo, anchor, `/file?file=${bigKey}&last=${RUNS}`)],
  ];
  console.log(`\n## Timings, ${SAMPLES} warm samples each\n`);
  console.log("| request | min | median | p95 | max | target (p95) | answer |\n|---|---|---|---|---|---|---|");
  let slowest = null;
  const measuring = performance.now();
  for (const [name, url, target, before] of requests) {
    const stop = name === `summary, ${fit} runs` ? poller() : null;
    const s = await measure(url, name.startsWith("refusal") ? ["range-too-large"] : ["ok", "partial"], before);
    console.log(`| ${name} | ${ms(s.min)} | ${ms(s.median)} | ${ms(s.p95)} | ${ms(s.max)} | ${target ? `${ms(target)} ${s.p95 < target ? "met" : "MISSED"}` : "—"} | ${(s.size / 1024).toFixed(0)} KiB${Object.keys(s.refused).length ? `, ${SAMPLES} samples of which 503: ${JSON.stringify(s.refused)}` : ""} |`);
    if (Object.keys(s.refused).length) failures.push(`${name}: refused ${JSON.stringify(s.refused)}`);
    if (target && !(s.p95 < target)) failures.push(`${name}: p95 ${ms(s.p95)} is not under ${ms(target)}`);
    // The plans below are those of a run's routes: current coverage sends the same statements over its window.
    if (!name.startsWith("refusal") && !name.startsWith("/current") && (!slowest || s.median > slowest.median)) slowest = { name, url, median: s.median };
    if (stop) {
      const loop = await stop();
      const idle = poller();
      await sleep(2000);
      const quiet = await idle();
      console.log(`| GET /api/meta every 20 ms beside it (${loop.n} polls) | ${ms(loop.min)} | ${ms(loop.median)} | ${ms(loop.p95)} | ${ms(loop.max)} | — | idle: median ${ms(quiet.median)}, max ${ms(quiet.max)}; unanswered beside the summary: ${loop.unanswered} |`);
    }
  }
  console.log(`\n# measured in ${((performance.now() - measuring) / 1000).toFixed(0)} s`);
  await proveTwoReads(repo, fit);
  console.log(`server RSS peak so far: ${mb(peakRss)}`);

  console.log(`\n## EXPLAIN: the refusal over ${RUNS} runs, and the slowest answered request (${slowest.name})\n`);
  const reports = Array.from({ length: RUNS }, (_, i) => ({
    runId: runIdOf(i + 1), file: `2026-11-${String(i + 1).padStart(2, "0")}-audit.json`, evidenceId: uuid(i + 1), commit: bench.versions(i + 1).commit, deep: true,
  }));
  const url = new URL(slowest.url);
  const runId = url.pathname.split("/coverage/")[1].split("/")[0];
  const onHost = (arg) =>
    JSON.parse(execFileSync(process.execPath, ["-"], {
      cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 300_000,
      env: { PATH: process.env.PATH, AM_PG_URL: `postgres://audit_manager@127.0.0.1:${dbPort}/audit_manager`, PGPASSWORD: env.AM_PG_PASSWORD },
      input: `(${explain})(${JSON.stringify({ root: ROOT, ...arg })});`,
    }).trim().split("\n").pop());
  const context = { home: HOME, repo, scope: ".", runId, reports };
  const refusal = onHost({ context: { ...context, runId: anchor }, range: { last: RUNS }, limit });
  for (const p of refusal.filter((p) => p.text.startsWith("SELECT count"))) console.log(`${p.text}\n  ${p.plan.join("\n  ")}\n`);
  const plans = onHost({ context, range: { last: Number(url.searchParams.get("last") ?? 1) }, fileKey: url.searchParams.get("file"), limit });
  for (const p of plans) console.log(`${p.text}\n  ${p.plan.join("\n  ")}\n`);

  await proveNumbers(repo);
  await proveTimeout(repo);
  await proveGate(repo, Math.min(GATE_RUNS, fit));

  check("the server survived every phase 1 request", serverDied === null, serverDied ?? "alive");
  check(`the server's RSS stayed under ${mb(MAX_RSS)}`, peakRss > 0 && peakRss < MAX_RSS, `peak ${mb(peakRss)}`);
  console.log(`db container memory peak: ${(Number(compose(["exec", "-T", "db", "cat", "/sys/fs/cgroup/memory.peak"]).trim()) / 2 ** 20).toFixed(0)} MiB (its page cache included)`);
  await stopHostServer();

  precheck("the image proofs", DB_MB + SERVER_MB);
  await composeChild(["build", "server"]);
  await composeChild(["up", "-d", "server"]);
  await waitFor("the server's schema", () => serverLogs().includes("evidence database is ready"));
  await waitFor("the server to answer", async () => (await timed(`${base}/api/meta`)).status === 200);
  await proveSource(repo, states, bench.versions(RUNS));
  console.log(`# lowest available memory seen in the VM: ${lowest.toFixed(0)} MiB`);
}


/** The `docker compose` child that builds or starts, in a process group of its own so that its plugins go with it. */
let composing = null;
/** A `build` or `up`, without blocking the memory watchdog, and stoppable by the teardown. */
async function composeChild(args) {
  if (torn) throw new Error("torn down");
  const child = spawn("docker", composeArgs(args), { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"], detached: true });
  composing = child;
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (d) => (errors = (errors + d).slice(-4_000)));
  const [code] = await once(child, "close");
  if (composing === child) composing = null;
  // Nothing more may be started once the teardown has begun, even if this call ended well.
  if (torn) throw new Error("torn down");
  if (code !== 0) throw new Error(`docker compose ${args.join(" ")} failed:\n${errors}`);
}

/** Ends the running `build` or `up` and waits for it: `down` must not run beside it, nor the build go on using memory after this process left. */
async function stopComposing() {
  const child = composing;
  if (!child) return;
  const gone = once(child, "close");
  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
    } catch {} // the group is already gone
  };
  signal("SIGTERM");
  const force = setTimeout(() => signal("SIGKILL"), 15_000);
  await gone;
  clearTimeout(force);
}

/** The median time of `SELECT 1` through the published port. */
async function roundTrip(dbPort) {
  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ host: "127.0.0.1", port: dbPort, user: "audit_manager", database: "audit_manager", password: env.AM_PG_PASSWORD });
  await client.connect();
  const times = [];
  for (let i = 0; i < 50; i++) {
    const start = performance.now();
    await client.query("SELECT 1");
    times.push(performance.now() - start);
  }
  await client.end();
  return stats(times).median;
}

let torn = null;
/** One teardown, however many ways out ask for it; true when `down` succeeded. */
function teardown() {
  return (torn ??= tearDown());
}
async function tearDown() {
  clearInterval(sampler);
  if (server && !serverDied) server.kill("SIGKILL");
  watcher?.kill("SIGTERM");
  // The client leaving does not stop the watcher's container.
  spawnSync("docker", ["rm", "-f", `${PROJECT}-watch`], { stdio: "ignore" });
  await stopComposing();
  const down = spawnSync("docker", composeArgs(["down", "-v", "--remove-orphans", "--rmi", "local"]), { cwd: ROOT, env, stdio: "ignore" });
  fs.rmSync(TMP, { recursive: true, force: true });
  return down.status === 0;
}

try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  console.error("docker is not available");
  process.exit(3);
}
// Interrupted runs leave nothing behind either.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await teardown();
    process.exit(1);
  });
}
const before = others();
console.log(`# other containers before:\n#   ${before.join("\n#   ")}`);
let code = 0;
try {
  await main();
} catch (err) {
  code = err instanceof TooLittleMemory ? 2 : 1;
  console.error(`not ok - ${err instanceof TooLittleMemory ? err.message : err.stack}`);
  if (err.cause) console.error(`cause: ${err.cause.message ?? err.cause}`);
  if (code === 1) console.error(serverOutput.split("\n").slice(-40).join("\n"));
} finally {
  if (!(await teardown())) {
    console.error(`teardown failed: remove project ${PROJECT} by hand`);
    code ||= 1;
  }
}
const after = others();
console.log(`# other containers after:\n#   ${after.join("\n#   ")}`);
same("every other container is as it was: none started, stopped or restarted", after.filter((l) => !before.includes(l)).concat(before.filter((l) => !after.includes(l))), []);
if (failures.length) {
  code ||= 1;
  console.error(`\n# FAIL:\n  ${failures.join("\n  ")}`);
} else if (!code) console.log("\n# pass");
process.exit(code);
