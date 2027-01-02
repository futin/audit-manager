import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { git as realGit, measure, snapshot } from "../tools/tests-sync.mjs";
import { shellQuote as q } from "../../audit/shell-quote.mjs";
import { git, makeRepo } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-suite.mjs");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "tests-sync.mjs");

const scratch = [];
after(() => {
  for (const d of scratch) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-m-")));
  scratch.push(d);
  return d;
};

// An lcov record for `file` with `n` lines of which the first `hit` are hit, and `b` branches of which the first `bhit` are taken.
function lcov(file, { n = 10, hit = 10, b = 0, bhit = 0 } = {}) {
  const out = [`SF:${file}`];
  for (let i = 1; i <= n; i++) out.push(`DA:${i},${i <= hit ? 1 : 0}`);
  for (let i = 0; i < b; i++) out.push(`BRDA:1,0,${i},${i < bhit ? 1 : "-"}`);
  out.push("end_of_record", "");
  return out.join("\n");
}
const lcovFile = (dir, name, ...records) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, records.join(""));
  return f;
};
const suite = (name, src, code = 0) => ({ name, command: `node ${q(FAKE)} ${q(src)} {lcov} ${code}` });

function repoWith(suites, extra = {}, { commit = true } = {}) {
  const plan = { schema: 1, suites, sources: ["src/**/*.js"], ...extra.plan };
  return makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "src/a.js": "a\n", "src/b.js": "b\n", ...extra.files }, { commit });
}
const noSnapshot = (repo) => assert.equal(fs.existsSync(path.join(repo, ".tests-sync/snapshot.json")), false);
const tree = (repo) => git(repo, "status", "--porcelain");

test("two suites are unioned into one stamp, committed alone", async () => {
  const dir = tmp();
  const one = lcovFile(dir, "one.info", lcov("src/a.js", { n: 10, hit: 5 }), lcov("src/b.js", { n: 10, hit: 10 }));
  const two = lcovFile(dir, "two.info", lcov("src/a.js", { n: 10, hit: 10 }));
  const repo = repoWith([suite("one", one), suite("two", two)]);
  const head = git(repo, "rev-parse", "HEAD");
  const r = await measure(repo, { stamp: true });
  assert.equal(r.exitCode, 0, r.refused);
  assert.equal(git(repo, "show", "--name-only", "--format=", "HEAD"), ".tests-sync/snapshot.json");
  assert.equal(git(repo, "log", "-1", "--format=%s"), `test(tests-sync): stamp coverage at ${head.slice(0, 7)}`);
  assert.equal(tree(repo), "");
  const snap = JSON.parse(fs.readFileSync(path.join(repo, ".tests-sync/snapshot.json"), "utf8"));
  assert.equal(snap.schema, 1);
  assert.equal(snap.measured, head);
  assert.equal(snap.plan, git(repo, "rev-parse", "HEAD:.tests-sync/plan.json"));
  assert.deepEqual(snap.suites, [{ name: "one", ok: true }, { name: "two", ok: true }]);
  assert.deepEqual(Object.keys(snap.files), ["src/a.js", "src/b.js"]);
  assert.deepEqual(snap.files["src/a.js"], { blob: git(repo, "rev-parse", "HEAD:src/a.js"), loaded: true, lines: [10, 10], branches: [0, 0], uncovered: "" });
  assert.deepEqual(Object.fromEntries(snapshot(repo).files.map((f) => [f.path, f.state])), { "src/a.js": "covered", "src/b.js": "covered" });
});

test("a stamp states below for a file under threshold and for one no suite loaded", async () => {
  const dir = tmp();
  const one = lcovFile(dir, "one.info", lcov("src/a.js", { n: 10, hit: 5 }));
  const repo = repoWith([suite("one", one)]);
  assert.equal((await measure(repo, { stamp: true })).exitCode, 0);
  assert.deepEqual(Object.fromEntries(snapshot(repo).files.map((f) => [f.path, f.state])), { "src/a.js": "below", "src/b.js": "below" });
});

