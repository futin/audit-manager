import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { launchFile, readLaunch, writeLaunch } from "../launch-record.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "trace.mjs");

function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trace-")));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "x");
  return { root, home, repo };
}

function run(args, { home }) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, AM_HOME: home }, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr, stdout: r.stdout.trim() };
}

const rec = (home, id) => readLaunch(launchFile(home, id)).record;
const files = (dir) => fs.readdirSync(dir, { recursive: true });

test("start writes a typed audit record and prints its id", () => {
  const s = sandbox();
  const r = run(["start", "--repo", s.repo, "--depth", "deep", "--dims", "tests,db", "--session", "s-9"], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  assert.match(r.stdout, /^\d{8}T\d{6}-[0-9a-f]{6}$/);
  const record = rec(s.home, r.stdout);
  assert.equal(record.schema, 1);
  assert.equal(record.launchId, r.stdout);
  assert.equal(record.origin, "typed");
  assert.equal(record.kind, "audit");
  assert.equal(record.status, "started");
  assert.equal(record.repo, s.repo);
  assert.equal(record.depth, "deep");
  assert.deepEqual(record.dims, ["tests", "db"]);
  assert.equal(record.sessionId, "s-9");
  assert.ok(record.startedAt && record.beat && record.updatedAt);
});

test("start from a linked worktree records the main checkout, and sees a board run that is live there", () => {
  const s = sandbox();
  const git = (...args) => execFileSync("git", ["-C", s.repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "c");
  const wt = path.join(s.root, "wt");
  git("worktree", "add", "-q", wt, "-b", "side");
  const start = () => run(["start", "--repo", wt, "--depth", "quick"], s);
  const typed = start();
  assert.equal(typed.stderr, "");
  assert.equal(rec(s.home, typed.stdout).repo, s.repo);

  fs.rmSync(launchFile(s.home, typed.stdout));
  const now = new Date().toISOString();
  writeLaunch(launchFile(s.home, "B1"), {
    schema: 1, launchId: "B1", repo: s.repo, kind: "improve", surface: "dashboard", status: "starting", startedAt: now, updatedAt: now,
  });
  const beside = start();
  assert.equal(beside.stdout, "");
  assert.match(beside.stderr, /a board run is live on this repo/);
});

test("start without --dims or --session", () => {
  const s = sandbox();
  const r = run(["start", "--repo", s.repo, "--depth", "quick"], s);
  const record = rec(s.home, r.stdout);
  assert.equal(record.dims, null);
  assert.ok(!("sessionId" in record));
  assert.equal(record.depth, "quick");
});

test("start while a board run is live writes nothing and warns", () => {
  const s = sandbox();
  const now = new Date().toISOString();
  writeLaunch(launchFile(s.home, "B1"), {
    schema: 1, launchId: "B1", repo: s.repo, kind: "improve", surface: "dashboard", status: "starting", startedAt: now, updatedAt: now,
  });
  const r = run(["start", "--repo", s.repo, "--depth", "quick"], s);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "trace.mjs: a board run is live on this repo; this audit is not shown on the board\n");
  assert.deepEqual(files(path.join(s.home, "launches")), ["B1.json"]);
});

test("start --dims tests beside a live docs loop writes a record; start with no dims still warns", () => {
  const s = sandbox();
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(s.home, "improve", "lp"), { recursive: true });
  fs.writeFileSync(path.join(s.home, "improve", "lp", "loop.json"), JSON.stringify({ schema: 1, repo: s.repo, dimension: "docs", beat: now }));
  const ok = run(["start", "--repo", s.repo, "--depth", "quick", "--dims", "tests"], s);
  assert.equal(ok.stderr, "");
  assert.match(ok.stdout, /^\d{8}T\d{6}-[0-9a-f]{6}$/);
  assert.deepEqual(rec(s.home, ok.stdout).dims, ["tests"]);
  const warned = run(["start", "--repo", s.repo, "--depth", "quick"], s);
  assert.equal(warned.stdout, "");
  assert.equal(warned.stderr, "trace.mjs: a board run is live on this repo; this audit is not shown on the board\n");
  assert.equal(files(path.join(s.home, "launches")).length, 1);
});

