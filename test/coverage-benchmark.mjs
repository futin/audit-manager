#!/usr/bin/env node
// The read-only coverage API at scale on real PostgreSQL. Run by hand, never by CI:
//
//   node test/coverage-benchmark.mjs
//
// It builds the server, then runs its own Compose project (am-bench-<random>: own containers, volumes and image) over a temporary AM_HOME and projects
// root, with `db` and the COMPILED server (`node dist/server/src/main.js`, so the coverage worker pool is the real one). The server runs in its container
// and not on the host: it reaches `db` over the Compose network and reads the mounted trees as the board does, and `db` publishes no port. Thirty runs of
// one repo are inserted straight into the database with COPY, each with 1,001 files (one of 100,000 lines), 10,000 events, event_files and spans.
//
// WARNING: the reads over all 30 runs take about 2 GB of server memory. On a 6 GiB Docker VM shared with other projects the kernel has OOM-killed another
// project's container during a run: stop what must not die, or give the VM more memory, first. The server container is capped at 3 GiB with an old space
// of 2240 MiB (what Node took uncapped on that VM), which bounds its own share only. A crash of it is counted and the run goes on.
//
// It prints the environment, the timings of 20 warm samples per request (measured from the host, the whole body read, through Docker's published port),
// the event loop's delay, memory, sizes and the query plans of the slowest request, then proves the refusals on real PostgreSQL: statement timeout, the
// read gate under 20 parallel requests, numbers for bigint columns and every state of `/file/source` through the read-only mount. Everything is torn down
// at the end. Exit 0 passes, 1 means a missed target or a failed proof, 3 means Docker is not available.
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
const TARGET_SUMMARY_MS = 2_000;
const TARGET_FILE_MS = 500;
// The gate is proved on reads that fit in memory two at a time; whether two over all runs do is its own check.
const GATE_RUNS = 5;

// ---- Compose --------------------------------------------------------------------------------------------------------------------------------------

fs.mkdirSync(HOME, { mode: 0o700 });
fs.mkdirSync(PROJECTS);
// The compiled entry instead of the watch mode; the base compose file stays as it is.
fs.writeFileSync(
  OVERRIDE,
  'services:\n  server:\n    command: ["node", "--max-old-space-size=2240", "dist/server/src/main.js"]\n    mem_limit: 3g\n    memswap_limit: 3g\n',
);
const env = { ...process.env, AM_HOME: HOME, AM_PROJECTS_ROOT: PROJECTS };
delete env.AM_PG_PASSWORD;
const composeArgs = (args) => ["compose", "-p", PROJECT, "-f", path.join(ROOT, "docker-compose.yml"), "-f", OVERRIDE, ...args];
const compose = (args, opts = {}) =>
  execFileSync("docker", composeArgs(args), { cwd: ROOT, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...opts });
const PSQL = ["exec", "-T", "db", "psql", "-U", "audit_manager", "-d", "audit_manager", "-v", "ON_ERROR_STOP=1", "-At"];
const psql = (query) => compose([...PSQL, "-c", query]).trim();
/** A Node script in the server container, with the server's own modules and database; its last line of output is its JSON answer. */
const inServer = (fn, arg) =>
  JSON.parse(compose(["exec", "-T", "server", "node", "-"], { input: `(${fn})(${JSON.stringify(arg)});`, timeout: 300_000 }).trim().split("\n").pop());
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
  child.stderr.on("data", (d) => (errors += d));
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

const restarts = () =>
  Number(execFileSync("docker", ["inspect", compose(["ps", "-a", "-q", "server"]).trim(), "--format", "{{.RestartCount}}"], { encoding: "utf8" }));
/** After a crash: Docker restarts the server, which is ready once it answers from the database again. */
const serverBack = (probe) => waitFor("the server to be back", async () => (await timed(probe)).status === 200, 180_000, 1000);

/**
 * Two unmeasured requests, then the samples, one at a time. A refused one is counted and still timed: it is what the board would have got. One the server
 * never answered (it died) is counted and not timed, and the next waits for the restart.
 */