test("measure without --stamp writes nothing into the repo", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js")))]);
  const r = await measure(repo);
  assert.equal(r.exitCode, 0);
  assert.equal(tree(repo), "");
  assert.deepEqual(r.files.map((f) => f.state), ["covered", "below"]);
});

test("a stamp is refused, with no file written, for each kind of dirt and each kind of bad suite", async () => {
  const dir = tmp();
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const garbage = path.join(dir, "garbage.info");
  fs.writeFileSync(garbage, "hello world\nnot lcov\n");
  const cases = {
    "dirty tracked file": {
      suites: [suite("one", good)],
      dirty: (r) => fs.appendFileSync(path.join(r, "src/a.js"), "x\n"),
      reason: /working tree is not clean/,
    },
    "untracked file": { suites: [suite("one", good)], dirty: (r) => fs.writeFileSync(path.join(r, "new.txt"), "x"), reason: /working tree is not clean/ },
    "edited plan": {
      suites: [suite("one", good)],
      dirty: (r) => fs.appendFileSync(path.join(r, ".tests-sync/plan.json"), "\n"),
      reason: /commit the plan first/,
    },
    "suite exits 1": { suites: [suite("one", good, 1)], reason: /one.*exit 1/ },
    "no lcov written": { suites: [suite("one", "-")], reason: /no lcov written/ },
    "empty lcov": { suites: [suite("one", "empty")], reason: /empty lcov/ },
    "garbage lcov": { suites: [suite("one", garbage)], reason: /unparsable lcov/ },
  };
  for (const [name, c] of Object.entries(cases)) {
    const repo = repoWith(c.suites);
    c.dirty?.(repo);
    const r = await measure(repo, { stamp: true });
    assert.equal(r.exitCode, 1, name);
    assert.match(`${r.report}\n${r.refused}`, c.reason, name);
    noSnapshot(repo);
  }
});

test("a stamp whose tracked files cannot be listed exits 2 and writes nothing, rather than a stamp with empty inputs", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"), lcov("src/b.js")))]);
  const head = git(repo, "rev-parse", "HEAD");
  const r = await measure(repo, { stamp: true, git: (root, args) => (args[0] === "ls-files" ? null : realGit(root, args)) });
  assert.equal(r.exitCode, 2);
  assert.equal(r.refused, `cannot list tracked files in ${repo}`);
  noSnapshot(repo);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
});

