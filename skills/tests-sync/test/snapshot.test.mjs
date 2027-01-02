import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PlanError } from "../tools/plan.mjs";
import { fmtPct, pct, snapshot } from "../tools/tests-sync.mjs";
import { commitAll, git, makeRepo } from "./helpers.mjs";

const PLAN = { schema: 1, suites: [{ name: "unit", command: "x {lcov}" }], sources: ["src/**/*.js"], config: ["package.json"] };
const FILES = {
  ".tests-sync/plan.json": JSON.stringify(PLAN),
  "src/a.js": "a\n",
  "src/b.js": "b\n",
  "src/a.test.js": "ta\n",
  "src/__snapshots__/a.snap": "sa\n",
  "test/fixtures/x.json": "{}\n",
  "package.json": "{}\n",
};
const ent = (repo, p, o = {}) => ({ blob: git(repo, "hash-object", p), loaded: true, lines: [9, 10], branches: [7, 10], uncovered: "", ...o });

// Writes a hand-built stamp for the repo's current tree; `files` overrides per-path entries, `top` overrides top-level fields.
function stamp(repo, { files = {}, top = {} } = {}) {
  const tracked = git(repo, "ls-files", "-z").split("\0").filter(Boolean);
  const inputs = {};
  for (const p of tracked.sort()) if (/\.test\.|__snapshots__|fixtures|^package\.json$/.test(p)) inputs[p] = git(repo, "hash-object", p);
  const snap = {
    schema: 1,
    measured: "0".repeat(40),
    plan: git(repo, "hash-object", ".tests-sync/plan.json"),
    inputs,
    files: { "src/a.js": ent(repo, "src/a.js"), "src/b.js": ent(repo, "src/b.js", { lines: [8, 10] }), ...files },
    suites: [{ name: "unit", ok: true }],
    ...top,
  };
  fs.writeFileSync(path.join(repo, ".tests-sync/snapshot.json"), `${JSON.stringify(snap, null, 2)}\n`);
  commitAll(repo, "stamp");
}
const states = (repo) => Object.fromEntries(snapshot(repo).files.map((f) => [f.path, f.state + (f.why ? `/${f.why}` : "")]));
const edit = (repo, p, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
  fs.writeFileSync(path.join(repo, p), text);
  commitAll(repo, `edit ${p}`);
};
const stamped = (o) => {
  const repo = makeRepo(FILES);
  stamp(repo, o);
  return repo;
};

test("no plan gives the empty result; a malformed plan throws PlanError", () => {
  assert.deepEqual(snapshot(makeRepo({ "src/a.js": "x" })), { plan: null, stamp: null, files: [] });
  assert.throws(() => snapshot(makeRepo({ ".tests-sync/plan.json": "{", "src/a.js": "x" })), PlanError);
});

test("a plan without a snapshot leaves every file unmeasured/no-snapshot", () => {
  const r = snapshot(makeRepo(FILES));
  assert.equal(r.stamp, null);
  assert.deepEqual(r.files.map((f) => [f.path, f.state, f.why]), [["src/a.js", "unmeasured", "no-snapshot"], ["src/b.js", "unmeasured", "no-snapshot"]]);
});

test("a fresh stamp: both files covered with their own numbers", () => {
  const r = snapshot(stamped());
  assert.deepEqual(r.files.map((f) => [f.path, f.state, f.lines]), [["src/a.js", "covered", [9, 10]], ["src/b.js", "covered", [8, 10]]]);
  assert.equal(r.stamp.planChanged, false);
  assert.equal(r.stamp.inputsChangedCount, 0);
});

test("stale/source after editing src/a.js; b stays covered and a keeps its last-known numbers", () => {
  const repo = stamped();
  edit(repo, "src/a.js", "a2\n");
  assert.deepEqual(states(repo), { "src/a.js": "stale/source", "src/b.js": "covered" });
  assert.deepEqual(snapshot(repo).files[0].lines, [9, 10]);
});

const inputCases = {
  "editing a test": (r) => edit(r, "src/a.test.js", "changed\n"),
  "adding a test": (r) => edit(r, "src/c.test.js", "new\n"),
  "deleting a test": (r) => {
    fs.rmSync(path.join(r, "src/a.test.js"));
    commitAll(r, "rm");
  },
  "editing a config file": (r) => edit(r, "package.json", '{"x":1}\n'),
  "editing a fixture": (r) => edit(r, "test/fixtures/x.json", '{"x":1}\n'),
  "editing a __snapshots__ file": (r) => edit(r, "src/__snapshots__/a.snap", "changed\n"),
};
for (const [name, change] of Object.entries(inputCases)) {
  test(`stale/inputs after ${name}; every source goes stale`, () => {
    const repo = stamped();
    change(repo);
    assert.deepEqual(states(repo), { "src/a.js": "stale/inputs", "src/b.js": "stale/inputs" });
    assert.equal(snapshot(repo).stamp.inputsChangedCount, 1);
  });
}

