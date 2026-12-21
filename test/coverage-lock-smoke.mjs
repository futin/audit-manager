#!/usr/bin/env node
// coverage-lock-smoke.mjs — proves the evidence database's locking across the host and the Compose server container (audit-observability spec §2
// "Verify real cross-boundary locking before release", plan Task 1). A manual release check, not part of `pnpm test`: it needs Docker.
//
//   node test/coverage-lock-smoke.mjs
//
// It makes a randomly named temporary AM_HOME under the OS temp dir (never the developer's ~/.audit-manager or $AM_HOME), points Compose's AM_HOME
// mount at it — same path inside the container — and uses one randomly named database there. Then, with the host writing through publish() and the
// container reading through readEvidence() on the server image (`docker compose run --rm --no-deps`):
//   1. a committed run A; a host writer paused after inserting run B's child rows: the container sees A and not B (or busy), and its writer is busy;
//   2. the paused writer rolls back: B never appears; a second paused writer commits B: the container sees both;
//   3. the container holds an exclusive lock: the host writer and reader report busy; released, the host writes again;
//   4. a host writer paused inside run C is killed: the container never sees C; the host recovers, publishes C and both sides pass integrity_check;
//   5. the host holds an exclusive lock: the container reader reports busy.
// Exit 0: isolation, recovery and an intact database. Exit 1: a check failed — a mutual-exclusion failure blocks this deployment mode (spec §2).
// Exit 3: Docker is unavailable here ("pending platform verification"). Temp home, child processes and containers are cleaned up either way.
//
// The other modes are this script's own helpers, run by it on the host or inside the container.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, parseCli } from "../skills/audit/cli.mjs";
import { databasePath, loadSqlite, publish, readEvidence } from "../skills/audit/evidence-db.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF_IN_CONTAINER = "/app/test/coverage-lock-smoke.mjs";
const HEX = (c) => c.repeat(64);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A small run with child rows in every table that has them. */
function batchFor(e, runId) {
  return {
    runs: [{ e, run_id: runId, scope: ".", commit_sha: null, dirty: false, git_mode: "git", captured_at: "2026-12-01T09:30:00.000Z", input_digest: HEX("a"),
      ledger_digest: null, ledger_status: "written", preview_status: null, inventory_status: "complete", policy_version: "1", parent_session: null,
      surface: "smoke", actual_inputs: null, next_inputs: null, attempt_digest: null }],
    files: Array.from({ length: 20 }, (_, i) => ({ e, file_id: i + 1, path: `src/f${i + 1}.js`, version: null, byte_sha256: null, lines: 100,
      inventory_state: "captured", version_state: "current" })),
    dimensions: [{ e, phase: "actual", dim: "bugs", mode: "full", reason: "no coverage ledger", template_hash: null, dispatch_state: "dispatched",
      target_lines: 6000, max_shards: 6, sample_fraction: null, reserve_lines: null, tests_override: null, census_only: null }],
    decisions: [], shards: [{ e, phase: "actual", dim: "bugs", k: 1, dispatch_hash: null, dispatch_bytes: 100, status: "reported" }],
    assignments: Array.from({ length: 20 }, (_, i) => ({ e, phase: "actual", dim: "bugs", k: 1, file_id: i + 1, position: i + 1 })),
    agents: [{ e, agent_id: "smoke-agent", role: "auditor", dim: "bugs", k: 1, attempt: 1, accepted: true, status: "replied", session_id: null,
      input_tokens: null, cache_read: null, cache_creation: null, output_tokens: null, peak_context: null, messages: null }],
    events: [{ e, agent_id: "smoke-agent", tool_id: "t1", ordinal: 1, tool_kind: "Read", outcome: "ok", timestamp: null }],
    event_files: [{ e, agent_id: "smoke-agent", tool_id: "t1", file_id: 1, kind: "read" }],
    spans: [{ e, agent_id: "smoke-agent", tool_id: "t1", fragment: 1, file_id: 1, lo: 1, hi: 100, confidence: "shown" }],
    issues: [],
  };
}

/** Waits for `file` to exist and answers its trimmed contents. */
function awaitControl(file) {
  while (!fs.existsSync(file)) pause(20);
  return fs.readFileSync(file, "utf8").trim();
}

const CHILD_TABLES = ["files", "dimensions", "shards", "assignments", "agents", "events", "event_files", "spans"];

// ---- helper modes ----

/** Host: publish `batch`, pausing before COMMIT until the control file says commit or rollback. */
function hostWriter({ db, batch, control }) {
  const result = publish(db, JSON.parse(fs.readFileSync(batch, "utf8")), {
    beforeCommit: () => {
      process.stdout.write("paused\n");
      if (awaitControl(control) !== "commit") throw new Error("smoke: rolled back on purpose");
    },
  });
  process.stdout.write(`${result}\n`);
}