async function measure(url, probe) {
  const times = [];
  const refused = {};
  let size = 0;
  for (let i = -2; i < SAMPLES; i++) {
    let r;
    try {
      r = await timed(url);
    } catch {
      refused["no answer"] = (refused["no answer"] ?? 0) + 1;
      await serverBack(probe);
      continue;
    }
    if (r.status === 200) size = r.bytes.length;
    else if (r.status !== 503) throw new Error(`${url}: ${r.status} ${r.bytes.toString().slice(0, 200)}`);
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

const serverMemory = () => {
  const status = compose(["exec", "-T", "server", "cat", "/proc/1/status"]);
  return { peak: status.match(/VmHWM:\s+(\d+ kB)/)[1], now: status.match(/VmRSS:\s+(\d+ kB)/)[1] };
};

/** In the server container: the reads of one request through the server's own reader, each followed by its EXPLAIN. */
async function explain({ context, range, fileKey }) {
  const require = (file) => module.require(`/app/dist/server/src/${file}`);
  const { pgSql } = require("db/sql");
  const { evidenceRows, ofFile, RUNS_ONLY } = require("coverage/queries");
  const { packageStates, readFacts } = require("coverage/reader");
  const { loadContract } = require("coverage/evidence-db");
  const { Pool } = module.require("/app/node_modules/pg");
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
  await readFacts(explained, context, range, packageStates(context.home, contract), [], load);
  await pool.end();
  console.log(JSON.stringify(plans));
}

// ---- proofs ---------------------------------------------------------------------------------------------------------------------------------------

/** Coverage reads inside a transaction right now, by the statements only they send: the ingester's own reads of these tables are not counted. */
const readers =
  "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'audit-manager' AND xact_start IS NOT NULL " +
  "AND query ~ '^SELECT (loop_id|e, (run_id|file_id|phase|agent_id|ordinal))'";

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

async function proveGate(repo) {
  console.log(`\n## Read gate: 20 parallel requests over ${GATE_RUNS} runs, an ingest beside them`);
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
  const requests = Array.from({ length: 20 }, () => timed(coverage(repo, runIdOf(RUNS), `?last=${GATE_RUNS}`)));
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
    .filter((n) => String(n).includes(e)), serverLogs().includes(`run-${e} rejected`)], [false, [], false]);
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
  psql("UPDATE evidence.schema_version SET version = 99");
  try {
    await waitFor("the server to refuse the newer schema", () => serverLogs().includes("unsupported-schema"), 30_000);
    await state("unsupported-schema", states.repo, runs.ok, 1, { state: "unsupported-schema", code: "unsupported-schema" });
  } finally {
    psql("UPDATE evidence.schema_version SET version = 2");
  }
}

async function proveTwoLargeReads(repo) {
  console.log(`\n## Two reads over all ${RUNS} runs at once, what the gate admits`);
  const before = restarts();
  const answers = await Promise.all(
    [1, 2].map(() => timed(coverage(repo, runIdOf(RUNS), `?last=${RUNS}`)).then((r) => `${r.status} after ${ms(r.ms)}`, (e) => `no answer (${e.message})`)),
  );
  await serverBack(coverage(repo, runIdOf(RUNS), "?last=1"));
  check("the server survives them", restarts() === before, `${answers.join("; ")}; restarts ${restarts() - before}`);
}

// ---- main -----------------------------------------------------------------------------------------------------------------------------------------