test("inputsChanged lists at most 5 paths and inputsChangedCount the full count", () => {
  const repo = stamped();
  for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(repo, `src/n${i}.test.js`), `${i}\n`);
  commitAll(repo, "seven");
  const { stamp: s } = snapshot(repo);
  assert.equal(s.inputsChanged.length, 5);
  assert.equal(s.inputsChangedCount, 7);
});

test("unmeasured/plan-changed after a committed plan edit; unmeasured/new for an added source", () => {
  const repo = stamped();
  edit(repo, ".tests-sync/plan.json", JSON.stringify({ ...PLAN, threshold: { lines: 50 } }));
  assert.deepEqual(states(repo), { "src/a.js": "unmeasured/plan-changed", "src/b.js": "unmeasured/plan-changed" });
  assert.equal(snapshot(repo).stamp.planChanged, true);

  const repo2 = stamped();
  edit(repo2, "src/c.js", "c\n");
  assert.deepEqual(states(repo2), { "src/a.js": "covered", "src/b.js": "covered", "src/c.js": "unmeasured/new" });
});

test("unmeasured/suites-failed when a suite has ok: false", () => {
  const repo = stamped({ top: { suites: [{ name: "unit", ok: false }] } });
  assert.deepEqual(states(repo), { "src/a.js": "unmeasured/suites-failed", "src/b.js": "unmeasured/suites-failed" });
  assert.deepEqual(snapshot(repo).stamp.suites, [{ name: "unit", ok: false }]);
});

test("below at 79.6% lines, covered at exactly 80/70 (the other file keeps its own state)", () => {
  const repo = stamped({ files: { "src/a.js": ent(makeRepo(FILES), "src/a.js", { lines: [796, 1000] }) } });
  assert.deepEqual(states(repo), { "src/a.js": "below", "src/b.js": "covered" });
  const r2 = makeRepo(FILES);
  stamp(r2, { files: { "src/a.js": ent(r2, "src/a.js", { lines: [80, 100], branches: [70, 100] }), "src/b.js": ent(r2, "src/b.js", { lines: [79, 100] }) } });
  assert.deepEqual(states(r2), { "src/a.js": "covered", "src/b.js": "below" });
});

test("below at lines 100% but branches 69%; covered with branches [0,0]; below for loaded: false", () => {
  const r = makeRepo(FILES);
  stamp(r, { files: { "src/a.js": ent(r, "src/a.js", { lines: [10, 10], branches: [69, 100] }), "src/b.js": ent(r, "src/b.js", { branches: [0, 0] }) } });
  assert.deepEqual(states(r), { "src/a.js": "below", "src/b.js": "covered" });
  const r2 = makeRepo(FILES);
  stamp(r2, { files: { "src/a.js": ent(r2, "src/a.js", { loaded: false, lines: [0, 0], branches: [0, 0] }) } });
  assert.deepEqual(states(r2), { "src/a.js": "below", "src/b.js": "covered" });
});

test("a loaded file with nothing executable (found 0) is covered", () => {
  const r = makeRepo(FILES);
  stamp(r, { files: { "src/a.js": ent(r, "src/a.js", { lines: [0, 0], branches: [0, 0] }) } });
  assert.deepEqual(states(r), { "src/a.js": "covered", "src/b.js": "covered" });
});

test("a non-default threshold is honoured", () => {
  const plan = JSON.stringify({ ...PLAN, threshold: { lines: 50, branches: 40 } });
  const r = makeRepo({ ...FILES, ".tests-sync/plan.json": plan });
  stamp(r, { files: { "src/a.js": ent(r, "src/a.js", { lines: [49, 100] }), "src/b.js": ent(r, "src/b.js", { lines: [50, 100], branches: [40, 100] }) } });
  assert.deepEqual(states(r), { "src/a.js": "below", "src/b.js": "covered" });
});

test("a fractional threshold is compared with the exact ratio, not with the floored percentage; a whole one reads as before", () => {
  const at = (lines, threshold) => {
    const r = makeRepo({ ...FILES, ".tests-sync/plan.json": JSON.stringify({ ...PLAN, threshold }) });
    stamp(r, { files: { "src/a.js": ent(r, "src/a.js", { lines, branches: [10, 10] }), "src/b.js": ent(r, "src/b.js", { lines: [10, 10], branches: lines }) } });
    return states(r);
  };
  const both = (state) => ({ "src/a.js": state, "src/b.js": state });
  assert.deepEqual(at([809, 1000], { lines: 80.5, branches: 70 }), both("covered"));
  assert.deepEqual(at([804, 1000], { lines: 80.5, branches: 70 }), { "src/a.js": "below", "src/b.js": "covered" });
  assert.deepEqual(at([809, 1000], { lines: 70, branches: 80.5 }), both("covered"));
  assert.deepEqual(at([804, 1000], { lines: 70, branches: 80.5 }), { "src/a.js": "covered", "src/b.js": "below" });
  assert.deepEqual(at([799, 1000], { lines: 80, branches: 80 }), both("below"));
  assert.deepEqual(at([800, 1000], { lines: 80, branches: 70 }), both("covered"));
});

