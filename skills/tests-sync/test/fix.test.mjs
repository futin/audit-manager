import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { relativeInside } from "../../audit/path-inside.mjs";
import { coverageGain, guard, runTests, shellQuote } from "../tools/fix.mjs";
import { main } from "../tools/tests-sync.mjs";
import { commitAll, git, makeRepo } from "./helpers.mjs";

const scratch = [];
after(() => {
  for (const d of scratch) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-fix-")));
  scratch.push(d);
  return d;
};

test("shellQuote single-quotes a path and escapes an embedded quote", () => {
  assert.equal(shellQuote("a.mjs"), "'a.mjs'");
  assert.equal(shellQuote("a b.mjs"), "'a b.mjs'");
  assert.equal(shellQuote("it's.mjs"), `'it'\\''s.mjs'`);
});

const planOf = (...suites) => ({ suites, config: [], threshold: { lines: 80, branches: 70 } });
const unitTests = ["test/**/*.test.mjs"];

/** Suite commands that write each argument on its own line to a file per suite, and `given(name)`, which reads that back. */
function recorder() {
  const dir = tmp();
  const file = (name) => path.join(dir, name);
  return {
    writes: (name, args) => `printf '%s\\n' ${args} > ${shellQuote(file(name))}`,
    given: (name) => fs.readFileSync(file(name), "utf8").trimEnd().split("\n"),
  };
}

test("runTests gives a scoped suite each file it covers as one argument, and one file to every suite that matches", async () => {
  const { writes, given } = recorder();
  const scoped = (name, tests) => ({ name, command: "exit 1 # {lcov}", tests, scoped: writes(name, "{files}") });
  const r = await runTests(makeRepo({ "a.txt": "x\n" }), planOf(scoped("unit", unitTests), scoped("unit2", ["test/a*.test.mjs"])), ["test/a.test.mjs", "test/b c.test.mjs"]);
  assert.deepEqual(r, { exitCode: 0, runs: [{ suite: "unit", ok: true }, { suite: "unit2", ok: true }], dropped: [] });
  assert.deepEqual(given("unit"), ["test/a.test.mjs", "test/b c.test.mjs"]);
  assert.deepEqual(given("unit2"), ["test/a.test.mjs"]);
});

test("runTests runs a suite without `scoped` or `tests` in full, its {lcov} in a temp folder it removes, and drops what no suite runs", async () => {
  const { writes, given } = recorder();
  const unit = { name: "unit", command: "exit 1 # {lcov}", tests: unitTests, scoped: writes("unit", "{files}") };
  const app = { name: "app", command: writes("app", "{lcov}"), tests: ["web/**/*.test.tsx"] };
  const misc = { name: "misc", command: writes("misc", "{lcov}") };
  const files = ["test/a b.test.mjs", "web/x.test.tsx", "other/z.test.js"];
  const repo = makeRepo({ "a.txt": "x\n" });

  const all = await runTests(repo, planOf(unit, app, misc), files);
  assert.deepEqual(all, { exitCode: 0, runs: ["unit", "app", "misc"].map((suite) => ({ suite, ok: true })), dropped: [] });
  assert.deepEqual(given("unit"), ["test/a b.test.mjs"]);
  for (const name of ["app", "misc"]) {
    const [lcov, ...more] = given(name);
    assert.deepEqual(more, [], name);
    assert.ok(path.isAbsolute(lcov), lcov);
    assert.equal(path.basename(lcov), "lcov.info");
    const folder = path.dirname(lcov);
    assert.ok(!fs.existsSync(folder), `${folder} is left behind`);
    // The folder is gone, so its parent is resolved instead.
    const resolved = path.join(fs.realpathSync(path.dirname(folder)), path.basename(folder));
    assert.equal(relativeInside(fs.realpathSync(repo), resolved), null, `${lcov} is inside the repo`);
  }

  const without = await runTests(repo, planOf(unit, app), files);
  assert.deepEqual(without, { exitCode: 1, runs: [{ suite: "unit", ok: true }, { suite: "app", ok: true }], dropped: ["no suite runs other/z.test.js"] });
});

// Plain scripts, not node:test files: a nested `node --test` inside this suite's own run would be skipped as a recursive run().
const PASS = "process.exit(0);\n";
const FAIL = "process.exit(1);\n";
const PLAN = (config = []) =>
  JSON.stringify({
    schema: 1,
    suites: [{ name: "unit", command: "node -e 0 {lcov}", tests: ["test/**/*.test.mjs"], scoped: "for f in {files}; do node \"$f\" || exit 1; done" }],
    sources: ["src/**/*.mjs"],
    config,
  });

test("runTests: green is exit 0, red is exit 1 naming the suite, an unrun file is dropped", async () => {
  const repo = makeRepo({ ".tests-sync/plan.json": PLAN(), "test/ok.test.mjs": PASS, "test/bad.test.mjs": FAIL, "src/a.mjs": "x\n" });
  const plan = JSON.parse(PLAN());

  const green = await runTests(repo, plan, ["test/ok.test.mjs"]);
  assert.equal(green.exitCode, 0);
  assert.deepEqual(green.runs, [{ suite: "unit", ok: true }]);

  const red = await runTests(repo, plan, ["test/ok.test.mjs", "test/bad.test.mjs"]);
  assert.equal(red.exitCode, 1);
  assert.equal(red.runs[0].ok, false);
  assert.match(red.runs[0].reason, /exit 1/);

  const dropped = await runTests(repo, plan, ["docs/z.test.js"]);
  assert.equal(dropped.exitCode, 1);
  assert.deepEqual(dropped.dropped, ["no suite runs docs/z.test.js"]);
});

test("runTests: a run past the time limit is red with a timed out reason", { timeout: 15_000 }, async () => {
  const plan = { suites: [{ name: "hang", command: "node -e 'setTimeout(() => {}, 30000)' # {lcov}" }] };
  const repo = makeRepo({ "a.txt": "x\n" });
  const started = Date.now();
  const r = await runTests(repo, plan, ["test/any.test.mjs"], { timeoutMs: 500 });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.runs, [{ suite: "hang", ok: false, reason: `timed out after ${500 / 60_000} min` }]);
});

