// tests-sync.mjs is the one entry point of its tools, and told to stop it ends the suites it started: they run in process groups of their own, so no signal
// from the terminal reaches them. The scans fail when a second entry point, or a second list of the signals to stop on, comes back, and when a script starts
// such groups without the shared stop handler.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../../audit/shell-quote.mjs";
import { makeRepo } from "./helpers.mjs";

const TOOLS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tools");
const ROOT = path.join(TOOLS, "..", "..", "..");
const CLI = path.join(TOOLS, "tests-sync.mjs");

test("tests-sync.mjs is the only tool with an entry block", () => {
  const entries = fs.readdirSync(TOOLS).filter((f) => f.endsWith(".mjs") && fs.readFileSync(path.join(TOOLS, f), "utf8").includes("isMain(import.meta.url)"));
  assert.deepEqual(entries, ["tests-sync.mjs"]);
});

/** Every source file the scans look at, by its path from the root; tests are left out. */
const SCANNED = ["skills", "server/src", "bin", "test"].flatMap((dir) =>
  fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((f) => `${dir}/${f.split(path.sep).join("/")}`)
    .filter((f) => /\.(?:[cm]?[jt]s|tsx)$/.test(f) && !/\.test\.\w+$/.test(f) && !f.split("/").includes("node_modules")),
);
const sourceOf = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("the signals to stop on are listed only in skills/audit/process-group.mjs", () => {
  const home = "skills/audit/process-group.mjs";
  const byHand = "run by hand; whether its Docker cleanup finishes once the terminal has closed only a run with Docker can show";
  const allowed = { "test/coverage-benchmark.mjs": byHand, "test/coverage-ingest-smoke.mjs": byHand };
  // The name as a string, or as the key of a table.
  const pattern = /["'`]SIGINT["'`]|\bSIGINT\s*:/;
  const matching = SCANNED.filter((f) => pattern.test(sourceOf(f)));
  assert.ok(matching.includes(home), `${home} no longer matches the pattern: the scan would pass by looking at nothing`);
  for (const [file, why] of Object.entries(allowed)) assert.ok(matching.includes(file), `${file} no longer needs its exception (${why})`);
  assert.deepEqual(matching.filter((f) => f !== home && !(f in allowed)), [], `call endGroupsOnStop from ${home}`);
});

const DETACHED = /\bdetached\s*:\s*true\b/;
const STOPS = "endGroupsOnStop(";
/** The files that start process groups of their own without the shared stop handler, each with the reason. */
const OWN_STOP = {
  "skills/improve/loop.mjs": "starts the driver, which is meant to outlive it",
  "skills/improve/process.mjs": "a library; the driver that uses it settles loop.json on SIGTERM",
  "test/coverage-benchmark.mjs": "run by hand, with a Docker teardown of its own",
};
/** The files that start detached groups and do not call the handler; `read` gives a file's text. */
const withoutHandler = (read) => SCANNED.filter((f) => DETACHED.test(read(f)) && !read(f).includes(STOPS));

test("a script that starts detached process groups ends them through endGroupsOnStop", () => {
  const found = withoutHandler(sourceOf);
  for (const [file, why] of Object.entries(OWN_STOP)) assert.ok(found.includes(file), `${file} no longer needs its exception (${why})`);
  assert.deepEqual(found.filter((f) => !(f in OWN_STOP)), [], "call endGroupsOnStop from skills/audit/process-group.mjs");
});

test("the detached scan names a script whose endGroupsOnStop call is gone", () => {
  for (const file of ["skills/audit/dependencies.mjs", "skills/tests-sync/tools/tests-sync.mjs"]) {
    const found = withoutHandler((f) => (f === file ? sourceOf(f).replaceAll(STOPS, "(") : sourceOf(f)));
    assert.deepEqual(found.filter((f) => !(f in OWN_STOP)), [file]);
  }
});

test("the detached scan matches without a space and across a line break, and not detached: false", () => {
  for (const text of ["{ detached: true }", "{detached:true}", "{ detached:\n    true }"]) assert.match(text, DETACHED);
  assert.doesNotMatch("{ detached: false }", DETACHED);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  test(`${signal} to run-tests ends the suite, removes its temp folder and exits ${code}`, { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-"));
    const pidFile = path.join(dir, "pid");
    const temp = path.join(dir, "temp");
    fs.mkdirSync(temp);
    // The pid is that of a child of the suite's shell, so a kill that reaches the shell alone is not enough.
    const scoped = `mkdir "$TMPDIR/fixture-x"; sleep 60 & echo $! > ${shellQuote(pidFile)}; wait # {files}`;
    const plan = { schema: 1, suites: [{ name: "unit", command: "true {lcov}", tests: ["test/*.test.mjs"], scoped }], sources: ["src/*.mjs"], exclude: [] };
    const repo = makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "test/a.test.mjs": "x\n" });

    const child = spawn(process.execPath, [CLI, "run-tests", "test/a.test.mjs"], { cwd: repo, env: { ...process.env, TMPDIR: temp }, stdio: "ignore" });
    const closed = new Promise((r) => child.once("close", (...end) => r(end)));
    const read = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : "");
    for (let i = 0; i < 400 && !read().endsWith("\n"); i++) await sleep(25);
    const suite = Number(read());
    t.after(() => {
      child.kill("SIGKILL");
      if (suite > 0 && alive(suite)) process.kill(suite, "SIGKILL");
    });
    assert.ok(suite > 0, "the suite started");

    child.kill(signal);
    assert.deepEqual(await closed, [code, null]);
    for (const until = Date.now() + 2000; alive(suite) && Date.now() < until; ) await sleep(25);
    assert.equal(alive(suite), false, "the suite is gone");
    assert.deepEqual(fs.readdirSync(temp), []);
  });
}