test("a stamp whose snapshot cannot be staged or committed is refused with exit 1, never reported as stamped", async () => {
  const REFUSED = "stamp refused: could not commit the snapshot";
  const dir = tmp();
  const stampable = () => repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"), lcov("src/b.js")))]);

  const hooked = stampable();
  const hooks = path.join(dir, "hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git(hooked, "config", "core.hooksPath", hooks);
  const head = git(hooked, "rev-parse", "HEAD");
  const rejected = await measure(hooked, { stamp: true });
  assert.equal(rejected.exitCode, 1);
  assert.equal(rejected.refused, REFUSED);
  assert.equal(git(hooked, "rev-parse", "HEAD"), head);

  // A re-stamp, because `git commit -- <path>` takes a tracked file without the add: only here does the add's own failure decide.
  const restamped = stampable();
  assert.equal((await measure(restamped, { stamp: true })).exitCode, 0);
  const stamped = git(restamped, "rev-parse", "HEAD");
  const unstaged = await measure(restamped, { stamp: true, git: (root, args) => (args[0] === "add" ? null : realGit(root, args)) });
  assert.equal(unstaged.exitCode, 1);
  assert.equal(unstaged.refused, REFUSED);
  assert.equal(git(restamped, "rev-parse", "HEAD"), stamped);
});

test("a commit hook that never returns is ended at the time limit: the stamp is refused, HEAD stays and no index.lock is left", { timeout: 30_000 }, async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"), lcov("src/b.js")))]);
  const hooks = path.join(dir, "hooks");
  const pidFile = path.join(dir, "pid");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\necho $$ > ${q(pidFile)}\nsleep 20\n`, { mode: 0o755 });
  git(repo, "config", "core.hooksPath", hooks);
  const head = git(repo, "rev-parse", "HEAD");
  const started = Date.now();
  const r = await measure(repo, { stamp: true, timeoutMs: 1500 });
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.equal(r.exitCode, 1);
  assert.match(r.refused, /^stamp refused: could not commit the snapshot \(timed out after /);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
  assert.equal(fs.existsSync(path.join(repo, ".git", "index.lock")), false);
  assert.equal(await goneSoon(Number(fs.readFileSync(pidFile, "utf8"))), true, "the hook is gone");
});

test("a post-commit hook past the time limit does not make a stamp that landed read as refused; the hook is named on stderr", { timeout: 30_000 }, async (t) => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"), lcov("src/b.js")))]);
  const hooks = path.join(dir, "hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "post-commit"), "#!/bin/sh\nsleep 20\n", { mode: 0o755 });
  git(repo, "config", "core.hooksPath", hooks);
  const said = [];
  t.mock.method(console, "error", (line) => void said.push(line));
  const r = await measure(repo, { stamp: true, timeoutMs: 1500 });
  assert.equal(r.refused, undefined);
  assert.equal(r.exitCode, 0);
  assert.match(git(repo, "log", "-1", "--format=%s"), /^test\(tests-sync\): stamp coverage at /);
  assert.equal(tree(repo), "");
  assert.equal(said.length, 1);
  assert.match(said[0], /^tests-sync: the snapshot is committed, but a hook that runs after the commit was ended \(timed out after [\d.]+ min\)$/);
});

test("git: a call that runs past its limit returns null, as any other failure does", { timeout: 30_000 }, () => {
  const repo = makeRepo({ "a.txt": "a\n" });
  const pidFile = path.join(tmp(), "pid");
  const monitor = path.join(path.dirname(pidFile), "fsmonitor");
  fs.writeFileSync(monitor, `#!/bin/sh\necho $$ > ${q(pidFile)}\nexec sleep 20\n`, { mode: 0o755 });
  git(repo, "config", "core.fsmonitor", monitor);
  const started = Date.now();
  try {
    assert.equal(realGit(repo, ["status"], { timeoutMs: 1000 }), null);
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  } finally {
    // The limit ends git, not what git started.
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    if (alive(pid)) process.kill(pid);
  }
});

test("a stamp taken from a subdirectory records the whole repo's test-side and config files as inputs, each with its git blob", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"), lcov("src/b.js")))], {
    plan: { config: ["package.json"] },
    files: { "src/a.test.js": "ta\n", "src/__snapshots__/a.snap": "sa\n", "test/fixtures/x.json": "{}\n", "package.json": '{"private":true}\n' },
  });
  const r = await measure(path.join(repo, "src"), { stamp: true });
  assert.equal(r.exitCode, 0, r.refused);
  const { inputs } = JSON.parse(fs.readFileSync(path.join(repo, ".tests-sync/snapshot.json"), "utf8"));
  assert.deepEqual(Object.keys(inputs), ["package.json", "src/__snapshots__/a.snap", "src/a.test.js", "test/fixtures/x.json"]);
  for (const [p, blob] of Object.entries(inputs)) assert.equal(blob, git(repo, "hash-object", p), p);
});

test("an untracked plan.json is refused with 'commit the plan first'", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js")))], {}, { commit: false });
  git(repo, "add", "src");
  git(repo, "commit", "-q", "-m", "sources");
  const r = await measure(repo, { stamp: true });
  assert.equal(r.exitCode, 1);
  assert.match(r.refused, /commit the plan first/);
  noSnapshot(repo);
});

test("a refused stamp still prints the full report before the reason", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"), lcov("src/b.js")))]);
  fs.writeFileSync(path.join(repo, "dirt.txt"), "x");
  const r = await measure(repo, { stamp: true });
  assert.equal(r.exitCode, 1);
  assert.match(r.report, /src\/a\.js/);
  assert.match(r.report, /src\/b\.js/);
  assert.match(r.report, /2\/2 covered/);
  assert.ok(r.refused);
});

