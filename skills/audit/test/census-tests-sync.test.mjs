import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// One top-level import of each: both modules load in this one process (the census imports the checker itself).
import { runCensus } from "../census.mjs";
import { measure } from "../../tests-sync/tools/tests-sync.mjs";
import { makeTestsSyncRepo, makeTmpRepo } from "./helpers.mjs";

const CENSUS_PATH = fileURLToPath(new URL("../census.mjs", import.meta.url));
const KEYS = ["runners", "sourceFileCount", "testDirs", "testFileCount", "zeroTestDirs"];
const THRESHOLD = { lines: 80, branches: 70 };

const git = (repo, ...args) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (repo, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `edit ${rel}`);
};
const tmpDir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-ts-out-")));
const states = (t) => t.coverage.map((r) => [r.path, r.state, r.why]);
const jsonOut = async (repo) => {
  const json = path.join(tmpDir(), "m.json");
  const m = await measure(repo, { json });
  assert.equal(m.exitCode, 0, m.refused);
  return json;
};

test("no plan: the tests section has exactly today's keys", () => {
  const { dir } = makeTmpRepo({ git: true });
  assert.deepEqual(Object.keys(runCensus(dir).tests).sort(), KEYS);
  assert.deepEqual(Object.keys(runCensus(dir, { testsSync: null }).tests).sort(), KEYS);
});

test("plan + stamp: plan and coverage", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  const stampedHead = git(repo, "rev-parse", "HEAD~1");
  const { tests } = runCensus(repo);
  assert.deepEqual(tests.plan, {
    path: ".tests-sync/plan.json",
    measured: stampedHead,
    planChanged: false,
    inputsChanged: [],
    inputsChangedCount: 0,
    suitesFailed: [],
    threshold: THRESHOLD,
    counts: { covered: 1, below: 1, stale: 0, unmeasured: 0 },
  });
  assert.equal("source" in tests.plan, false);
  assert.deepEqual(
    tests.coverage.map((r) => [r.path, r.state]),
    [
      ["src/a.js", "covered"],
      ["src/b.js", "below"],
    ],
  );
  assert.deepEqual(tests.coverage[1].uncovered, "6-10");
});

test("plan, no snapshot: measured null, every row unmeasured/no-snapshot", async () => {
  const { repo } = await makeTestsSyncRepo();
  const { tests } = runCensus(repo);
  assert.equal(tests.plan.measured, null);
  assert.equal(tests.plan.planChanged, false);
  assert.deepEqual(tests.plan.inputsChanged, []);
  assert.equal(tests.plan.inputsChangedCount, 0);
  assert.deepEqual(tests.plan.suitesFailed, []);
  assert.deepEqual(tests.plan.counts, { covered: 0, below: 0, stale: 0, unmeasured: 2 });
  assert.equal("snapshotError" in tests.plan, false);
  assert.deepEqual(states(tests), [
    ["src/a.js", "unmeasured", "no-snapshot"],
    ["src/b.js", "unmeasured", "no-snapshot"],
  ]);
});

test("editing a source after the stamp: stale/source", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  commit(repo, "src/b.js", "export const b = 2;\n");
  const { tests } = runCensus(repo);
  const b = tests.coverage.find((r) => r.path === "src/b.js");
  assert.equal(b.state, "stale");
  assert.equal(b.why, "source");
  assert.equal(tests.plan.counts.stale, 1);
});

test("a snapshot with conflict markers: no throw, unmeasured/snapshot-unreadable, snapshotError", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  commit(repo, ".tests-sync/snapshot.json", "<<<<<<< x\n");
  const { tests } = runCensus(repo);
  assert.deepEqual(
    tests.coverage.map((r) => [r.state, r.why]),
    [
      ["unmeasured", "snapshot-unreadable"],
      ["unmeasured", "snapshot-unreadable"],
    ],
  );
  assert.match(tests.plan.snapshotError, /^snapshot\.json is not valid JSON/);
});