test("runTests: the plan's timeoutMinutes bounds a run when no timeoutMs is passed", { timeout: 15_000 }, async () => {
  // Ends green by itself after 5 s, so a limit that ignores the plan shows as an ok run. The plan parser takes whole minutes only; runTests does not check.
  const plan = { timeoutMinutes: 0.005, suites: [{ name: "slow", command: "sleep 5 # {lcov}" }] };
  const r = await runTests(makeRepo({ "a.txt": "x\n" }), plan, ["test/any.test.mjs"]);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.runs, [{ suite: "slow", ok: false, reason: "timed out after 0.005 min" }]);
});

test("runTests removes what a scoped run leaves in its temp folder", async () => {
  const dir = tmp();
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const seen = path.join(dir, "seen");
  const scoped = `mkdir "$TMPDIR/fixture-x" && echo "$TMPDIR" > ${shellQuote(seen)} # {files}`;
  const litter = { name: "unit", command: "true {lcov}", tests: ["test/**/*.test.mjs"], scoped };
  const repo = makeRepo({ "test/any.test.mjs": "" });
  const before = process.env.TMPDIR;
  process.env.TMPDIR = root;
  try {
    const r = await runTests(repo, planOf(litter), ["test/any.test.mjs"]);
    assert.equal(r.exitCode, 0);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
  assert.equal(path.dirname(fs.readFileSync(seen, "utf8").trim()), root);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("coverageGain compares hit counts and reports an absent path", () => {
  const rows = (lines, branches) => ({ files: [{ path: "a.mjs", loaded: true, lines, branches }] });
  assert.deepEqual(coverageGain(rows([5, 10], [2, 4]), rows([6, 10], [2, 4]), "a.mjs"), { lines: "up", branches: "same", gained: true });
  assert.deepEqual(coverageGain(rows([5, 10], [2, 4]), rows([5, 10], [3, 4]), "a.mjs"), { lines: "same", branches: "up", gained: true });
  assert.deepEqual(coverageGain(rows([5, 10], [2, 4]), rows([5, 10], [2, 4]), "a.mjs"), { lines: "same", branches: "same", gained: false });
  assert.deepEqual(coverageGain(rows([5, 10], [2, 4]), rows([4, 10], [2, 4]), "a.mjs"), { lines: "down", branches: "same", gained: false });
  assert.deepEqual(coverageGain(rows([5, 10], [2, 4]), { files: [] }, "a.mjs"), { absent: true });
});

test("coverageGain over two instrumenters: branches are up when the hit count or the exact ratio rose, down when neither rose and one fell", () => {
  const rows = (branches) => ({ files: [{ path: "a.mjs", loaded: true, lines: [5, 10], branches }] });
  const gain = (was, now) => coverageGain(rows(was), rows(now), "a.mjs");
  // Jest's 30 of 40 stood for the file; the new test lifted V8's own count of the same branches from 10 to 18 of 20.
  assert.deepEqual(gain([30, 40], [18, 20]), { lines: "same", branches: "up", gained: true });
  assert.deepEqual(gain([10, 20], [14, 30]), { lines: "same", branches: "up", gained: true });
  assert.deepEqual(gain([30, 40], [29, 40]), { lines: "same", branches: "down", gained: false });
  assert.deepEqual(gain([30, 40], [30, 41]), { lines: "same", branches: "down", gained: false });
  assert.deepEqual(gain([2, 4], [2, 4]), { lines: "same", branches: "same", gained: false });
  assert.deepEqual(gain([15, 20], [30, 40]), { lines: "same", branches: "up", gained: true });
  assert.equal(coverageGain({ files: [] }, rows([0, 0]), "a.mjs").branches, "same");
});

test("coverageGain counts a path missing from the baseline as 0 hits", () => {
  const fresh = { files: [{ path: "a.mjs", loaded: true, lines: [3, 10], branches: [0, 4] }] };
  assert.deepEqual(coverageGain({ files: [] }, fresh, "a.mjs"), { lines: "up", branches: "same", gained: true });
  assert.deepEqual(coverageGain({ files: [{ path: "other.mjs", lines: [9, 10], branches: [9, 10] }] }, fresh, "a.mjs"), { lines: "up", branches: "same", gained: true });
  const none = { files: [{ path: "a.mjs", loaded: true, lines: [0, 10], branches: [0, 4] }] };
  assert.deepEqual(coverageGain({ files: [] }, none, "a.mjs"), { lines: "same", branches: "same", gained: false });
});

const guardRepo = (config) =>
  makeRepo({
    ".tests-sync/plan.json": PLAN(config),
    ".tests-sync/snapshot.json": "{}\n",
    "test/a.test.mjs": PASS,
    "test/setup.mjs": "x\n",
    "src/a.mjs": "a\n",
    "src/b.mjs": "b\n",
    "package.json": "{}\n",
  });
const edit = (repo, rel, content = "changed\n") => fs.writeFileSync(path.join(repo, rel), content);

test("guard allows test-side edits and untracked fixtures, refuses everything else", () => {
  const repo = guardRepo(["package.json", "test/setup.mjs"]);
  edit(repo, "test/a.test.mjs");
  assert.deepEqual(guard(repo, {}), { ok: true, refused: [] });
  fs.mkdirSync(path.join(repo, "test/fixtures"), { recursive: true });
  edit(repo, "test/fixtures/x.json", "{}\n");
  assert.equal(guard(repo, {}).ok, true);

  edit(repo, "src/a.mjs");
  assert.deepEqual(guard(repo, {}), { ok: false, refused: ["src/a.mjs"] });
  git(repo, "checkout", "src/a.mjs");

  for (const rel of [".tests-sync/plan.json", "package.json", "test/setup.mjs"]) {
    edit(repo, rel, rel === ".tests-sync/plan.json" ? `${PLAN(["package.json", "test/setup.mjs"])}\n` : undefined);
    assert.deepEqual(guard(repo, {}).refused, [rel], rel);
    git(repo, "checkout", rel);
  }
});

test("guard reads a config entry as a glob: it refuses a test-side file the glob matches", () => {
  const repo = guardRepo(["**/setup.*"]);
  edit(repo, "test/setup.mjs");
  edit(repo, "test/a.test.mjs");
  assert.deepEqual(guard(repo, {}), { ok: false, refused: ["test/setup.mjs"] });
});

test("guard refuses a deletion and both sides of a rename", () => {
  const repo = guardRepo([]);
  fs.rmSync(path.join(repo, "src/b.mjs"));
  assert.deepEqual(guard(repo, {}).refused, ["src/b.mjs"]);
  git(repo, "checkout", "src/b.mjs");
  git(repo, "mv", "src/a.mjs", "test/a.mjs");
  assert.deepEqual(guard(repo, {}).refused, ["src/a.mjs"]);
});

test("guard with a broken plan.json still diffs: refuses plan.json and every non-test-side path, exit 1", async () => {
  const repo = guardRepo(["test/setup.mjs"]);
  edit(repo, ".tests-sync/plan.json", "{ not json");
  edit(repo, "src/a.mjs");
  edit(repo, "test/a.test.mjs");
  edit(repo, "test/setup.mjs");
  assert.deepEqual(guard(repo, {}), { ok: false, refused: [".tests-sync/plan.json", "src/a.mjs", "test/setup.mjs"] });
  process.chdir(repo);
  const r = await capture(["guard"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, ".tests-sync/plan.json\nsrc/a.mjs\ntest/setup.mjs\n");
});

test("guard with a deleted plan.json still diffs and exits 1", async () => {
  const repo = guardRepo([]);
  fs.rmSync(path.join(repo, ".tests-sync/plan.json"));
  edit(repo, "src/a.mjs");
  assert.deepEqual(guard(repo, {}), { ok: false, refused: [".tests-sync/plan.json", "src/a.mjs"] });
  process.chdir(repo);
  const r = await capture(["guard"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, ".tests-sync/plan.json\nsrc/a.mjs\n");
});

test("guard: the snapshot is allowed unless --round; --base diffs against a ref", () => {
  const repo = guardRepo([]);
  edit(repo, ".tests-sync/snapshot.json");
  assert.equal(guard(repo, {}).ok, true);
  assert.deepEqual(guard(repo, { round: true }).refused, [".tests-sync/snapshot.json"]);
  git(repo, "checkout", ".tests-sync/snapshot.json");
  edit(repo, "src/a.mjs");
  commitAll(repo, "src change");
  assert.equal(guard(repo, {}).ok, true);
  assert.deepEqual(guard(repo, { base: "HEAD~1" }).refused, ["src/a.mjs"]);
});

const capture = async (argv) => {
  let out = "";
  let err = "";
  const o = console.log;
  const e = console.error;
  console.log = (...a) => (out += `${a.join(" ")}\n`);
  console.error = (...a) => (err += `${a.join(" ")}\n`);
  const cwd = process.cwd();
  try {
    return { code: await main(argv), out, err };
  } finally {
    console.log = o;
    console.error = e;
    process.chdir(cwd);
  }
};

test("CLI: run-tests with no files exits 2", async () => {
  process.chdir(guardRepo([]));
  assert.equal((await capture(["run-tests"])).code, 2);
});

test("CLI: run-tests runs the covering suite, exit 0", async () => {
  const repo = makeRepo({ ".tests-sync/plan.json": PLAN(), "test/ok.test.mjs": PASS });
  process.chdir(repo);
  assert.equal((await capture(["run-tests", "test/ok.test.mjs"])).code, 0);
});

test("CLI: run-tests exits 1 on a red suite and names it FAILED", async () => {
  process.chdir(makeRepo({ ".tests-sync/plan.json": PLAN(), "test/bad.test.mjs": FAIL }));
  const r = await capture(["run-tests", "test/bad.test.mjs"]);
  assert.equal(r.code, 1);
  assert.equal(r.err, "run-tests: unit: FAILED (exit 1)\n");
});

test("CLI: run-tests exits 1 on a file no suite runs, beside a green one, and names it", async () => {
  process.chdir(makeRepo({ ".tests-sync/plan.json": PLAN(), "test/ok.test.mjs": PASS }));
  const r = await capture(["run-tests", "test/ok.test.mjs", "docs/z.test.js"]);
  assert.equal(r.code, 1);
  assert.equal(r.err, "run-tests: unit: ok\nrun-tests: no suite runs docs/z.test.js\n");
});

test("CLI: guard prints the refused path and exits 1", async () => {
  const repo = guardRepo([]);
  edit(repo, "src/a.mjs");
  process.chdir(repo);
  const r = await capture(["guard"]);
  assert.equal(r.code, 1);
  assert.equal(r.out, "src/a.mjs\n");
  git(repo, "checkout", "src/a.mjs");
  assert.equal((await capture(["guard"])).code, 0);
});

test("CLI: guard --round refuses a changed snapshot, which guard alone allows", async () => {
  const repo = guardRepo([]);
  edit(repo, ".tests-sync/snapshot.json");
  process.chdir(repo);
  const round = await capture(["guard", "--round"]);
  assert.equal(round.code, 1);
  assert.equal(round.out, ".tests-sync/snapshot.json\n");
  process.chdir(repo);
  assert.equal((await capture(["guard"])).code, 0);
});

test("CLI: gain prints JSON per path and exits 2 on an unusable file", async () => {
  const dir = tmp();
  const cov = (hit) => path.join(dir, `cov${hit}.json`);
  for (const hit of [1, 2]) fs.writeFileSync(cov(hit), JSON.stringify({ schema: 1, files: [{ path: "a.mjs", lines: [hit, 4], branches: [0, 0] }] }));
  const ok = await capture(["gain", "--baseline", cov(1), "--fresh", cov(2), "a.mjs", "b.mjs"]);
  assert.equal(ok.code, 0);
  assert.deepEqual(JSON.parse(ok.out), { "a.mjs": { lines: "up", branches: "same", gained: true }, "b.mjs": { absent: true } });
  const bad = await capture(["gain", "--baseline", path.join(dir, "nope.json"), "--fresh", cov(2), "a.mjs"]);
  assert.equal(bad.code, 2);
});

test("CLI: guard exits 2 with a usage message for a base it cannot diff against, for a positional, and outside a repository", async () => {
  const repo = guardRepo([]);
  process.chdir(repo);
  const badBase = await capture(["guard", "--base", "no-such-ref"]);
  assert.equal(badBase.code, 2);
  assert.match(badBase.err, /cannot diff against no-such-ref/);
  const positional = await capture(["guard", "src/a.mjs"]);
  assert.equal(positional.code, 2);
  assert.match(positional.err, /usage: tests-sync\.mjs guard/);
  process.chdir(tmp());
  assert.equal((await capture(["guard"])).code, 2);
});

test("guard throws FixUsage for a base it cannot diff against", () => {
  const repo = guardRepo([]);
  assert.throws(() => guard(repo, { base: "no-such-ref" }), (e) => e.name === "FixUsage" && /cannot diff against no-such-ref/.test(e.message));
});

test("CLI: gain exits 2 on a missing --fresh, a missing --baseline, no paths, and JSON of the wrong shape", async () => {
  const dir = tmp();
  const good = path.join(dir, "good.json");
  fs.writeFileSync(good, JSON.stringify({ schema: 1, files: [{ path: "a.mjs", lines: [1, 4], branches: [0, 0] }] }));
  const usage = /usage: tests-sync\.mjs gain/;
  const noFresh = await capture(["gain", "--baseline", good, "a.mjs"]);
  assert.equal(noFresh.code, 2);
  assert.match(noFresh.err, usage);
  const noBaseline = await capture(["gain", "--fresh", good, "a.mjs"]);
  assert.equal(noBaseline.code, 2);
  assert.match(noBaseline.err, usage);
  const noPaths = await capture(["gain", "--baseline", good, "--fresh", good]);
  assert.equal(noPaths.code, 2);
  assert.match(noPaths.err, usage);

  const shapes = { array: "[]", noFiles: JSON.stringify({ schema: 1 }), filesNotArray: JSON.stringify({ files: {} }), nul: "null", notJson: "{ nope" };
  for (const [name, content] of Object.entries(shapes)) {
    const bad = path.join(dir, `${name}.json`);
    fs.writeFileSync(bad, content);
    const asFresh = await capture(["gain", "--baseline", good, "--fresh", bad, "a.mjs"]);
    assert.equal(asFresh.code, 2, name);
    assert.match(asFresh.err, /--fresh: .*(measure --json shape|not valid JSON)/, name);
    assert.equal(asFresh.out, "", name);
    const asBase = await capture(["gain", "--baseline", bad, "--fresh", good, "a.mjs"]);
    assert.equal(asBase.code, 2, name);
    assert.match(asBase.err, /--baseline: /, name);
  }
});