test("measure without --stamp prints the report and exits 1 when a suite fails", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js"))), suite("two", "-", 1)]);
  const r = await measure(repo);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.suites, [{ name: "one", ok: true }, { name: "two", ok: false, reason: "exit 1" }]);
  assert.match(r.report, /src\/a\.js/);
  assert.match(r.report, /two.*exit 1/);
});

test("--setup runs plan.setup first; without it setup does not run; a failing setup stops everything", async () => {
  const dir = tmp();
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const marker = path.join(dir, "marker");
  const gated = { name: "gated", command: `test -f ${q(marker)} && node ${q(FAKE)} ${q(good)} {lcov}` };
  const repo = repoWith([gated], { plan: { setup: `touch ${q(marker)}` } });
  const without = await measure(repo);
  assert.equal(without.exitCode, 1);
  assert.equal(fs.existsSync(marker), false);
  const withSetup = await measure(repo, { setup: true });
  assert.equal(withSetup.exitCode, 0, withSetup.refused);
  assert.equal(fs.existsSync(marker), true);

  const ran = path.join(dir, "ran");
  const broken = repoWith([{ name: "s", command: `touch ${q(ran)} && node ${q(FAKE)} ${q(good)} {lcov}` }], { plan: { setup: "exit 3" } });
  const failed = await measure(broken, { setup: true });
  assert.equal(failed.exitCode, 1);
  assert.equal(fs.existsSync(ran), false);
});

// A shell command that never exits on its own: a background `sleep` that ignores SIGTERM (as a test runner's worker might), its pid written to `pidFile`.
const hangs = (pidFile) => `(trap '' TERM; exec sleep 60) & echo $! > ${q(pidFile)}; wait`;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const goneSoon = async (pid) => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
  return !alive(pid);
};

test("a suite past the time limit fails with timed out after …, and its whole process tree is killed", { timeout: 15_000 }, async () => {
  const dir = tmp();
  const pidFile = path.join(dir, "pid");
  const repo = repoWith([{ name: "hang", command: `${hangs(pidFile)} # {lcov}` }]);
  const started = Date.now();
  const r = await measure(repo, { timeoutMs: 1000 });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.suites, [{ name: "hang", ok: false, reason: `timed out after ${1000 / 60_000} min` }]);
  assert.equal(await goneSoon(Number(fs.readFileSync(pidFile, "utf8"))), true, "the background sleep is gone");
});

test("the plan's timeoutMinutes bounds a suite when no timeoutMs is passed", { timeout: 15_000 }, async (t) => {
  // The plan takes whole minutes only, so its one minute passes in 300 ms here. Every other delay is real: a limit that ignores the plan lets the suite end.
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => real(fn, ms === 60_000 ? 300 : ms, ...args));
  const repo = repoWith([{ name: "slow", command: "sleep 5 # {lcov}" }], { plan: { timeoutMinutes: 1 } });
  const r = await measure(repo);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.suites, [{ name: "slow", ok: false, reason: "timed out after 1 min" }]);
});

test("a setup past the time limit refuses with setup failed (timed out …), and no suite runs", { timeout: 15_000 }, async () => {
  const dir = tmp();
  const pidFile = path.join(dir, "pid");
  const ran = path.join(dir, "ran");
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const repo = repoWith([{ name: "s", command: `touch ${q(ran)} && node ${q(FAKE)} ${q(good)} {lcov}` }], { plan: { setup: hangs(pidFile) } });
  const r = await measure(repo, { setup: true, timeoutMs: 1000 });
  assert.equal(r.exitCode, 1);
  assert.match(r.refused, /^setup failed \(timed out after [\d.]+ min\)$/);
  assert.equal(fs.existsSync(ran), false);
  assert.equal(await goneSoon(Number(fs.readFileSync(pidFile, "utf8"))), true, "the background sleep is gone");
});

test("exact lines: 796/1000 prints 79% with branches n/a, and the summary reads covered/total", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js", { n: 1000, hit: 796 }), lcov("src/b.js")))]);
  const r = await measure(repo);
  const row = r.report.split("\n").find((l) => l.startsWith("src/a.js"));
  assert.match(row, /79% \/ n\/a/);
  assert.match(row, /below/);
  assert.match(r.report, /^1\/2 covered$/m);
});