test("scoped to a subdirectory: only that directory's rows, re-based", async () => {
  const { repo } = await makeTestsSyncRepo({
    plan: { sources: ["**/src/**"] },
    files: { "pkg/src/a.js": "a\n", "other/src/z.js": "z\n", "src/a.js": "x\n", "src/b.js": "y\n", "src/a.test.js": "t\n" },
  });
  const { tests } = runCensus(path.join(repo, "pkg"));
  assert.deepEqual(
    tests.coverage.map((r) => r.path),
    ["src/a.js"],
  );
  assert.equal(tests.plan.counts.unmeasured, 1);
});

test("the plan changes nothing else", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  const withPlan = runCensus(repo);
  const without = runCensus(repo, { testsSync: null });
  assert.deepEqual(withPlan.scope.tests, without.scope.tests);
  assert.deepEqual(withPlan.loc, without.loc);
  const { plan: _p, coverage: _c, ...rest } = withPlan.tests;
  const { planError: _e, ...restWithout } = without.tests;
  assert.deepEqual(rest, restWithout);
  assert.deepEqual(Object.keys(rest).sort(), KEYS);
});

test("a plan whose globs pass the step budget: planError, and the census still finishes", () => {
  const { dir } = makeTmpRepo({ git: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `${String(i).padStart(150, "a")}.js`), "x\n");
  const plan = { schema: 1, suites: [{ name: "a", command: "x {lcov}" }], sources: ["*".repeat(19990)] };
  commit(dir, ".tests-sync/plan.json", JSON.stringify(plan));
  const census = runCensus(dir);
  assert.equal(census.tests.planError, "the globs take too many steps to match");
  assert.equal("coverage" in census.tests, false);
  assert.equal(census.tests.sourceFileCount, runCensus(dir, { testsSync: null }).tests.sourceFileCount);
});

test("unusable plan: planError, no plan or coverage", async () => {
  const { repo } = await makeTestsSyncRepo();
  const threw = runCensus(repo, {
    testsSync: {
      snapshot() {
        throw new Error("boom\nsecond");
      },
      freshSnapshot() {},
    },
  }).tests;
  assert.equal(threw.planError, "boom");
  assert.equal("plan" in threw, false);
  assert.equal("coverage" in threw, false);

  const unloaded = runCensus(repo, { testsSync: null }).tests;
  assert.equal(unloaded.planError, "tests-sync checker could not be loaded");
  assert.equal("plan" in unloaded, false);

  const noPlan = runCensus(repo, { testsSync: { snapshot: () => ({ plan: null, stamp: null, files: [] }), freshSnapshot() {} } }).tests;
  assert.equal(noPlan.planError, "tests-sync checker found no plan");

  fs.writeFileSync(path.join(repo, ".tests-sync/plan.json"), "{");
  const bad = runCensus(repo).tests;
  assert.equal(typeof bad.planError, "string");
  assert.ok(bad.planError.length > 0);
  assert.equal(bad.planError.includes("\n"), false);
  assert.equal("plan" in bad, false);
});

test("a coverage file overrides the stamp", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  commit(repo, "src/a.js", "export const a = 2;\n");
  assert.equal(runCensus(repo).tests.plan.counts.stale, 1);
  const json = await jsonOut(repo);
  const { tests } = runCensus(repo, { testsCoverage: json });
  assert.equal(tests.plan.source, "fresh");
  assert.equal(tests.plan.measured, git(repo, "rev-parse", "HEAD"));
  assert.equal(tests.plan.counts.stale, 0);
  assert.equal(tests.coverage.find((r) => r.path === "src/a.js").state, "covered");
  assert.equal(tests.plan.planChanged, false);
  assert.equal(tests.plan.inputsChangedCount, 0);
});