/**
 * A `git` for the front of PATH that sends `signal` to the CLI waiting for it, then does what it was asked. The CLI is blocked in `spawnSync` at that
 * moment, so the signal always lands in synchronous work. With `after`, it does so only once that file exists.
 */
function signallingGit(signal, after = null) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "entry-git-"));
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const when = after === null ? "" : `[ -e ${shellQuote(after)} ] && `;
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${when}kill -${signal.slice(3)} $PPID\nexec ${shellQuote(real)} "$@"\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}
const planOf = (command) => JSON.stringify({ schema: 1, suites: [{ name: "unit", command, tests: ["test/*.test.mjs"] }], sources: ["src/*.mjs"], exclude: [] });

for (const command of ["check", "worklist"]) {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    test(`${signal} in the middle of ${command}, which never waits for anything, exits ${code}`, { timeout: 30_000 }, () => {
      const repo = makeRepo({ ".tests-sync/plan.json": planOf("true {lcov}"), "src/a.mjs": "x\n" });
      const r = spawnSync(process.execPath, [CLI, command], { cwd: repo, env: signallingGit(signal), encoding: "utf8" });
      assert.deepEqual([r.status, r.signal], [code, null], r.stderr);
    });
  }
}

test("a signal after the last suite of measure has ended still exits 143", { timeout: 30_000 }, () => {
  const ended = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "entry-")), "ended");
  const suite = `printf 'SF:src/a.mjs\\nDA:1,1\\nend_of_record\\n' > {lcov}; touch ${shellQuote(ended)}`;
  const repo = makeRepo({ ".tests-sync/plan.json": planOf(suite), "src/a.mjs": "x\n" });
  const r = spawnSync(process.execPath, [CLI, "measure", "--stamp"], { cwd: repo, env: signallingGit("SIGTERM", ended), encoding: "utf8" });
  assert.equal(fs.existsSync(ended), true, "the suite ran");
  assert.deepEqual([r.status, r.signal], [143, null], r.stderr);
});

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`${signal} during the stamp's commit ends the hook, leaves no index.lock and exits ${code}`, { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-hook-"));
    const pidFile = path.join(dir, "pid");
    fs.writeFileSync(path.join(dir, "pre-commit"), `#!/bin/sh\necho $$ > ${shellQuote(pidFile)}\nsleep 20\n`, { mode: 0o755 });
    const suite = "printf 'SF:src/a.mjs\\nDA:1,1\\nend_of_record\\n' > {lcov}";
    const repo = makeRepo({ ".tests-sync/plan.json": planOf(suite), "src/a.mjs": "x\n" });
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("config", "core.hooksPath", dir);
    const head = git("rev-parse", "HEAD");

    const child = spawn(process.execPath, [CLI, "measure", "--stamp"], { cwd: repo, stdio: "ignore" });
    const closed = new Promise((r) => child.once("close", (...end) => r(end)));
    const read = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : "");
    for (let i = 0; i < 400 && !read().endsWith("\n"); i++) await sleep(25);
    const hook = Number(read());
    t.after(() => {
      child.kill("SIGKILL");
      if (hook > 0 && alive(hook)) process.kill(hook, "SIGKILL");
    });
    assert.ok(hook > 0, "the hook started");
    assert.equal(fs.existsSync(path.join(repo, ".git", "index.lock")), true, "git holds the lock while the hook runs");

    child.kill(signal);
    assert.deepEqual(await closed, [code, null]);
    assert.equal(fs.existsSync(path.join(repo, ".git", "index.lock")), false);
    for (const until = Date.now() + 2000; alive(hook) && Date.now() < until; ) await sleep(25);
    assert.equal(alive(hook), false, "the hook is gone");
    assert.equal(git("rev-parse", "HEAD"), head);
  });
}