/** Host or container: hold BEGIN EXCLUSIVE until the control file appears. */
function holdExclusive({ db, control }) {
  const { DatabaseSync } = loadSqlite();
  const conn = new DatabaseSync(db);
  conn.exec("PRAGMA busy_timeout = 5000");
  conn.exec("BEGIN EXCLUSIVE");
  process.stdout.write("locked\n");
  awaitControl(control);
  conn.exec("ROLLBACK");
  conn.close();
  process.stdout.write("released\n");
}

const statusOf = (err) => (err?.code === "EVIDENCE_BUSY" ? "busy" : `error: ${err?.code ?? ""} ${err?.message ?? err}`);

/** Container: what readEvidence sees for each UUID, raw child-row counts per UUID, and whether a writer could take the lock. */
function containerRead({ db, e, tryWrite }) {
  const out = { node: process.versions.node, runs: {}, rows: {}, writer: null };
  for (const id of e) {
    try {
      out.runs[id] = readEvidence(db, id) ? "present" : "absent";
    } catch (err) {
      out.runs[id] = statusOf(err);
    }
  }
  const { DatabaseSync } = loadSqlite();
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      conn.exec("PRAGMA busy_timeout = 100");
      conn.exec("BEGIN");
      for (const id of e) out.rows[id] = CHILD_TABLES.reduce((n, t) => n + conn.prepare(`SELECT count(*) AS n FROM ${t} WHERE e = ?`).get(id).n, 0);
      conn.exec("COMMIT");
    } finally {
      conn.close();
    }
  } catch (err) {
    out.rows = /locked|busy/i.test(String(err.message)) ? "busy" : `error: ${err.message}`;
  }
  if (tryWrite) {
    const conn = new DatabaseSync(db);
    try {
      conn.exec("PRAGMA busy_timeout = 100");
      conn.exec("BEGIN IMMEDIATE");
      out.writer = "acquired";
      conn.exec("ROLLBACK");
    } catch (err) {
      out.writer = /locked|busy/i.test(String(err.message)) ? "busy" : `error: ${err.message}`;
    } finally {
      conn.close();
    }
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

/** Host or container: integrity_check and foreign_key_check through a read-only connection. */
function integrity({ db }) {
  const { DatabaseSync } = loadSqlite();
  const conn = new DatabaseSync(db, { readOnly: true });
  try {
    conn.exec("PRAGMA busy_timeout = 2000");
    const ok = conn.prepare("PRAGMA integrity_check").all().map((r) => r.integrity_check);
    const fk = conn.prepare("PRAGMA foreign_key_check").all();
    const runs = conn.prepare("SELECT count(*) AS n FROM runs").get().n;
    process.stdout.write(`${JSON.stringify({ integrity: ok, foreignKeys: fk.length, runs })}\n`);
  } finally {
    conn.close();
  }
}

// ---- orchestration ----

let failures = 0;
function check(ok, what, detail = "") {
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}\n`);
  if (!ok) failures++;
}

function main() {
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("docker", ["compose", "version"], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    process.stdout.write(`pending platform verification: Docker is unavailable here: ${String(err.stderr || err.message).trim()}\n`);
    return 3;
  }

  const tmp = fs.realpathSync(os.tmpdir());
  const home = fs.realpathSync(fs.mkdtempSync(path.join(tmp, `am-lock-smoke-${randomUUID().slice(0, 8)}-`)));
  const projects = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "am-lock-smoke-projects-")));
  const production = [path.join(os.homedir(), ".audit-manager"), process.env.AM_HOME].filter(Boolean).map((p) => path.resolve(p));
  if (!home.startsWith(tmp + path.sep) || production.some((p) => home === p || home.startsWith(p + path.sep))) {
    process.stderr.write(`smoke: refusing home ${home}: not a fresh temp folder\n`);
    return 1;
  }
  const db = databasePath(home, `/lock-smoke/${randomUUID()}`, `smoke-${randomUUID()}`);
  const tag = `am-lock-smoke-${randomUUID().slice(0, 8)}`;
  const env = { ...process.env, AM_HOME: home, AM_PROJECTS_ROOT: projects };
  const hostChildren = [];
  const containers = [];
  let seq = 0;

  const composeArgs = (name, mode, args) =>
    ["compose", "-f", path.join(REPO, "docker-compose.yml"), "run", "--rm", "--no-deps", "-T", "--name", name, "server", "node", SELF_IN_CONTAINER, mode, ...args];
  const inContainer = (mode, args) => {
    const name = `${tag}-${++seq}`;
    containers.push(name);
    const out = execFileSync("docker", composeArgs(name, mode, args), { cwd: REPO, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
    return JSON.parse(out.trim().split("\n").at(-1));
  };
  /** Spawns a helper (host: this script; container: compose run) and resolves when its stdout prints `word`. */
  const spawnUntil = (command, args, word, opts = {}) => {
    const child = spawn(command, args, { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"], ...opts });
    const proc = { child, pid: child.pid, out: "", err: "" };
    proc.exited = new Promise((resolve) => child.on("exit", (status, signal) => resolve({ status, signal })));
    child.stdout.on("data", (c) => (proc.out += c));
    child.stderr.on("data", (c) => (proc.err += c));
    const ready = new Promise((resolve, reject) => {
      child.stdout.on("data", () => proc.out.includes(word) && resolve(proc));
      proc.exited.then(({ status, signal }) => reject(new Error(`${args.join(" ")} ended (${status ?? signal}) before "${word}": ${proc.out}${proc.err}`)));
    });
    return { proc, ready };
  };
  const hostHelper = (mode, args, word) => {
    const started = spawnUntil(process.execPath, [fileURLToPath(import.meta.url), mode, ...args], word);
    hostChildren.push(started.proc);
    return started;
  };
  const writeBatch = (e, runId) => {
    const file = path.join(home, `batch-${e}.json`);
    fs.writeFileSync(file, JSON.stringify(batchFor(e, runId)));
    return file;
  };
  const control = () => path.join(home, `control-${randomUUID()}`);

  const run = async () => {
    const A = randomUUID();
    const B = randomUUID();
    const C = randomUUID();
    process.stdout.write(`home ${home}\ndatabase ${db}\n`);

    check(publish(db, batchFor(A, "run-a")) === "inserted", "host commits run A");

    // 1. Host writer paused after inserting B's child rows.
    let ctl = control();
    let writer = hostHelper("host-writer", ["--db", db, "--batch", writeBatch(B, "run-b"), "--control", ctl], "paused");
    await writer.ready;
    let seen = inContainer("container-read", ["--db", db, "--e", A, "--e", B, "--try-write"]);
    process.stdout.write(`container node ${seen.node}\n`);
    check(["present", "busy"].includes(seen.runs[A]), "paused host write: container sees committed run A (or busy)", seen.runs[A]);
    check(["absent", "busy"].includes(seen.runs[B]), "paused host write: container does not see uncommitted run B", seen.runs[B]);
    check(seen.rows === "busy" || seen.rows[B] === 0, "paused host write: container counts none of B's child rows", JSON.stringify(seen.rows));
    check(seen.writer === "busy", "paused host write: a container writer cannot take the lock", seen.writer);

    // 2. Roll back, then commit B for real.
    fs.writeFileSync(ctl, "rollback");
    let ended = await writer.proc.exited;
    check(ended.status !== 0 && /rolled back on purpose/.test(writer.proc.err), "the paused host writer rolled back");
    check(readEvidence(db, B) === null, "after rollback the host sees no run B");
    seen = inContainer("container-read", ["--db", db, "--e", B]);
    check(seen.runs[B] === "absent" && seen.rows[B] === 0, "after rollback the container sees no run B and no child rows", JSON.stringify(seen));
    ctl = control();
    writer = hostHelper("host-writer", ["--db", db, "--batch", writeBatch(B, "run-b"), "--control", ctl], "paused");
    await writer.ready;
    fs.writeFileSync(ctl, "commit");
    ended = await writer.proc.exited;
    check(ended.status === 0 && writer.proc.out.includes("inserted"), "a second host writer commits run B", writer.proc.err.trim());
    seen = inContainer("container-read", ["--db", db, "--e", A, "--e", B]);
    check(seen.runs[A] === "present" && seen.runs[B] === "present", "the container sees runs A and B", JSON.stringify(seen.runs));

    // 3. The other direction: the container holds the lock, the host is refused.
    ctl = control();
    const holderName = `${tag}-${++seq}`;
    containers.push(holderName);
    const holder = spawnUntil("docker", composeArgs(holderName, "hold-exclusive", ["--db", db, "--control", ctl]), "locked");
    await holder.ready;
    const extra = randomUUID();
    let hostWrite;
    try {
      hostWrite = publish(db, batchFor(extra, "run-x"), { busyTimeoutMs: 500, retryDelayMs: 250 });
    } catch (err) {
      hostWrite = statusOf(err);
    }
    check(hostWrite === "busy", "container exclusive lock: the host writer reports busy", hostWrite);
    let hostRead;
    try {
      hostRead = readEvidence(db, A) ? "present" : "absent";
    } catch (err) {
      hostRead = statusOf(err);
    }
    check(hostRead === "busy", "container exclusive lock: the host reader reports busy", hostRead);
    fs.writeFileSync(ctl, "release");
    await holder.proc.exited;
    check(readEvidence(db, extra) === null, "nothing of the refused host write was stored");

    // 4. Host termination mid-write, then recovery.
    ctl = control();
    writer = hostHelper("host-writer", ["--db", db, "--batch", writeBatch(C, "run-c"), "--control", ctl], "paused");
    await writer.ready;
    process.kill(writer.proc.pid, "SIGKILL");
    ended = await writer.proc.exited;
    check(ended.signal === "SIGKILL", "the paused host writer was killed");
    process.stdout.write(`hot journal left: ${fs.existsSync(`${db}-journal`)}\n`);
    seen = inContainer("container-read", ["--db", db, "--e", A, "--e", B, "--e", C]);
    const notExposed = (s) => s === "absent" || s === "busy" || /^error: /.test(s);
    check(notExposed(seen.runs[C]), "after the kill the container never sees run C", seen.runs[C]);
    check(seen.rows === "busy" || typeof seen.rows === "string" || seen.rows[C] === 0, "after the kill the container counts none of C's rows", JSON.stringify(seen.rows));
    check(publish(db, batchFor(C, "run-c")) === "inserted", "the host recovers and publishes run C");
    check(!fs.existsSync(`${db}-journal`), "no journal is left after recovery");
    const hostCheck = JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), "integrity", "--db", db], { encoding: "utf8" }).trim());
    check(hostCheck.integrity.join() === "ok" && hostCheck.foreignKeys === 0, "host integrity_check and foreign_key_check", JSON.stringify(hostCheck));
    const boxCheck = inContainer("integrity", ["--db", db]);
    check(boxCheck.integrity.join() === "ok" && boxCheck.foreignKeys === 0, "container integrity_check and foreign_key_check", JSON.stringify(boxCheck));
    check(hostCheck.runs === 3 && boxCheck.runs === 3, "exactly runs A, B and C are stored", `host ${hostCheck.runs}, container ${boxCheck.runs}`);
    seen = inContainer("container-read", ["--db", db, "--e", A, "--e", B, "--e", C]);
    check([A, B, C].every((id) => seen.runs[id] === "present"), "the container sees runs A, B and C", JSON.stringify(seen.runs));

    // 5. A forced exclusive host lock: the container reader reports busy.
    ctl = control();
    const exclusive = hostHelper("hold-exclusive", ["--db", db, "--control", ctl], "locked");
    await exclusive.ready;
    seen = inContainer("container-read", ["--db", db, "--e", A]);
    check(seen.runs[A] === "busy", "host exclusive lock: the container reader reports busy", seen.runs[A]);
    fs.writeFileSync(ctl, "release");
    await exclusive.proc.exited;
  };

  return run()
    .catch((err) => {
      check(false, "smoke run", err.stack ?? String(err));
    })
    .finally(() => {
      for (const proc of hostChildren) {
        if (proc.child.exitCode === null && proc.child.signalCode === null) {
          try {
            process.kill(proc.pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      for (const name of containers) {
        try {
          execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
        } catch {
          // `run --rm` already removed it.
        }
      }
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(projects, { recursive: true, force: true });
      check(!fs.existsSync(home), "temporary home removed");
    })
    .then(() => {
      process.stdout.write(failures ? `${failures} check(s) failed\n` : "all checks passed: isolation, recovery and an intact database\n");
      return failures ? 1 : 0;
    });
}

const MODES = { "host-writer": hostWriter, "hold-exclusive": holdExclusive, "container-read": containerRead, integrity };

if (isMain(import.meta.url)) {
  const args = parseCli(process.argv.slice(2), {
    db: { type: "string" }, batch: { type: "string" }, control: { type: "string" }, e: { type: "string", multiple: true }, "try-write": { type: "boolean" },
  });
  const [mode, ...rest] = args?.positionals ?? [];
  if (!args || rest.length || (mode && !MODES[mode])) {
    process.stderr.write(`usage: coverage-lock-smoke.mjs [${Object.keys(MODES).join("|")} --db <file> ...]\n`);
    process.exitCode = 2;
  } else if (mode) {
    const v = args.values;
    MODES[mode]({ db: v.db, batch: v.batch, control: v.control, e: v.e ?? [], tryWrite: Boolean(v["try-write"]) });
  } else {
    Promise.resolve(main()).then((code) => (process.exitCode = code));
  }
}