async function main() {
  console.log(`# project ${PROJECT}, temporary root ${TMP}`);
  execFileSync("pnpm", ["run", "build:server"], { cwd: ROOT, stdio: "ignore" });
  env.AM_API_PORT = String(await freePort());
  base = `http://127.0.0.1:${env.AM_API_PORT}`;

  const started = performance.now();
  const bench = seedRepo();
  const states = seedStates();
  register([bench.repo, states.repo, states.plain]);
  compose(["build", "server"], { stdio: ["ignore", "ignore", "pipe"] });
  compose(["up", "-d", "db"]);
  await waitFor("the database", () => compose(["exec", "-T", "db", "pg_isready", "-h", "127.0.0.1", "-U", "audit_manager"]).includes("accepting"));
  compose(["up", "-d", "server"]);
  await waitFor("the server's schema", () => serverLogs().includes("evidence database is ready"));
  await copyIn(tables(projectKey(bench.repo, "."), bench.versions));
  await copyIn(states.specs);
  psql("VACUUM ANALYZE");
  console.log(`# seeded in ${((performance.now() - started) / 1000).toFixed(0)} s`);

  const docker = execFileSync("docker", ["info", "--format", "{{.ServerVersion}}, VM {{.NCPU}} CPUs {{.MemTotal}} bytes, {{.ContainersRunning}} containers running"], { encoding: "utf8" }).trim();
  const inContainer = inServer(async () => {
    console.log(JSON.stringify({ node: process.version, cpus: require("node:os").cpus().length }));
  });
  console.log("\n## Environment");
  console.log(`host: ${os.type()} ${os.release()} ${os.arch()}, ${os.cpus()[0].model}, ${os.cpus().length} CPUs, ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB, Node ${process.version}`);
  console.log(`docker: ${docker}`);
  console.log(`server container: Node ${inContainer.node}, old space limit 2240 MiB, container limit 3 GiB, ${inContainer.cpus} CPUs`);
  console.log(`database: ${psql("SELECT version()")}`);

  console.log("\n## Seed");
  const counted = ["runs", "files", "dimensions", "decisions", "shards", "assignments", "agents", "events", "event_files", "spans", "issues"];
  console.log(psql(counted.map((t) => `SELECT '${t}', count(*) FROM evidence.${t}`).join(" UNION ALL ")).replaceAll("|", " "));
  console.log(`per run: ${psql(`SELECT 'events by outcome ' || string_agg(x, ', ') FROM (SELECT outcome || ' ' || count(*) x FROM evidence.events WHERE e = '${uuid(RUNS)}' GROUP BY outcome ORDER BY outcome) o`)}`);
  console.log(`per run: ${psql(`SELECT 'spans: ' || count(*) FILTER (WHERE confidence = 'inferred') || ' inferred, ' || count(*) FILTER (WHERE file_id = ${BIG}) || ' on the 100,000-line file' FROM evidence.spans WHERE e = '${uuid(RUNS)}'`)}`);
  console.log(`database size: ${psql("SELECT pg_size_pretty(pg_database_size('audit_manager'))")}, evidence tables with indexes: ${psql("SELECT pg_size_pretty(sum(pg_total_relation_size(c.oid))) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'evidence' AND c.relkind = 'r'")}`);

  const { repo } = bench;
  const anchor = runIdOf(RUNS);
  const first = await json(coverage(repo, anchor, `?last=${RUNS}`));
  if (first.status !== 200) throw new Error(`summary over ${RUNS} runs: ${first.status} ${JSON.stringify(first.body)}`);
  const signal = Object.entries(first.body.signals).sort((a, b) => b[1] - a[1])[0];
  console.log(`\nsummary over ${first.body.runs.included.length} runs: status ${first.body.status}, signals ${JSON.stringify(first.body.signals)}`);
  console.log(`totals ${JSON.stringify(first.body.totals)}`);
  const bigKey = `${uuid(RUNS)}:${BIG}`;
  // A range named in the query is never answered from the memo, so `?last=1` is the default summary's work without it.
  const requests = [
    ["summary, 1 run (?last=1, past the memo)", coverage(repo, anchor, "?last=1"), TARGET_SUMMARY_MS],
    [`summary, ${RUNS} runs`, coverage(repo, anchor, `?last=${RUNS}`), TARGET_SUMMARY_MS],
    ["/files first page, 1 run", coverage(repo, anchor, "/files")],
    [`/files first page, ${RUNS} runs`, coverage(repo, anchor, `/files?last=${RUNS}`)],
    [`/files?signal=${signal[0]}, 1 run`, coverage(repo, anchor, `/files?signal=${signal[0]}`)],
    [`/files?signal=${signal[0]}, ${RUNS} runs`, coverage(repo, anchor, `/files?signal=${signal[0]}&last=${RUNS}`)],
    ["/file first page, 100,000 lines, 1 run", coverage(repo, anchor, `/file?file=${bigKey}`), TARGET_FILE_MS],
    [`/file first page, 100,000 lines, ${RUNS} runs`, coverage(repo, anchor, `/file?file=${bigKey}&last=${RUNS}`), TARGET_FILE_MS],
    ["/next (run 29, compared with run 30)", coverage(repo, runIdOf(RUNS - 1), "/next")],
  ];
  console.log(`\n## Timings, ${SAMPLES} warm samples each\n`);
  console.log("| request | min | median | p95 | max | target (p95) | answer |\n|---|---|---|---|---|---|---|");
  let slowest = null;
  let crashed = restarts();
  const measuring = performance.now();
  for (const [name, url, target] of requests) {
    const stop = name === `summary, ${RUNS} runs` ? poller() : null;
    const s = await measure(url, coverage(repo, anchor, "?last=1"));
    console.log(`| ${name} | ${ms(s.min)} | ${ms(s.median)} | ${ms(s.p95)} | ${ms(s.max)} | ${target ? `${ms(target)} ${s.p95 < target ? "met" : "MISSED"}` : "—"} | ${(s.size / 1024).toFixed(0)} KiB${Object.keys(s.refused).length ? `, ${SAMPLES} samples of which refused: ${JSON.stringify(s.refused)}` : ""} |`);
    if (s.refused["no answer"] || restarts() > crashed) console.log(`| ↳ the server restarted ${restarts() - crashed} time(s) in this row | | | | | | |`);
    crashed = restarts();
    if (Object.keys(s.refused).length) failures.push(`${name}: refused ${JSON.stringify(s.refused)}`);
    if (target && !(s.p95 < target)) failures.push(`${name}: p95 ${ms(s.p95)} is not under ${ms(target)}`);
    if (!slowest || s.median > slowest.median) slowest = { name, url, median: s.median };
    if (stop) {
      const loop = await stop();
      const idle = poller();
      await sleep(2000);
      const quiet = await idle();
      console.log(`| GET /api/meta every 20 ms beside it (${loop.n} polls) | ${ms(loop.min)} | ${ms(loop.median)} | ${ms(loop.p95)} | ${ms(loop.max)} | — | idle: median ${ms(quiet.median)}, max ${ms(quiet.max)}; unanswered beside the summary: ${loop.unanswered} |`);
    }
  }
  console.log(`\n# measured in ${((performance.now() - measuring) / 1000).toFixed(0)} s`);
  const memory = serverMemory();
  console.log(`server memory: peak ${memory.peak}, resident afterwards ${memory.now} (since its last start); restarts while measuring: ${restarts()}`);
  check("the server survived the measurements", restarts() === 0, `${restarts()} restarts`);
  console.log(`db container memory peak: ${(Number(compose(["exec", "-T", "db", "cat", "/sys/fs/cgroup/memory.peak"]).trim()) / 2 ** 20).toFixed(0)} MiB (its page cache included)`);

  console.log(`\n## EXPLAIN of the slowest request: ${slowest.name}\n`);
  const reports = Array.from({ length: RUNS }, (_, i) => ({
    runId: runIdOf(i + 1), file: `2026-11-${String(i + 1).padStart(2, "0")}-audit.json`, evidenceId: uuid(i + 1), commit: bench.versions(i + 1).commit, deep: true,
  }));
  const url = new URL(slowest.url);
  const runId = url.pathname.split("/coverage/")[1].split("/")[0];
  const plans = inServer(explain, {
    context: { home: HOME, repo, scope: ".", runId, reports },
    range: { last: Number(url.searchParams.get("last") ?? 1) },
    fileKey: url.searchParams.get("file"),
  });
  for (const p of plans) console.log(`${p.text}\n  ${p.plan.join("\n  ")}\n`);

  await proveNumbers(repo);
  await proveSource(repo, states, bench.versions(RUNS));
  await waitFor("the schema to be ready again", async () => (await timed(coverage(repo, anchor, "?last=1"))).status === 200 && (await json(coverage(repo, anchor, "?last=1"))).body.status !== "unsupported-schema", 30_000);
  await proveTimeout(repo);
  await proveGate(repo);
  await proveTwoLargeReads(repo);
}

try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch {
  console.error("docker is not available");
  process.exit(3);
}
let code = 0;
try {
  await main();
  if (failures.length) {
    code = 1;
    console.error(`\n# FAIL:\n  ${failures.join("\n  ")}`);
  } else console.log("\n# pass");
} catch (err) {
  code = 1;
  console.error(`not ok - ${err.stack}`);
  if (err.cause) console.error(`cause: ${err.cause.message ?? err.cause}`);
  try {
    console.error(serverLogs().split("\n").slice(-40).join("\n"));
    console.error(compose(["ps", "-a", "--format", "{{.Service}} {{.State}} {{.ExitCode}}", "server"]));
  } catch {}
} finally {
  const down = spawnSync("docker", composeArgs(["down", "-v", "--remove-orphans", "--rmi", "local"]), { cwd: ROOT, env, stdio: "ignore" });
  if (down.status !== 0) {
    console.error(`teardown failed: remove project ${PROJECT} by hand`);
    code ||= 1;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}
process.exit(code);