const unreadable = {
  "conflict markers": () => "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> x\n",
  "schema 2": (r) => JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(r, ".tests-sync/snapshot.json"), "utf8")), schema: 2 }),
  "a files entry without blob": (r) => {
    const s = JSON.parse(fs.readFileSync(path.join(r, ".tests-sync/snapshot.json"), "utf8"));
    delete s.files["src/b.js"].blob;
    return JSON.stringify(s);
  },
};
for (const [name, make] of Object.entries(unreadable)) {
  test(`unmeasured/snapshot-unreadable for ${name}`, () => {
    const repo = stamped();
    edit(repo, ".tests-sync/snapshot.json", make(repo));
    const r = snapshot(repo);
    assert.equal(typeof r.stamp.unreadable, "string");
    assert.deepEqual(states(repo), { "src/a.js": "unmeasured/snapshot-unreadable", "src/b.js": "unmeasured/snapshot-unreadable" });
  });
}

test("stamp survives a squash merge and a depth-1 clone", () => {
  const repo = makeRepo(FILES);
  const main = git(repo, "branch", "--show-current");
  git(repo, "switch", "-q", "-c", "feat");
  stamp(repo);
  git(repo, "switch", "-q", main);
  git(repo, "merge", "--squash", "feat");
  git(repo, "commit", "-q", "-m", "squash");
  assert.deepEqual(states(repo), { "src/a.js": "covered", "src/b.js": "covered" });
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-clone-"));
  fs.rmSync(clone, { recursive: true });
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${repo}`, clone]);
  try {
    assert.deepEqual(states(clone), { "src/a.js": "covered", "src/b.js": "covered" });
  } finally {
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

test("from a subdirectory the result equals the root's; outside a work tree it is empty", () => {
  const repo = stamped();
  edit(repo, "src/a.js", "a2\n");
  assert.deepEqual(snapshot(path.join(repo, "src")), snapshot(repo));
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-plain-"));
  try {
    assert.deepEqual(snapshot(plain), { plan: null, stamp: null, files: [] });
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("git mv after the stamp: the new path is unmeasured/new, the old one is absent", () => {
  const repo = stamped();
  git(repo, "mv", "src/a.js", "src/d.js");
  git(repo, "commit", "-q", "-m", "mv");
  assert.deepEqual(states(repo), { "src/b.js": "covered", "src/d.js": "unmeasured/new" });
});

test("pct floors and is null for found 0; fmtPct prints n/a", () => {
  assert.equal(pct(796, 1000), 79);
  assert.equal(pct(0, 0), null);
  assert.equal(fmtPct(796, 1000), "79%");
  assert.equal(fmtPct(0, 0), "n/a");
});

// State order: where two rules match one file, the earlier row of the table wins. Each fixture keeps src/b.js untouched where it can.
test("order: suites-failed beats plan-changed", () => {
  const repo = stamped({ top: { suites: [{ name: "unit", ok: false }] } });
  edit(repo, ".tests-sync/plan.json", JSON.stringify({ ...PLAN, threshold: { lines: 50 } }));
  assert.deepEqual(states(repo), { "src/a.js": "unmeasured/suites-failed", "src/b.js": "unmeasured/suites-failed" });
});

test("order: plan-changed beats new", () => {
  const repo = stamped();
  edit(repo, ".tests-sync/plan.json", JSON.stringify({ ...PLAN, threshold: { lines: 50 } }));
  edit(repo, "src/c.js", "c\n");
  assert.deepEqual(states(repo), { "src/a.js": "unmeasured/plan-changed", "src/b.js": "unmeasured/plan-changed", "src/c.js": "unmeasured/plan-changed" });
});

test("order: new beats changed inputs; stale/source beats changed inputs", () => {
  const repo = stamped();
  edit(repo, "src/c.js", "c\n");
  edit(repo, "src/a.js", "a2\n");
  edit(repo, "src/a.test.js", "changed\n");
  assert.deepEqual(states(repo), { "src/a.js": "stale/source", "src/b.js": "stale/inputs", "src/c.js": "unmeasured/new" });
});

test("order: a stale file whose last-known numbers are below threshold is stale, not below", () => {
  const r = makeRepo(FILES);
  stamp(r, { files: { "src/a.js": ent(r, "src/a.js", { lines: [1, 10] }), "src/b.js": ent(r, "src/b.js", { lines: [2, 10] }) } });
  edit(r, "src/a.js", "a2\n");
  assert.deepEqual(states(r), { "src/a.js": "stale/source", "src/b.js": "below" });
  edit(r, "src/a.test.js", "changed\n");
  assert.deepEqual(states(r), { "src/a.js": "stale/source", "src/b.js": "stale/inputs" });
});

test("a symlinked snapshot.json is unreadable, and the reason holds none of the target's text", () => {
  const repo = makeRepo(FILES);
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "outside-")), "secret");
  fs.writeFileSync(secret, "not-a-real-value\n");
  fs.symlinkSync(secret, path.join(repo, ".tests-sync", "snapshot.json"));
  const { unreadable } = snapshot(repo).stamp;
  assert.match(unreadable, /^cannot read \.tests-sync\/snapshot\.json: not a regular file in the repo$/);
  assert.doesNotMatch(unreadable, /not-a-rea/);
});