test("the report prints a real branch percentage beside the line percentage", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js", { b: 3, bhit: 1 }), lcov("src/b.js", { b: 4, bhit: 3 })))]);
  const rows = (await measure(repo)).report.split("\n");
  assert.ok(rows.includes("src/a.js  below  100% / 33%  1"), rows.join("\n"));
  assert.ok(rows.includes("src/b.js  covered  100% / 75%  1"), rows.join("\n"));
});

test("a snapshot already dirty in the tree does not block a re-stamp", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js")))]);
  assert.equal((await measure(repo, { stamp: true })).exitCode, 0);
  fs.appendFileSync(path.join(repo, ".tests-sync/snapshot.json"), "\n");
  const r = await measure(repo, { stamp: true });
  assert.equal(r.exitCode, 0, r.refused);
  assert.equal(tree(repo), "");
});

test("--json writes { schema, commit, suites, files }; a path inside the repo exits 2 before any suite runs", async () => {
  const dir = tmp();
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const ran = path.join(dir, "ran");
  const repo = repoWith([{ name: "s", command: `touch ${q(ran)} && node ${q(FAKE)} ${q(good)} {lcov}` }]);
  const out = path.join(dir, "out.json");
  assert.equal((await measure(repo, { json: out })).exitCode, 0);
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(written.schema, 1);
  assert.equal(written.commit, git(repo, "rev-parse", "HEAD"));
  assert.deepEqual(written.suites, [{ name: "s", ok: true }]);
  const { files } = written;
  assert.deepEqual(files.map((f) => f.path), ["src/a.js", "src/b.js"]);
  assert.deepEqual(files[0].lines, [10, 10]);

  fs.rmSync(ran);
  const inside = await measure(repo, { json: path.join(repo, "out.json") });
  assert.equal(inside.exitCode, 2);
  assert.equal(fs.existsSync(ran), false);
  assert.equal(fs.existsSync(path.join(repo, "out.json")), false);
});

