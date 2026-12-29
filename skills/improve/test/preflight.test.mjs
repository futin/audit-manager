import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../../audit/test/tmp-cleanup.mjs";
import { preflight, preflightMeasure } from "../preflight.mjs";
import { identityOf } from "../../audit/identity.mjs";
import { SCHEMA, writeLoop } from "../loop-state.mjs";
import { LAUNCH_SCHEMA, launchFile, writeLaunch } from "../../audit/launch-record.mjs";
import { applyRun } from "../../audit/state.mjs";

function setup({ record = { state: { dims: { docs: { status: "measured" } } } }, registered = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-"));
  const repoDir = path.join(root, "repo");
  const amHome = path.join(root, "am");
  fs.mkdirSync(path.join(repoDir, "audits"), { recursive: true });
  fs.mkdirSync(amHome, { recursive: true });
  if (record) fs.writeFileSync(path.join(repoDir, "audits", "2026-12-04-audit.json"), JSON.stringify(record));
  const repos = registered ? [{ name: "repo", path: identityOf(repoDir) }] : [];
  fs.writeFileSync(path.join(amHome, "registry.json"), JSON.stringify({ schema: 1, repos }));
  return { repoDir, amHome };
}

/**
 * `checks` answers the three CI reads by path: `{ workflows, checkRuns, status }` are total_counts, `null` a failed call; the default is one workflow, so
 * a repo has CI unless a test says otherwise.
 */
function runner({ remote = "git@github.com:acme/widgets.git", auth = 0, autoMerge = true, defaultBranch = "main", checks = { workflows: 1, checkRuns: 0, status: 0 } } = {}) {
  const count = (n) => (n === null ? { status: 1, stdout: "", stderr: "HTTP 502" } : { status: 0, stdout: JSON.stringify({ total_count: n }), stderr: "" });
  return (cmd, args) => {
    if (cmd === "git") return { status: remote ? 0 : 1, stdout: remote + "\n", stderr: "" };
    if (args[0] === "auth") return { status: auth, stdout: "", stderr: "" };
    if (args[0] === "api") {
      const p = args[1];
      if (p.endsWith("/actions/workflows")) return count(checks.workflows);
      if (p.endsWith("/check-runs")) return count(checks.checkRuns);
      if (p.endsWith("/status")) return count(checks.status);
      return { status: 0, stdout: JSON.stringify({ allow_auto_merge: autoMerge, ...(defaultBranch === null ? {} : { default_branch: defaultBranch }) }), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}
const NO_CI = { workflows: 0, checkRuns: 0, status: 0 };

const base = (s, over = {}) => ({ repoDir: s.repoDir, dim: "docs", amHome: s.amHome, runner: runner(), ...over });

test("all conditions met gives null", () => {
  assert.deepEqual(preflight(base(setup())), { refusal: null, allowAutoMerge: true });
});

test("unknown dimension", () => {
  assert.match(preflight(base(setup(), { dim: "nope" })).refusal, /dimension.*nope/i);
});

test("no GitHub remote", () => {
  assert.match(preflight(base(setup(), { runner: runner({ remote: "" }) })).refusal, /GitHub remote/);
});

test("gh not authenticated", () => {
  assert.match(preflight(base(setup(), { runner: runner({ auth: 1 }) })).refusal, /gh auth login/);
});

test("auto-merge not allowed", () => {
  assert.match(preflight(base(setup(), { runner: runner({ autoMerge: false }) })).refusal, /allow_auto_merge|auto-merge/i);
});

const NOW = new Date("2026-12-04T10:00:00Z");

function loopFor(s, repo, over = {}) {
  const dir = path.join(s.amHome, "improve", over.loopId ?? "l1");
  fs.mkdirSync(dir, { recursive: true });
  writeLoop(dir, { schema: SCHEMA, loopId: over.loopId ?? "l1", repo, dimension: over.dimension ?? "tests", status: "round", pid: 4242, startedAt: over.beat ?? "2026-12-04T09:59:00Z", beat: over.beat ?? "2026-12-04T09:59:00Z", target: { score: 100 }, rounds: [], ...(over.launch ? { launch: over.launch } : {}) });
}

test("a live loop on the same dimension refuses with <what> is running; a disjoint dimension passes the guard", () => {
  const s = setup();
  loopFor(s, identityOf(s.repoDir));
  assert.equal(preflight(base(s, { now: NOW, dim: "tests" })).refusal, "tests is running on this repo: one run per dimension (tests)");
  assert.equal(preflight(base(s, { now: NOW })).refusal, null);
});

test("a live loop on another repo does not refuse; one with no word for 5 minutes does not either", () => {
  const s = setup();
  loopFor(s, "/somewhere/else");
  assert.equal(preflight(base(s, { now: NOW })).refusal, null);
  const t = setup();
  loopFor(t, identityOf(t.repoDir), { beat: "2026-12-04T09:50:00Z" });
  assert.equal(preflight(base(t, { now: NOW })).refusal, null);
});

function launchFor(s, over = {}) {
  const launchId = over.launchId ?? "20261204T095900-abc123";
  writeLaunch(launchFile(s.amHome, launchId), {
    schema: LAUNCH_SCHEMA, launchId, row: "r", repo: identityOf(s.repoDir), kind: "measure", surface: "dashboard", status: "started", phase: "audit",
    startedAt: "2026-12-04T09:59:00Z", updatedAt: "2026-12-04T09:59:00Z", beat: "2026-12-04T09:59:00Z", ...over,
  });
  return launchId;
}

test("a live whole-repo Measure launch record refuses; its own launch id is skipped", () => {
  const s = setup();
  const id = launchFor(s);
  assert.equal(preflight(base(s, { now: NOW })).refusal, "An audit of the whole repo is running on this repo: one run per dimension (docs)");
  assert.equal(preflight(base(s, { now: NOW, launchId: id })).refusal, null);
});

test("allowAutoMerge is false on the auto-merge refusal, absent before it was read", () => {
  assert.equal(preflight(base(setup(), { runner: runner({ autoMerge: false }) })).allowAutoMerge, false);
  assert.equal(preflight(base(setup(), { dim: "nope" })).allowAutoMerge, undefined);
  assert.equal(preflight(base(setup({ record: null }))).allowAutoMerge, true);
});

test("no run record", () => {
  assert.match(preflight(base(setup({ record: null }))).refusal, /\/audit/);
});

test("dimension not-applicable in the newest record", () => {
  const s = setup({ record: { state: { dims: { docs: { status: "not-applicable", reason: "no docs" } } } } });
  assert.match(preflight(base(s)).refusal, /not-applicable/);
});

/** An older run record beside setup()'s 2026-12-04 one, listing docs with `status`. */
const olderRecord = (s, status) =>
  fs.writeFileSync(path.join(s.repoDir, "audits", "2026-12-03-audit.json"), JSON.stringify({ state: { dims: { docs: { status } } } }));

test("not-applicable is read from the newest record only, by preflight and preflightMeasure alike", () => {
  const na = setup({ record: { state: { dims: { docs: { status: "not-applicable" } } } } });
  olderRecord(na, "measured");
  assert.match(preflight(base(na)).refusal, /not-applicable/);
  assert.match(preflightMeasure(mbase(na, { dims: ["docs"] })).refusal, /not-applicable/);
  const measured = setup();
  olderRecord(measured, "not-applicable");
  assert.equal(preflight(base(measured)).refusal, null);
  assert.equal(preflightMeasure(mbase(measured, { dims: ["docs"] })).refusal, null);
});

test("the newest record is the one with the highest run id: an older run a merge gave a higher number refuses neither preflight", () => {
  const s = setup({ record: null });
  const write = (name, runId, status) =>
    fs.writeFileSync(path.join(s.repoDir, "audits", name), JSON.stringify({ runId, state: { dims: { tests: { status } } } }));
  write("2026-12-09-audit.json", "20261209T150000Z-aaaa", "measured");
  write("2026-12-09-audit-2.json", "20261209T080000Z-aaaa", "not-applicable");
  assert.equal(preflight(base(s, { dim: "tests" })).refusal, null);
  assert.equal(preflightMeasure(mbase(s, { dims: ["tests"] })).refusal, null);
});

test("repo not in the registry", () => {
  assert.match(preflight(base(setup({ registered: false }))).refusal, /registry|register/i);
});

// ---- the Measure form's preflight ----

const mbase = (s, over = {}) => ({ repoDir: s.repoDir, dims: null, amHome: s.amHome, runner: runner(), ...over });

test("preflightMeasure: all conditions met; auto-merge off is read, not a refusal; no run record is fine", () => {
  assert.deepEqual(preflightMeasure(mbase(setup())), { refusal: null, allowAutoMerge: true });
  assert.deepEqual(preflightMeasure(mbase(setup(), { runner: runner({ autoMerge: false }) })), { refusal: null, allowAutoMerge: false });
  assert.deepEqual(preflightMeasure(mbase(setup({ record: null }), { dims: ["docs"] })), { refusal: null, allowAutoMerge: true });
});

test("preflightMeasure: remote, gh auth, registry, an unknown or not-applicable dimension; allowAutoMerge is null before it was read", () => {
  const no = preflightMeasure(mbase(setup(), { runner: runner({ remote: "" }) }));
  assert.match(no.refusal, /GitHub remote/);
  assert.equal(no.allowAutoMerge, null);
  assert.match(preflightMeasure(mbase(setup(), { runner: runner({ auth: 1 }) })).refusal, /gh auth login/);
  const reg = preflightMeasure(mbase(setup({ registered: false })));
  assert.match(reg.refusal, /registry|register/i);
  assert.equal(reg.allowAutoMerge, true);
  assert.match(preflightMeasure(mbase(setup(), { dims: ["nope"] })).refusal, /unknown dimension "nope"/);
  const na = setup({ record: { state: { dims: { docs: { status: "not-applicable" } } } } });
  assert.match(preflightMeasure(mbase(na, { dims: ["docs"] })).refusal, /docs as not-applicable/);
  assert.equal(preflightMeasure(mbase(na, { dims: ["tests"] })).refusal, null);
  assert.equal(preflightMeasure(mbase(na, { dims: null })).refusal, null, "a whole-repo Measure skips the check");
});

test("preflightMeasure: a live run on the repo refuses; its own launch id is skipped", () => {
  const s = setup();
  const id = launchFor(s);
  assert.equal(
    preflightMeasure(mbase(s, { now: NOW })).refusal,
    "An audit of the whole repo is running on this repo: one run per dimension (architecture, fe-be, db, runtime, tests, docs, bugs, security, dependencies)",
  );
  assert.equal(preflightMeasure(mbase(s, { now: NOW, launchId: id })).refusal, null);
});

test("preflightMeasure: a whole-repo Measure beside a docs loop; two holders are both named, shared dims in DIMENSIONS order", () => {
  const s = setup();
  loopFor(s, identityOf(s.repoDir), { dimension: "docs" });
  assert.equal(preflightMeasure(mbase(s, { now: NOW })).refusal, "docs is running on this repo: one run per dimension (docs)");
  assert.equal(preflightMeasure(mbase(s, { now: NOW, dims: ["tests"] })).refusal, null);
  const t = setup();
  loopFor(t, identityOf(t.repoDir), { loopId: "a", dimension: "docs" });
  const dir = path.join(t.amHome, "improve", "b");
  fs.mkdirSync(dir, { recursive: true });
  writeLoop(dir, { schema: SCHEMA, loopId: "b", repo: identityOf(t.repoDir), dims: ["tests", "security"], status: "round", pid: 4243, startedAt: "2026-12-04T09:59:00Z", beat: "2026-12-04T09:59:00Z", rounds: [] });
  assert.equal(
    preflightMeasure(mbase(t, { now: NOW })).refusal,
    "docs, An audit of 2 dimensions are running on this repo: one run per dimension (tests, docs, security)",
  );
});

test("an unreadable registry refuses, in preflight and preflightMeasure", () => {
  const s = setup();
  fs.writeFileSync(path.join(s.amHome, "registry.json"), "{ not json");
  assert.deepEqual(preflight(base(s)), { refusal: "the registry is unreadable (invalid JSON): fix or remove it", allowAutoMerge: true });
  assert.deepEqual(preflightMeasure(mbase(s)), { refusal: "the registry is unreadable (invalid JSON): fix or remove it", allowAutoMerge: true });
});

test("a repo read that fails or is not JSON refuses as unreadable, never as auto-merge off, in preflight and preflightMeasure", () => {
  for (const [answer, why] of [
    [{ status: 1, stdout: "", stderr: "gh: retrying\nerror connecting to api.github.com\n" }, "error connecting to api.github.com"],
    [{ status: 1, stdout: "", stderr: "" }, "exit 1"],
    [{ status: 0, stdout: "<html>rate limited</html>", stderr: "" }, "the answer is not JSON"],
  ]) {
    const failing = (cmd, args) => (args[0] === "api" && args[1] === "repos/acme/widgets" ? answer : runner()(cmd, args));
    const refusal = `cannot read acme/widgets from GitHub (gh api repos/acme/widgets): ${why}`;
    assert.deepEqual(preflight(base(setup(), { runner: failing })), { refusal });
    assert.deepEqual(preflightMeasure(mbase(setup(), { runner: failing })), { refusal, allowAutoMerge: null });
  }
});

test("a repo with no CI checks refuses, after the auto-merge refusal, in preflight", () => {
  const r = preflight(base(setup(), { runner: runner({ checks: NO_CI }) }));
  assert.match(r.refusal, /no CI checks/);
  assert.equal(r.refusal, "acme/widgets has no CI checks (no Actions workflows, nothing reported on main): the loop merges only on green checks, so add a CI workflow first");
  assert.equal(r.allowAutoMerge, true);
  assert.match(preflight(base(setup(), { runner: runner({ checks: NO_CI, autoMerge: false }) })).refusal, /does not allow auto-merge/);
});

test("a repo answer with no default branch is left to the loop's runtime guard: no CI refusal even when every CI read says none", () => {
  // null leaves default_branch out of the answer; "" is present but empty.
  for (const defaultBranch of [null, ""]) {
    const r = preflight(base(setup(), { runner: runner({ checks: NO_CI, defaultBranch }) }));
    assert.deepEqual(r, { refusal: null, allowAutoMerge: true }, JSON.stringify(defaultBranch));
  }
});

test("an unknown CI answer never refuses, in preflight and preflightMeasure", () => {
  const unknown = runner({ checks: { workflows: null, checkRuns: 0, status: 0 } });
  assert.deepEqual(preflight(base(setup(), { runner: unknown })), { refusal: null, allowAutoMerge: true });
  assert.deepEqual(preflightMeasure(mbase(setup(), { runner: unknown })), { refusal: null, allowAutoMerge: true });
});

test("preflightMeasure: a repo with no CI checks refuses, allowAutoMerge as read", () => {
  const on = preflightMeasure(mbase(setup(), { runner: runner({ checks: NO_CI }) }));
  assert.match(on.refusal, /no CI checks/);
  assert.equal(on.allowAutoMerge, true);
  const off = preflightMeasure(mbase(setup(), { runner: runner({ checks: NO_CI, autoMerge: false }) }));
  assert.match(off.refusal, /no CI checks/);
  assert.equal(off.allowAutoMerge, false);
});

test("a newest record whose dependency check could not run does not refuse a loop on dependencies; one that says it does not apply does", () => {
  const measured = { runId: "20261203T100000Z-aaaa", dims: { run: ["dependencies"], skipped: [] }, dimensions: { dependencies: { score: 64, grade: "C", C: 0, I: 1, M: 4 } } };
  const newest = (previous, reason) => {
    const run = { runId: "20261204T100000Z-bbbb", dims: { run: [], skipped: [{ dim: "dependencies", reason }] }, dimensions: {} };
    return { ...run, state: applyRun(previous, run) };
  };
  const refusal = (record) => preflight(base(setup({ record }), { dim: "dependencies" })).refusal;
  assert.equal(refusal(newest(applyRun(null, measured), "not checked: pnpm audit timed out")), null);
  assert.equal(refusal(newest(null, "not checked: untrusted checkout")), null);
  assert.match(refusal(newest(null, "no pnpm project at the audited root")), /not-applicable/);
});