test("fresh: a missing row is unmeasured/new; a failed suite is suites-failed", async () => {
  const { repo } = await makeTestsSyncRepo();
  const head = git(repo, "rev-parse", "HEAD");
  const file = path.join(tmpDir(), "c.json");
  const row = { path: "src/a.js", loaded: true, lines: [10, 10], branches: [4, 4], uncovered: "" };
  fs.writeFileSync(file, JSON.stringify({ schema: 1, commit: head, suites: [{ name: "unit", ok: true }], files: [row] }));
  let t = runCensus(repo, { testsCoverage: file }).tests;
  assert.deepEqual(states(t), [
    ["src/a.js", "covered", undefined],
    ["src/b.js", "unmeasured", "new"],
  ]);
  fs.writeFileSync(file, JSON.stringify({ schema: 1, commit: head, suites: [{ name: "unit", ok: false }], files: [row] }));
  t = runCensus(repo, { testsCoverage: file }).tests;
  assert.deepEqual(t.plan.suitesFailed, ["unit"]);
  assert.deepEqual(
    t.coverage.map((r) => [r.state, r.why]),
    [
      ["unmeasured", "suites-failed"],
      ["unmeasured", "suites-failed"],
    ],
  );
});

test("fresh: an unusable file is planError, never the stamp", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  const dir = tmpDir();
  const bad = (name, text) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };
  const other = bad("other.json", JSON.stringify({ schema: 1, commit: "0".repeat(40), suites: [], files: [] }));
  for (const file of [path.join(dir, "missing.json"), bad("brace.json", "{"), bad("array.json", "[]"), other]) {
    const { tests } = runCensus(repo, { testsCoverage: file });
    assert.match(tests.planError, /^coverage file unusable: /, file);
    assert.equal("plan" in tests, false);
    assert.equal("coverage" in tests, false);
  }
});

test("a plan matching no file: empty coverage, zero counts", async () => {
  const { repo } = await makeTestsSyncRepo({ plan: { sources: ["nope/**"] } });
  const { tests } = runCensus(repo);
  assert.deepEqual(tests.coverage, []);
  assert.deepEqual(tests.plan.counts, { covered: 0, below: 0, stale: 0, unmeasured: 0 });
});

test("CLI passes --tests-coverage through", async () => {
  const { repo } = await makeTestsSyncRepo();
  const json = await jsonOut(repo);
  const run = (...args) => spawnSync(process.execPath, [CENSUS_PATH, ...args], { encoding: "utf8" });
  const r = run(repo, "--tests-coverage", json);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).tests.plan.source, "fresh");
  assert.equal(run(repo, "--tests-coverage").status, 2);
});

test("editing a test-side input after the stamp: inputsChanged names it, the count is 1, planChanged stays false, rows go stale/inputs", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  commit(repo, "src/a.test.js", "// a different test\n");
  const { tests } = runCensus(repo);
  assert.deepEqual(tests.plan.inputsChanged, ["src/a.test.js"]);
  assert.equal(tests.plan.inputsChangedCount, 1);
  assert.equal(tests.plan.planChanged, false);
  assert.deepEqual(states(tests), [
    ["src/a.js", "stale", "inputs"],
    ["src/b.js", "stale", "inputs"],
  ]);
  assert.equal(tests.plan.counts.stale, 2);
});

test("editing the plan after the stamp: planChanged is true and every row is unmeasured/plan-changed", async () => {
  const { repo } = await makeTestsSyncRepo({ stamp: true });
  const planPath = path.join(repo, ".tests-sync", "plan.json");
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  commit(repo, ".tests-sync/plan.json", JSON.stringify({ ...plan, threshold: { lines: 50, branches: 40 } }));
  const { tests } = runCensus(repo);
  assert.equal(tests.plan.planChanged, true);
  assert.deepEqual(states(tests), [
    ["src/a.js", "unmeasured", "plan-changed"],
    ["src/b.js", "unmeasured", "plan-changed"],
  ]);
  assert.equal(tests.plan.counts.unmeasured, 2);
});