test("beat rewrites beat only; end writes outcome, scored, reason", () => {
  const s = sandbox();
  const id = run(["start", "--repo", s.repo, "--depth", "quick"], s).stdout;
  const before = rec(s.home, id);
  fs.writeFileSync(launchFile(s.home, id), JSON.stringify({ ...before, beat: "2020-01-01T00:00:00.000Z" }));
  assert.equal(run(["beat", "--launch", id], s).code, 0);
  const after = rec(s.home, id);
  assert.notEqual(after.beat, "2020-01-01T00:00:00.000Z");
  assert.deepEqual({ ...after, beat: 0, updatedAt: 0 }, { ...before, beat: 0, updatedAt: 0 });

  assert.equal(run(["end", "--launch", id, "--outcome", "done", "--scored", "tests,db"], s).code, 0);
  const done = rec(s.home, id);
  assert.equal(done.outcome, "done");
  assert.deepEqual(done.scored, ["tests", "db"]);

  const id2 = run(["start", "--repo", s.repo, "--depth", "quick"], s).stdout;
  run(["end", "--launch", id2, "--outcome", "failed", "--reason", "x"], s);
  const failed = rec(s.home, id2);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.reason, "x");
});

test("beat on a board Measure record beats it without adding origin", () => {
  const s = sandbox();
  const old = "2020-01-01T00:00:00.000Z";
  writeLaunch(launchFile(s.home, "M1"), {
    schema: 1, launchId: "M1", repo: s.repo, kind: "measure", surface: "dashboard", status: "started", startedAt: old, beat: old, updatedAt: old,
  });
  assert.equal(run(["beat", "--launch", "M1"], s).code, 0);
  const record = rec(s.home, "M1");
  assert.notEqual(record.beat, old);
  assert.ok(!("origin" in record));
});

test("unknown id and bad usage warn and exit 0", () => {
  const s = sandbox();
  for (const args of [["beat", "--launch", "nope"], ["end", "--launch", "nope", "--outcome", "done"], ["start"], ["end", "--launch", "x", "--outcome", "bad"], ["bogus"], []]) {
    const r = run(args, s);
    assert.equal(r.code, 0, args.join(" "));
    assert.match(r.stderr, /^trace\.mjs: .+\n$/, args.join(" "));
    assert.equal(r.stdout, "");
  }
});

test("an unwritable AM_HOME warns, exits 0, and nothing lands in the repo", () => {
  const s = sandbox();
  fs.mkdirSync(s.home);
  fs.chmodSync(s.home, 0o500);
  try {
    const r = run(["start", "--repo", s.repo, "--depth", "quick"], s);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /^trace\.mjs: /);
    assert.equal(r.stdout, "");
  } finally {
    fs.chmodSync(s.home, 0o700);
  }
  assert.deepEqual(files(s.repo), ["a.txt"]);
});

test("a launch id that is not one path segment is refused before any file is touched", () => {
  const s = sandbox();
  const old = "2020-01-01T00:00:00.000Z";
  // A record waiting where each bad id would land if it were joined into a path: a loosened validId beats it, and this test sees the beat move.
  const plant = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schema: 1, launchId: "x", repo: s.repo, kind: "audit", origin: "typed", status: "started", startedAt: old, beat: old, updatedAt: old }));
    return file;
  };
  const usage = /^trace\.mjs: usage: trace\.mjs start/;
  for (const id of ["..", "../x", "a/b"]) {
    const file = plant(launchFile(s.home, id));
    for (const args of [["beat", "--launch", id], ["end", "--launch", id, "--outcome", "done"]]) {
      const r = run(args, s);
      assert.equal(r.code, 0, args.join(" "));
      assert.match(r.stderr, usage, args.join(" "));
      assert.equal(rec(s.home, id).beat, old, args.join(" "));
      assert.ok(!("outcome" in readLaunch(file).record), args.join(" "));
    }
  }
});

test("start with a --depth other than quick or deep warns and writes nothing", () => {
  const s = sandbox();
  const r = run(["start", "--repo", s.repo, "--depth", "bogus"], s);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "trace.mjs: --depth must be quick or deep\n");
  assert.ok(!fs.existsSync(path.join(s.home, "launches")));
});

test("start with a --dims name that is not a dimension warns and writes nothing", () => {
  const s = sandbox();
  for (const dims of ["tests,bogus", "bogus", "docs,secuirty"]) {
    const r = run(["start", "--repo", s.repo, "--depth", "quick", "--dims", dims], s);
    assert.equal(r.code, 0, dims);
    assert.equal(r.stdout, "", dims);
    assert.match(r.stderr, /^trace\.mjs: --dims names an unknown dimension: (bogus|secuirty)\n$/, dims);
  }
  assert.ok(!fs.existsSync(path.join(s.home, "launches")));
});