test("--json through the CLI takes a device, a process substitution and a link, and still prints the report", () => {
  const dir = tmp();
  const repo = repoWith([suite("s", lcovFile(dir, "good.info", lcov("src/a.js")))]);
  const real = path.join(dir, "real.json");
  const link = path.join(dir, "link.json");
  const piped = path.join(dir, "piped.json");
  fs.writeFileSync(real, "stale");
  fs.symlinkSync("real.json", link);
  const targets = { pipe: `>(cat > ${q(piped)})`, link: q(link), ...(process.getuid?.() === 0 ? {} : { device: "/dev/null" }) };
  for (const [name, target] of Object.entries(targets)) {
    // spawnSync returns once stderr is closed, and the substitution's cat holds it open until its file is written.
    const r = spawnSync("bash", ["-c", `${q(process.execPath)} ${q(CLI)} measure --json ${target}`], { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.match(r.stdout, /^src\/a\.js/m, name);
  }
  assert.equal(JSON.parse(fs.readFileSync(piped, "utf8")).schema, 1);
  assert.equal(JSON.parse(fs.readFileSync(real, "utf8")).schema, 1);
  assert.equal(fs.readlinkSync(link), "real.json");
  assert.ok(fs.statSync("/dev/null").isCharacterDevice());
});

test("a red suite is ok:false with its error in the --json file", async () => {
  const dir = tmp();
  const info = lcovFile(dir, "one.info", lcov("src/a.js"));
  const repo = repoWith([
    { name: "good", command: `node ${q(FAKE)} ${q(info)} {lcov}` },
    { name: "bad", command: `node ${q(FAKE)} ${q(info)} {lcov} 1` },
  ]);
  const out = path.join(dir, "out.json");
  assert.equal((await measure(repo, { json: out })).exitCode, 1);
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(written.suites, [{ name: "good", ok: true }, { name: "bad", ok: false, error: "exit 1" }]);
});

test("no plan and a malformed plan exit 2; outside a repo exits 2", async () => {
  const bare = makeRepo({ "src/a.js": "a\n" });
  const none = await measure(bare);
  assert.equal(none.exitCode, 2);
  assert.equal(none.refused, "no .tests-sync/plan.json — run /tests-sync to bootstrap one");
  const bad = makeRepo({ ".tests-sync/plan.json": "{" });
  const r = await measure(bad);
  assert.equal(r.exitCode, 2);
  assert.match(r.refused, /^tests-sync: plan\.json: /);
  const outside = await measure(tmp());
  assert.equal(outside.exitCode, 2);
  assert.equal(outside.refused, "not a git repository");
});

test("the CLI exits 2 with one usage line on an unknown flag, and keeps suite stdout off its own stdout", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js")))]);
  const bad = spawnSync("node", [CLI, "measure", "--bogus"], { cwd: repo, encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^usage: /);
  const noValue = spawnSync("node", [CLI, "measure", "--json"], { cwd: repo, encoding: "utf8" });
  assert.equal(noValue.status, 2);
  const noCmd = spawnSync("node", [CLI], { cwd: repo, encoding: "utf8" });
  assert.equal(noCmd.status, 2);

  const chatty = repoWith([{ name: "s", command: `echo SUITE-NOISE; node ${q(FAKE)} ${q(path.join(dir, "one.info"))} {lcov}` }]);
  const ok = spawnSync("node", [CLI, "measure"], { cwd: chatty, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout, /SUITE-NOISE/);
  assert.match(ok.stdout, /src\/a\.js/);
  assert.match(ok.stderr, /SUITE-NOISE/);
});

test("a TMPDIR whose name contains a space still stamps", async () => {
  const dir = tmp();
  const spaced = path.join(dir, "a b");
  fs.mkdirSync(spaced);
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js")))]);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = spaced;
  try {
    const r = await measure(repo, { stamp: true });
    assert.equal(r.exitCode, 0, r.refused);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
  assert.deepEqual(fs.readdirSync(spaced), []);
});

test("report rows run worst first: below 40% before below 70% before covered", async () => {
  const dir = tmp();
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", lcov("src/a.js", { hit: 10 }), lcov("src/b.js", { hit: 7 }), lcov("src/c.js", { hit: 4 })))], {
    files: { "src/c.js": "c\n" },
  });
  const r = await measure(repo);
  const order = r.report.split("\n").filter((l) => l.startsWith("src/")).map((l) => l.split(/\s+/)[0]);
  assert.deepEqual(order, ["src/c.js", "src/b.js", "src/a.js"]);
});

test("--json is judged where the write would really end: past a link into the repo or a missing folder it exits 2 before any suite runs", async () => {
  const dir = tmp();
  const ran = path.join(dir, "ran");
  const repo = repoWith([{ name: "s", command: `touch ${q(ran)} {lcov}` }]);
  fs.symlinkSync(path.join(repo, "src"), path.join(dir, "ln"));
  fs.symlinkSync(path.join(repo, "made.json"), path.join(dir, "dangling"));
  fs.symlinkSync(path.join(repo, "..cov.json"), path.join(dir, "to-dots"));
  fs.writeFileSync(path.join(dir, "out.json"), "mine");
  for (const [json, why] of [
    [path.join(repo, "..cov.json"), /outside the repository/],
    [path.join(dir, "to-dots"), /outside the repository/],
    [path.join(dir, "out.json") + "/", /^tests-sync: --json: cannot write .*names a folder/],
    [`${dir}/ln/../out.json`, /outside the repository/],
    [path.join(dir, "dangling"), /outside the repository/],
    [`${dir}/nope/../out.json`, /^tests-sync: --json: cannot write .*ENOENT/],
  ]) {
    const r = await measure(repo, { json });
    assert.equal(r.exitCode, 2, json);
    assert.match(r.refused, why, json);
  }
  assert.equal(fs.existsSync(ran), false);
  assert.equal(fs.readFileSync(path.join(dir, "out.json"), "utf8"), "mine");
  assert.equal(git(repo, "status", "--porcelain"), "");
});

test("--json into a directory that does not exist exits 2 before any suite runs", async () => {
  const dir = tmp();
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const ran = path.join(dir, "ran");
  const repo = repoWith([{ name: "s", command: `touch ${q(ran)} && node ${q(FAKE)} ${q(good)} {lcov}` }]);
  const out = path.join(dir, "no-such-dir", "out.json");
  const r = spawnSync(process.execPath, [CLI, "measure", "--json", out], { cwd: repo, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^tests-sync: .*--json/m);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
  assert.equal(fs.existsSync(ran), false);
  assert.equal(fs.existsSync(path.dirname(out)), false);
});

test("rows with equal state and line % are ordered by branch %, then path", async () => {
  const dir = tmp();
  const rec = (f, bhit) => lcov(f, { hit: 10, b: 10, bhit });
  const repo = repoWith([suite("one", lcovFile(dir, "one.info", rec("src/a.js", 9), rec("src/b.js", 5), rec("src/c.js", 5), rec("src/d.js", 7)))], {
    files: { "src/c.js": "c\n", "src/d.js": "d\n" },
    plan: { threshold: { lines: 80, branches: 99 } },
  });
  const r = await measure(repo);
  const order = r.report.split("\n").filter((l) => l.startsWith("src/")).map((l) => l.split(/\s+/)[0]);
  assert.deepEqual(order, ["src/b.js", "src/c.js", "src/d.js", "src/a.js"]);
});

// Runs `fn` with this process's TMPDIR at `dir`, so what a run leaves in the temp folder can be listed.
async function withTmpdir(dir, fn) {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
}

test("what a suite leaves in its temp folder is removed, whether the suite is green, red or timed out", { timeout: 15_000 }, async () => {
  const dir = tmp();
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const seen = path.join(dir, "seen");
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const litter = `mkdir -p "$TMPDIR/fixture-x/deep" && echo "$TMPDIR" >> ${q(seen)}`;
  const repo = repoWith([
    { name: "green", command: `${litter} && node ${q(FAKE)} ${q(good)} {lcov}` },
    { name: "red", command: `${litter} && node ${q(FAKE)} ${q(good)} {lcov} 3` },
    { name: "hang", command: `${litter}; sleep 60 # {lcov}` },
  ]);
  const r = await withTmpdir(root, () => measure(repo, { timeoutMs: 1500 }));
  assert.deepEqual(r.suites.map((s) => s.ok), [true, false, false]);
  const used = fs.readFileSync(seen, "utf8").trim().split("\n");
  assert.equal(new Set(used).size, 3, "each suite has a folder of its own");
  for (const d of used) assert.equal(path.dirname(d), root);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("setup keeps the real temp folder", async () => {
  const dir = tmp();
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const good = lcovFile(dir, "good.info", lcov("src/a.js"));
  const repo = repoWith([suite("s", good)], { plan: { setup: 'touch "$TMPDIR/from-setup"' } });
  const r = await withTmpdir(root, () => measure(repo, { setup: true }));
  assert.equal(r.exitCode, 0, r.refused);
  assert.deepEqual(fs.readdirSync(root), ["from-setup"]);
});

test("the CLI told to stop leaves nothing in the temp folder", { timeout: 15_000 }, async () => {
  const dir = tmp();
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const ready = path.join(dir, "ready");
  const repo = repoWith([{ name: "hang", command: `mkdir "$TMPDIR/fixture-x" && touch ${q(ready)}; sleep 60 # {lcov}` }]);
  const child = spawn(process.execPath, [CLI, "measure"], { cwd: repo, env: { ...process.env, TMPDIR: root }, stdio: "ignore" });
  const closed = new Promise((res) => child.once("close", res));
  for (let i = 0; i < 200 && !fs.existsSync(ready); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(fs.existsSync(ready), true, "the suite started");
  child.kill("SIGTERM");
  assert.equal(await closed, 143);
  assert.deepEqual(fs.readdirSync(root), []);
});
