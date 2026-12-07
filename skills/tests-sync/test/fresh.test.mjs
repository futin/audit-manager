import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PlanError } from "../tools/plan.mjs";
import { freshSnapshot, measure } from "../tools/tests-sync.mjs";
import { git, makeRepo } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-suite.mjs");
const PLAN = { schema: 1, sources: ["src/**"], suites: [{ name: "unit", command: "true {lcov}" }] };
const SRC = { "src/a.js": "a\n", "src/b.js": "b\n", "src/c.js": "c\n" };

const scratch = [];
after(() => {
  for (const d of scratch) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-f-")));
  scratch.push(d);
  return d;
};

const repoOf = (plan = PLAN) => makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), ...SRC });
const row = (p, lines, branches, o = {}) => ({ path: p, loaded: true, lines, branches, uncovered: "", ...o });
const ok = [{ name: "unit", ok: true }];
// Writes a coverage file outside the repo; `over` overrides top-level fields, a non-object `over` is written as the whole file.
function coverage(repo, files, over = {}) {
  const f = path.join(tmp(), "cov.json");
  const body = Array.isArray(over) ? over : { schema: 1, commit: git(repo, "rev-parse", "HEAD"), suites: ok, files, ...over };
  fs.writeFileSync(f, JSON.stringify(body));
  return f;
}

test("a usable file states every in-scope source from its rows", () => {
  const repo = repoOf();
  const file = coverage(repo, [
    row("src/a.js", [9, 10], [3, 4], { uncovered: "10" }),
    row("src/b.js", [5, 10], [0, 0]),
    row("src/gone.js", [10, 10], [0, 0]),
  ]);
  const r = freshSnapshot(repo, file);
  assert.deepEqual(r.files, [
    { path: "src/a.js", state: "covered", loaded: true, lines: [9, 10], branches: [3, 4], uncovered: "10" },
    { path: "src/b.js", state: "below", loaded: true, lines: [5, 10], branches: [0, 0], uncovered: "" },
    { path: "src/c.js", state: "unmeasured", why: "new" },
  ]);
  assert.equal(r.stamp.source, "fresh");
  assert.equal(r.stamp.measured, git(repo, "rev-parse", "HEAD"));
  assert.equal(r.stamp.planChanged, false);
  assert.deepEqual(r.stamp.inputsChanged, []);
  assert.equal(r.stamp.inputsChangedCount, 0);
  assert.deepEqual(r.stamp.suites, ok);
});

test("the row's state is recomputed, never copied", () => {
  const repo = repoOf();
  const file = coverage(repo, [row("src/a.js", [1, 10], [0, 0], { state: "covered" })]);
  assert.equal(freshSnapshot(repo, file).files[0].state, "below");
});

test("a failed suite makes every file unmeasured/suites-failed", () => {
  const repo = repoOf();
  const file = coverage(repo, [row("src/a.js", [10, 10], [0, 0])], { suites: [{ name: "unit", ok: false, error: "exit 1" }] });
  const r = freshSnapshot(repo, file);
  assert.deepEqual(r.files.map((f) => [f.path, f.state, f.why]), Object.keys(SRC).map((p) => [p, "unmeasured", "suites-failed"]));
  assert.deepEqual(r.stamp.suites, [{ name: "unit", ok: false }]);
});

test("unusable files", () => {
  const repo = repoOf();
  const head = git(repo, "rev-parse", "HEAD");
  const shape = "not the measure --json shape ({ schema: 1, commit, suites, files })";
  const reason = (f) => freshSnapshot(repo, f).unusable;
  const missing = path.join(tmp(), "nope.json");
  assert.equal(reason(missing), `no such file: ${missing}`);
  const bad = path.join(tmp(), "bad.json");
  fs.writeFileSync(bad, "{");
  assert.equal(reason(bad), "not valid JSON");
  const good = row("src/a.js", [10, 10], [0, 0]);
  assert.equal(reason(coverage(repo, [], [good])), shape);
  assert.equal(reason(coverage(repo, [good], { schema: 2 })), shape);
  assert.equal(reason(coverage(repo, [{ path: "src/a.js", loaded: true, branches: [0, 0], uncovered: "" }])), shape);
  assert.equal(reason(coverage(repo, [row("src/a.js", [10, 10], [1])])), shape);
  assert.equal(reason(coverage(repo, [good], { suites: [{ name: "unit" }] })), shape);
  assert.equal(reason(coverage(repo, [good], { commit: null })), shape);
  assert.equal(reason(coverage(repo, [good], { commit: "f00dbab".padEnd(40, "0") })), `measured at f00dbab, the audited HEAD is ${head.slice(0, 7)}`);
  assert.equal(freshSnapshot(repo, coverage(repo, [good], { commit: "f00dbab".padEnd(40, "0") })).plan.schema, 1);
});

test("no plan gives the empty result", () => {
  const repo = makeRepo({ "src/a.js": "x" });
  assert.deepEqual(freshSnapshot(repo, path.join(tmp(), "x.json")), { plan: null, stamp: null, files: [] });
});

test("a malformed plan throws PlanError", () => {
  const repo = makeRepo({ ".tests-sync/plan.json": "{", "src/a.js": "x" });
  assert.throws(() => freshSnapshot(repo, path.join(tmp(), "x.json")), PlanError);
});

test("a plan matching no tracked file gives no files", () => {
  const repo = repoOf({ ...PLAN, sources: ["nope/**"] });
  assert.deepEqual(freshSnapshot(repo, coverage(repo, [])).files, []);
});

test("round-trip with measure: the states match", async () => {
  const dir = tmp();
  const info = path.join(dir, "one.info");
  fs.writeFileSync(info, "SF:src/a.js\nDA:1,1\nend_of_record\nSF:src/b.js\nDA:1,0\nDA:2,0\nend_of_record\n");
  const q = (p) => `'${p}'`;
  const repo = repoOf({ ...PLAN, suites: [{ name: "unit", command: `node ${q(FAKE)} ${q(info)} {lcov} 0` }] });
  const json = path.join(dir, "m.json");
  const m = await measure(repo, { json });
  const r = freshSnapshot(repo, json);
  assert.deepEqual(r.files.map((f) => [f.path, f.state]), m.files.map((f) => [f.path, f.state]));
  assert.deepEqual(r.files.map((f) => f.state), ["covered", "below", "below"]);
});
