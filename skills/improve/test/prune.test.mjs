// The retention rule on AM_HOME (docs/subsystems/improve-json.md, "Retention"): planPrune decides from files alone, applyPrune deletes. Only the worktree
// cases need a real git repo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../audit/test/tmp-cleanup.mjs";
import { launchFile, writeLaunch } from "../../audit/launch-record.mjs";
import { loopDir } from "../loop-state.mjs";
import { realRunner } from "../loop.mjs";
import { applyPrune, planPrune, strayCommand } from "../prune.mjs";

const NOW = new Date("2026-12-11T00:00:00Z");
const OLD = "2026-10-01T00:00:00Z";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "prune-"));
const noRunner = () => {
  throw new Error("no git call expected");
};

/** A home and a plain repo directory beside it. */
function world() {
  const root = tmp();
  const home = path.join(root, "am");
  const repo = path.join(root, "repo");
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const launch = (id, over = {}) => {
    const file = launchFile(home, id);
    writeLaunch(file, { schema: 1, launchId: id, repo, kind: "improve", surface: "dashboard", status: "started", startedAt: OLD, updatedAt: OLD, ...over });
    return file;
  };
  const loop = (id, over = {}) => {
    const dir = loopDir(home, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "loop.json"), JSON.stringify({ schema: 1, loopId: id, repo, dimension: "docs", startedAt: OLD, ...over }));
    return dir;
  };
  const plan = (over = {}) => planPrune({ home, now: NOW, days: 30, withWorktrees: false, ...over });
  const prune = (over = {}) => applyPrune(plan(over), { runner: noRunner });
  return { root, home, repo, launch, loop, plan, prune };
}

const reasons = (kept) => Object.fromEntries(kept.map((k) => [k.id, k.reason]));

/** An old ended run of `w` whose repo is a real git checkout with a clean worktree at `<loop dir>/wt-r1`. */
function withWorktree(w) {
  const git = (...args) => {
    const r = spawnSync("git", ["-C", w.repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git("init", "-q");
  fs.writeFileSync(path.join(w.repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "one");
  const file = w.launch("A", { loopId: "L1" });
  const dir = w.loop("L1", { outcome: "failed", endedAt: OLD });
  const wt = path.join(dir, "wt-r1");
  git("worktree", "add", "-q", "--detach", wt);
  return { file, dir, wt, git };
}

test("an ended run past the window goes: its record and its loop directory together", () => {
  const w = world();
  const file = w.launch("A", { loopId: "L1" });
  const dir = w.loop("L1", { outcome: "reached", endedAt: OLD });
  const { removed, kept } = w.prune();
  assert.deepEqual(removed, [{ id: "A", repo: w.repo, launchFiles: [file], loopDir: dir, worktrees: [], keys: ["repo", "docs"] }]);
  assert.deepEqual(kept, []);
  assert.ok(!fs.existsSync(file));
  assert.ok(!fs.existsSync(dir));
});

test("a run that ended inside the window is kept, however old its start", () => {
  const w = world();
  const file = w.launch("A", { loopId: "L1" });
  const dir = w.loop("L1", { outcome: "reached", endedAt: "2026-11-20T00:00:00Z" });
  const { removed, kept } = w.prune();
  assert.deepEqual(removed, []);
  assert.deepEqual(kept, [{ id: "A", repo: w.repo, reason: "ended within 30 days" }]);
  assert.ok(fs.existsSync(file) && fs.existsSync(dir));
});

test("the window is `days` long: last activity on the cutoff is kept, a second before it is not", () => {
  const w = world();
  w.launch("A", { status: "refused", updatedAt: "2026-11-11T00:00:00Z" });
  assert.equal(w.plan().keep.length, 1);
  w.launch("A", { status: "refused", updatedAt: "2026-11-10T23:59:59Z" });
  assert.equal(w.plan().remove.length, 1);
  assert.deepEqual(reasons(w.plan({ days: 31 }).keep), { A: "ended within 31 days" });
});

test("a loop with no outcome is unfinished, however old: kept", () => {
  const w = world();
  w.loop("L1", { beat: OLD });
  const { remove, keep } = w.plan();
  assert.deepEqual(remove, []);
  assert.equal(keep[0].id, "L1");
  assert.match(keep[0].reason, /^unfinished: run loop\.mjs resume or abandon on it$/);
});

test("an old typed audit record with no loop goes", () => {
  const w = world();
  const file = w.launch("T", { origin: "typed", kind: "audit", outcome: "done" });
  assert.deepEqual(w.prune().removed.map((u) => [u.id, u.loopDir]), [["T", null]]);
  assert.ok(!fs.existsSync(file));
});

test("a Desktop launch still waiting for its go is live, so kept", () => {
  const w = world();
  w.launch("D", { status: "starting", surface: "desktop" });
  const { remove, keep } = w.plan();
  assert.deepEqual({ remove, keep }, { remove: [], keep: [{ id: "D", repo: w.repo, reason: "still running" }] });
});

test("a run no timestamp dates is kept", () => {
  const w = world();
  w.launch("A", { status: "refused", startedAt: undefined, updatedAt: undefined });
  assert.deepEqual(reasons(w.plan().keep), { A: "no readable timestamp" });
});

test("a later prunable run that wins a box a kept run also claims stays, or an older box would come back", () => {
  const w = world();
  w.launch("A", { status: "refused", startedAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" });
  w.launch("B", { loopId: "LB", startedAt: "2026-09-10T00:00:00Z", updatedAt: "2026-09-10T00:00:00Z" });
  w.loop("LB", { startedAt: "2026-09-10T00:00:00Z" });
  w.launch("C", { startedAt: "2026-09-20T00:00:00Z", updatedAt: "2026-09-20T00:00:00Z", dismissedAt: "2026-09-20T01:00:00Z" });
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["A"]);
  assert.deepEqual(reasons(keep), { B: "unfinished: run loop.mjs resume or abandon on it", C: "newer than kept run B" });
});

test("the stop is per repo: a kept run holds back no other repo's", () => {
  const w = world();
  w.loop("LB");
  w.launch("R2", { repo: "/r2", status: "refused" });
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["R2"]);
  assert.deepEqual(keep.map((u) => u.id), ["LB"]);
});

test("two records of one loop are one run, placed by the later start: the loop never goes from under a kept record", () => {
  const w = world();
  const first = w.launch("A", { loopId: "L1" });
  const second = w.launch("B", { loopId: "L1", updatedAt: "2026-12-01T00:00:00Z" });
  w.loop("L1", { outcome: "reached", endedAt: OLD });
  assert.deepEqual(w.plan().remove, []);
  w.launch("B", { loopId: "L1", startedAt: "2026-10-05T00:00:00Z" });
  w.launch("M", { status: "refused", startedAt: "2026-10-03T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" });
  assert.deepEqual(reasons(w.plan().keep), { M: "ended within 30 days", A: "newer than kept run M" });
  fs.rmSync(launchFile(w.home, "M"));
  assert.deepEqual(w.plan().remove.map((u) => u.launchFiles), [[first, second]]);
});

test("an unparsable record and a directory with neither a loop.json nor a worktree are never touched", () => {
  const w = world();
  w.launch("A", { status: "refused" });
  const garbage = launchFile(w.home, "garbage");
  fs.writeFileSync(garbage, "{");
  const bare = loopDir(w.home, "X");
  fs.mkdirSync(bare, { recursive: true });
  for (const f of [garbage, bare]) fs.utimesSync(f, new Date(OLD), new Date(OLD));
  const { removed, kept } = w.prune({ withWorktrees: true });
  assert.deepEqual(removed.map((u) => u.id), ["A"]);
  assert.deepEqual(kept, []);
  assert.ok(fs.existsSync(garbage) && fs.existsSync(bare));
});

/** A Measure's directory `id` that stopped before its loop.json, with a real worktree `wt-r1`, every entry last touched at `at`. */
function strayMeasure(w, { id = "M1", at = OLD } = {}) {
  const { git } = withWorktree(w);
  const dir = loopDir(w.home, id);
  const wt = path.join(dir, "wt-r1");
  fs.mkdirSync(dir, { recursive: true });
  git("worktree", "add", "-q", "--detach", wt);
  fs.writeFileSync(path.join(wt, "untracked.txt"), "x");
  const touch = (t) => [wt, dir].forEach((f) => fs.utimesSync(f, new Date(t), new Date(t)));
  touch(at);
  return { dir, wt, git, touch };
}

test("a directory with a worktree and no loop.json is listed, not removed, by the automatic prune, however old", () => {
  const w = world();
  const { dir, wt } = strayMeasure(w);
  const { strays } = applyPrune(w.plan({ withWorktrees: false }), { runner: noRunner });
  assert.deepEqual(strays, { removed: [], kept: [{ dir, worktrees: [wt], old: true, reason: "no loop.json: run loop.mjs prune to remove it" }] });
  assert.ok(fs.existsSync(wt));
});

test("the manual prune removes such a directory once it is older than `days`, dirty or not, and git forgets the worktree", () => {
  const w = world();
  const { dir, wt, git } = strayMeasure(w);
  const { strays } = applyPrune(w.plan({ withWorktrees: true }), { runner: realRunner });
  assert.deepEqual(strays.kept, []);
  assert.deepEqual(strays.removed.map((s) => [s.dir, s.worktrees]), [[dir, [wt]]]);
  assert.ok(!fs.existsSync(dir));
  assert.ok(!git("worktree", "list", "--porcelain").includes(`${path.sep}M1${path.sep}`));
});

test("the manual prune keeps a younger one, whichever entry is young: a Measure in flight has no loop.json yet", () => {
  const w = world();
  const { dir, wt, touch } = strayMeasure(w);
  const recent = new Date("2026-12-10T00:00:00Z");
  for (const young of [dir, wt]) {
    touch(OLD);
    fs.utimesSync(young, recent, recent);
    const { strays } = applyPrune(w.plan({ withWorktrees: true }), { runner: noRunner });
    assert.deepEqual(strays.removed, []);
    assert.deepEqual(strays.kept.map((s) => s.reason), ["written within 30 days: a Measure may still be running there"]);
    assert.ok(fs.existsSync(dir));
  }
});

test("a loop.json that is there but cannot be read, or is of another schema, keeps its directory: listed, never removed", () => {
  const w = world();
  const { dir, touch } = strayMeasure(w);
  for (const text of ["{", JSON.stringify({ schema: 2 })]) {
    fs.writeFileSync(path.join(dir, "loop.json"), text);
    fs.utimesSync(path.join(dir, "loop.json"), new Date(OLD), new Date(OLD));
    touch(OLD);
    const { strays } = applyPrune(w.plan({ withWorktrees: true }), { runner: noRunner });
    assert.deepEqual(strays.kept.map((s) => [s.dir, s.reason]), [[dir, "its loop.json cannot be read"]]);
    assert.ok(fs.existsSync(dir));
  }
});

test("a stray whose repo is gone goes without git; one git refuses to remove stays with the reason", () => {
  const w = world();
  const { dir, wt } = strayMeasure(w);
  const refusing = (cmd, args) => (args.includes("rev-parse") ? realRunner(cmd, args) : { status: 128, stdout: "", stderr: "fatal: cannot remove a locked working tree\n" });
  const refused = applyPrune(w.plan({ withWorktrees: true }), { runner: refusing }).strays;
  assert.deepEqual(refused.kept.map((s) => s.reason), ["git worktree remove refused: fatal: cannot remove a locked working tree"]);
  assert.ok(fs.existsSync(wt));
  fs.rmSync(w.repo, { recursive: true });
  const gone = applyPrune(w.plan({ withWorktrees: true }), { runner: noRunner }).strays;
  assert.deepEqual([gone.removed.length, gone.kept.length], [1, 0]);
  assert.ok(!fs.existsSync(dir));
});

test("a stray worktree with no .git goes without git; one whose .git cannot be read is git's to judge, and stays when git refuses", () => {
  const w = world();
  const { dir, wt, touch } = strayMeasure(w);
  const dotGit = path.join(wt, ".git");
  fs.rmSync(dotGit);
  // A directory where the file belongs: reading it fails with EISDIR, for root too.
  fs.mkdirSync(dotGit);
  touch(OLD);
  const asked = [];
  const refusing = (cmd, args) => (asked.push([cmd, ...args].join(" ")), { status: 128, stdout: "", stderr: "fatal: not a git repository\n" });
  const unreadable = applyPrune(w.plan({ withWorktrees: true }), { runner: refusing }).strays;
  assert.deepEqual(asked.filter((c) => c.includes(wt)), [`git -C ${wt} rev-parse --git-common-dir`]);
  assert.deepEqual([unreadable.removed, unreadable.kept.map((s) => s.reason)], [[], ["git rev-parse failed: fatal: not a git repository"]]);
  assert.ok(fs.existsSync(wt));

  fs.rmdirSync(dotGit);
  touch(OLD);
  const missing = applyPrune(w.plan({ withWorktrees: true }), { runner: noRunner }).strays;
  assert.deepEqual([missing.removed.map((s) => s.dir), missing.kept], [[dir], []]);
  assert.ok(!fs.existsSync(dir));
});

test("planning throws when a directory it must list cannot be listed: loops without their records would look like orphans", () => {
  const w = world();
  w.loop("L1", { outcome: "reached", endedAt: OLD });
  fs.writeFileSync(path.join(w.home, "launches"), "");
  assert.throws(() => w.plan(), /ENOTDIR/);
});

test("without withWorktrees a run that still has a worktree is kept", () => {
  const w = world();
  const dir = w.loop("L1", { outcome: "failed", endedAt: OLD });
  fs.mkdirSync(path.join(dir, "wt-r1"));
  assert.deepEqual(w.prune().kept, [{ id: "L1", repo: w.repo, reason: "kept worktree: run loop.mjs prune to remove it" }]);
  assert.ok(fs.existsSync(path.join(dir, "wt-r1")));
});

test("withWorktrees removes a clean worktree through git, then the run", () => {
  const w = world();
  const { file, dir, wt, git } = withWorktree(w);
  const { removed, kept } = applyPrune(w.plan({ withWorktrees: true }), { runner: realRunner });
  assert.deepEqual(kept, []);
  assert.deepEqual(removed.map((u) => u.worktrees), [[wt]]);
  assert.ok(!git("worktree", "list").includes("wt-r1"));
  assert.ok(!fs.existsSync(dir) && !fs.existsSync(file));
});

test("a worktree git refuses to remove keeps the whole run, and the later run that wins its box", () => {
  const w = world();
  const { file, dir, wt } = withWorktree(w);
  fs.writeFileSync(path.join(wt, "evidence.txt"), "x");
  const later = w.launch("B", { status: "refused", startedAt: "2026-10-02T00:00:00Z" });
  const { removed, kept } = applyPrune(w.plan({ withWorktrees: true }), { runner: realRunner });
  assert.deepEqual(removed, []);
  assert.match(reasons(kept).A, /^git worktree remove refused: .*evidence|^git worktree remove refused: .*untracked/);
  assert.equal(reasons(kept).B, "newer than kept run A");
  for (const f of [file, dir, path.join(wt, "evidence.txt"), later]) assert.ok(fs.existsSync(f), f);
});

/** An old ended improve record on `dim`, dated `day` (MM-DD of 2026). */
const ended = (w, id, day, dim, over = {}) => {
  const at = `2026-${day}T00:00:00Z`;
  return w.launch(id, { status: "refused", startedAt: at, updatedAt: at, dim, ...over });
};

test("a held run keeps only the newest run on each box it claims: the rest of the repo's later runs go", () => {
  const w = world();
  w.loop("LA", { startedAt: "2026-09-01T00:00:00Z" });
  for (const [id, day] of [["B", "09-10"], ["C", "09-20"], ["D", "09-30"]]) ended(w, id, day, "docs");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["B", "C"]);
  assert.deepEqual(reasons(keep), { LA: "unfinished: run loop.mjs resume or abandon on it", D: "newer than kept run LA" });
});

test("runs on other dimensions go unless they win the repo box or a dimension the held run claims", () => {
  const w = world();
  w.loop("LA", { startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "B", "09-10", "tests");
  ended(w, "C", "09-20", "docs");
  ended(w, "D", "09-30", "tests");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["B"]);
  assert.deepEqual(reasons(keep), { LA: "unfinished: run loop.mjs resume or abandon on it", C: "newer than kept run LA", D: "newer than kept run LA" });
});

test("a run kept for its worktree by the automatic prune holds back only the newest run on its box", () => {
  const w = world();
  const dir = w.loop("L1", { outcome: "failed", startedAt: "2026-09-01T00:00:00Z", endedAt: "2026-09-01T00:00:00Z" });
  fs.mkdirSync(path.join(dir, "wt-r1"));
  for (const [id, day] of [["B", "09-10"], ["C", "09-20"], ["D", "09-30"]]) ended(w, id, day, "docs");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["B", "C"]);
  assert.deepEqual(reasons(keep), { L1: "kept worktree: run loop.mjs prune to remove it", D: "newer than kept run L1" });
});

test("a held whole-repo Measure claims every dimension the repo's runs claim: the newest on each stays", () => {
  const w = world();
  w.launch("M", { kind: "measure", dims: null, loopId: "LM", startedAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" });
  w.loop("LM", { kind: "measure", startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "B", "09-10", "docs");
  ended(w, "C", "09-20", "docs");
  ended(w, "D", "09-15", "tests");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["B"]);
  assert.deepEqual(reasons(keep), { M: "unfinished: run loop.mjs resume or abandon on it", D: "newer than kept run M", C: "newer than kept run M" });
});

test("the summary Measure holding the repo box stays beside a held older one, or the older box would come back", () => {
  const w = world();
  w.launch("S0", { kind: "measure", dims: ["docs", "tests"], loopId: "LS0", startedAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" });
  w.loop("LS0", { kind: "measure", startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "S1", "09-05", undefined, { kind: "measure", dims: ["security", "perf"] });
  ended(w, "X", "09-20", "fe");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove, []);
  assert.deepEqual(reasons(keep), { S0: "unfinished: run loop.mjs resume or abandon on it", S1: "newer than kept run S0", X: "newer than kept run S0" });
});

/** A held docs loop, then `S`, a summary Measure on dimensions the loop does not claim: only the repo box can keep it. */
const heldAndSummary = (w) => {
  w.loop("LA", { startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "S", "09-05", undefined, { kind: "measure", dims: ["security", "tests"] });
};
const HELD = "unfinished: run loop.mjs resume or abandon on it";

test("a newest typed audit holds the repo box alone: an older summary Measure goes", () => {
  const w = world();
  heldAndSummary(w);
  ended(w, "T", "09-20", undefined, { origin: "typed", kind: "audit", status: "started", outcome: "done" });
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["S"]);
  assert.deepEqual(reasons(keep), { LA: HELD, T: "newer than kept run LA" });
});

test("a dismissed newest typed audit gives the repo box up: the summary Measure behind it stays", () => {
  const w = world();
  heldAndSummary(w);
  ended(w, "T", "09-20", undefined, { origin: "typed", kind: "audit", status: "started", outcome: "done", dismissedAt: "2026-09-21T00:00:00Z" });
  const { remove, keep } = w.plan();
  assert.deepEqual(remove, []);
  assert.deepEqual(reasons(keep), { LA: HELD, S: "newer than kept run LA", T: "newer than kept run LA" });
});

test("a dismissed summary Measure never holds the repo box: it goes, and the undismissed one behind it stays", () => {
  const w = world();
  heldAndSummary(w);
  ended(w, "S2", "09-10", undefined, { kind: "measure", dims: ["db", "runtime"], dismissedAt: "2026-09-11T00:00:00Z" });
  ended(w, "X", "09-20", "fe-be");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["S2"]);
  assert.deepEqual(reasons(keep), { LA: HELD, S: "newer than kept run LA", X: "newer than kept run LA" });
});

test("only the newest summary Measure that wins a dimension holds the repo box: an older one that wins another goes", () => {
  const w = world();
  heldAndSummary(w);
  ended(w, "S2", "09-10", undefined, { kind: "measure", dims: ["db", "runtime"] });
  ended(w, "X", "09-20", "fe-be");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["S"]);
  assert.deepEqual(reasons(keep), { LA: HELD, S2: "newer than kept run LA", X: "newer than kept run LA" });
});

/** A Measure record of launch dims `dims`, ended on `day`; its own loop, when `loopDims` is given, names those. */
const measured = (w, id, day, dims, loopDims) => {
  const at = `2026-${day}T00:00:00Z`;
  ended(w, id, day, undefined, { kind: "measure", dims, ...(loopDims ? { loopId: `L${id}` } : {}) });
  if (loopDims) w.loop(`L${id}`, { kind: "measure", dimension: undefined, dims: loopDims, outcome: "reached", startedAt: at, endedAt: at });
};

test("P1: a Measure launched for the whole repo is a summary even when its loop measured one dimension, so it stays while it wins the repo box", () => {
  const w = world();
  w.launch("A", { kind: "measure", dims: ["tests", "db"], loopId: "LA", startedAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" });
  w.loop("LA", { kind: "measure", dimension: undefined, dims: ["tests", "db"], startedAt: "2026-09-01T00:00:00Z" });
  measured(w, "B", "09-10", null, ["docs"]);
  ended(w, "C", "09-20", "bugs");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove, []);
  assert.deepEqual(reasons(keep), { A: HELD, B: "newer than kept run A", C: "newer than kept run A" });
});

test("P2: a Measure whose dims are unknown may not claim docs, so the newest run that names docs stays beside it", () => {
  const w = world();
  w.loop("LA", { startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "B", "09-10", "docs");
  measured(w, "M", "09-20", null);
  const { remove, keep } = w.plan();
  assert.deepEqual(remove, []);
  assert.deepEqual(reasons(keep), { LA: HELD, B: "newer than kept run LA", M: "newer than kept run LA" });
});

test("P3: an older run on docs behind the newest one that names it still goes", () => {
  const w = world();
  w.loop("LA", { startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "X", "09-05", "docs");
  ended(w, "B", "09-10", "docs");
  measured(w, "M", "09-20", null);
  assert.deepEqual(w.plan().remove.map((u) => u.id), ["X"]);
});

test("a kept run's winners keep their own boxes' winners in turn; a Measure's boxes come from its loop's dims", () => {
  const w = world();
  w.loop("LA", { startedAt: "2026-09-01T00:00:00Z" });
  ended(w, "W", "09-10", "tests");
  ended(w, "M", "09-20", undefined, { kind: "measure", loopId: "LM" });
  w.loop("LM", { kind: "measure", dims: ["docs", "tests"], outcome: "reached", startedAt: "2026-09-20T00:00:00Z", endedAt: "2026-09-20T00:00:00Z" });
  ended(w, "T", "09-25", "tests");
  ended(w, "Z", "09-30", "security");
  const { remove, keep } = w.plan();
  assert.deepEqual(remove.map((u) => u.id), ["W"]);
  assert.deepEqual(reasons(keep), {
    LA: "unfinished: run loop.mjs resume or abandon on it",
    M: "newer than kept run LA",
    T: "newer than kept run LA",
    Z: "newer than kept run LA",
  });
});

test("a worktree git refuses to remove holds back only the newest run on its box; the others still go", () => {
  const w = world();
  const { wt } = withWorktree(w);
  fs.writeFileSync(path.join(wt, "evidence.txt"), "x");
  const b = ended(w, "B", "10-02", "docs");
  const c = ended(w, "C", "10-03", "docs");
  const { removed, kept } = applyPrune(w.plan({ withWorktrees: true }), { runner: realRunner });
  assert.deepEqual(removed.map((u) => u.id), ["B"]);
  assert.match(reasons(kept).A, /^git worktree remove refused: /);
  assert.equal(reasons(kept).C, "newer than kept run A");
  assert.ok(!fs.existsSync(b) && fs.existsSync(c));
});

test("a run of a repo that no longer exists goes with its worktree directory, without git", () => {
  const w = world();
  const file = w.launch("A", { loopId: "L1" });
  const dir = w.loop("L1", { outcome: "failed", endedAt: OLD });
  fs.mkdirSync(path.join(dir, "wt-r1"));
  fs.rmSync(w.repo, { recursive: true });
  assert.equal(w.prune({ withWorktrees: true }).removed.length, 1);
  assert.ok(!fs.existsSync(dir) && !fs.existsSync(file));
});

test("a repo that cannot be read for any other reason than being gone goes to git: its refusal keeps the worktree", () => {
  const w = world();
  w.launch("A", { loopId: "L1" });
  const dir = w.loop("L1", { outcome: "failed", endedAt: OLD });
  const wt = path.join(dir, "wt-r1");
  fs.mkdirSync(wt);
  // A link to itself: stat fails with ELOOP, for root too, where a parent without permissions (EACCES) would not stop root.
  fs.rmSync(w.repo, { recursive: true });
  fs.symlinkSync(w.repo, w.repo);
  const calls = [];
  const runner = (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 128, stdout: "", stderr: "fatal: cannot change to the repo\n" };
  };
  const { removed, kept } = applyPrune(w.plan({ withWorktrees: true }), { runner });
  assert.deepEqual(calls, [["git", "-C", w.repo, "worktree", "remove", wt]]);
  assert.deepEqual(removed, []);
  assert.deepEqual(reasons(kept), { A: "git worktree remove refused: fatal: cannot change to the repo" });
  assert.ok(fs.existsSync(wt));
});

/** Deletes `w.repo` and makes a new repo with one commit at the same path: what cloning it again leaves an old worktree with. */
function cloneAgain(w, git) {
  fs.rmSync(w.repo, { recursive: true });
  fs.mkdirSync(w.repo);
  git("init", "-q");
  fs.writeFileSync(path.join(w.repo, "b.txt"), "b\n");
  git("add", ".");
  git("commit", "-qm", "new");
}

/** A worktree of the new clone, in a folder of its own, that git stores under the entry name `wt` had in the old one. */
function reuseName(w, git, wt) {
  const entry = path.basename(/^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(wt, ".git"), "utf8"))[1]);
  const live = path.join(w.root, "live", entry);
  git("worktree", "add", "-q", "--detach", live);
  assert.ok(fs.existsSync(path.join(w.repo, ".git", "worktrees", entry)), "the new worktree took the old entry's name");
  return live;
}

const pruneAll = (w, runner = realRunner, over = {}) => applyPrune(w.plan({ withWorktrees: true, ...over }), { runner });
const refuses = () => ({ status: 128, stdout: "", stderr: "fatal: refused\n" });
const REFUSED = "git worktree remove refused: fatal: refused";

test("a run whose repo was cloned again goes with its worktree, and no longer holds the later run that wins its box", () => {
  const w = world();
  const { file, dir, wt, git } = withWorktree(w);
  w.launch("B", { status: "refused", startedAt: "2026-10-02T00:00:00Z" });
  cloneAgain(w, git);
  const { removed, kept } = pruneAll(w);
  assert.deepEqual(kept, []);
  assert.deepEqual(removed.map((u) => u.id), ["A", "B"]);
  for (const f of [file, dir, wt]) assert.ok(!fs.existsSync(f), f);
});

test("a worktree whose repo was cloned again goes with its untracked files: git can no longer say what is in it", () => {
  const w = world();
  const { dir, wt, git } = withWorktree(w);
  fs.writeFileSync(path.join(wt, "evidence.txt"), "x");
  cloneAgain(w, git);
  assert.deepEqual(pruneAll(w).kept, []);
  assert.ok(!fs.existsSync(dir));
});

test("a run whose repo was cloned again goes when the new clone reused its worktree's name, and the new worktree stays", () => {
  const w = world();
  const { dir, wt, git } = withWorktree(w);
  cloneAgain(w, git);
  const live = reuseName(w, git, wt);
  assert.deepEqual(pruneAll(w).kept, []);
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(live, "b.txt")));
  assert.ok(git("worktree", "list", "--porcelain").includes(fs.realpathSync(live)));
});

test("a worktree whose entry alone is gone from its repo goes: git does not know it", () => {
  const w = world();
  const { dir } = withWorktree(w);
  fs.rmSync(path.join(w.repo, ".git", "worktrees", "wt-r1"), { recursive: true });
  assert.deepEqual(pruneAll(w).kept, []);
  assert.ok(!fs.existsSync(dir));
});

test("a locked worktree of a live repo stays, clean or not", () => {
  const w = world();
  const { wt, git } = withWorktree(w);
  git("worktree", "lock", wt);
  const { removed, kept } = pruneAll(w);
  assert.deepEqual(removed, []);
  assert.match(reasons(kept).A, /^git worktree remove refused: /);
  assert.ok(fs.existsSync(path.join(wt, "a.txt")));
});

test("a run's worktree of a git directory that is not there stays, though the run's repo is: its disk may not be mounted", () => {
  const w = world();
  const { wt } = withWorktree(w);
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(w.root, "unmounted", ".git", "worktrees", "wt-r1")}\n`);
  const { removed, kept } = pruneAll(w);
  assert.deepEqual(removed, []);
  assert.match(reasons(kept).A, /^git worktree remove refused: /);
  assert.ok(fs.existsSync(path.join(wt, "a.txt")));
});

test("a worktree git refuses stays while its entry names no other worktree: a path that is not there, or no gitdir file", () => {
  const w = world();
  const { wt } = withWorktree(w);
  const back = path.join(w.repo, ".git", "worktrees", "wt-r1", "gitdir");
  fs.writeFileSync(back, `${path.join(w.root, "moved", ".git")}\n`);
  assert.deepEqual(reasons(pruneAll(w, refuses).kept), { A: REFUSED });
  fs.rmSync(back);
  assert.deepEqual(reasons(pruneAll(w, refuses).kept), { A: REFUSED });
  assert.ok(fs.existsSync(path.join(wt, "a.txt")));
});

/** Asserts the manual prune keeps the live worktree `wt` with its untracked file while the file `damaged` holds each of `texts`, asking real git. */
function staysWhile(w, wt, damaged, texts) {
  const evidence = path.join(wt, "untracked.txt");
  fs.writeFileSync(evidence, "x");
  for (const text of texts) {
    fs.writeFileSync(damaged, text);
    for (const f of [wt, path.dirname(wt)]) fs.utimesSync(f, new Date(OLD), new Date(OLD));
    pruneAll(w);
    assert.ok(fs.existsSync(evidence), `${path.basename(damaged)} holding ${JSON.stringify(text)}`);
  }
}

for (const [what, setup] of [["run", withWorktree], ["stray", strayMeasure]]) {
  test(`a ${what}'s live worktree stays when its entry's gitdir file is damaged: empty, or cut to a path that is no worktree's .git file`, () => {
    const w = world();
    const { wt } = setup(w);
    const entry = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(wt, ".git"), "utf8"))[1];
    const elsewhere = [path.dirname(wt), path.join(w.repo, ".git"), path.join(w.repo, "a.txt")];
    staysWhile(w, wt, path.join(entry, "gitdir"), ["", "\n", ...elsewhere.map((p) => `${p}\n`)]);
  });

  test(`a ${what}'s live worktree stays when its own .git file is cut short: what it names is no worktree entry`, () => {
    const w = world();
    const { wt } = setup(w);
    staysWhile(w, wt, path.join(wt, ".git"), ["", "gitdir: ", `gitdir: ${w.repo.slice(0, -1)}`, `gitdir: ${path.join(w.repo, ".git", "workt")}`]);
  });
}

test("a linked AM_HOME and relative worktree paths do not make a live worktree look like another's, nor hide one cloned again", () => {
  const w = world();
  const { dir, wt, git } = withWorktree(w);
  // The link sits deeper than the home, so a relative path resolved from the linked spelling lands somewhere else.
  const home = path.join(w.root, "deep", "er", "am");
  fs.mkdirSync(path.dirname(home), { recursive: true });
  fs.symlinkSync(w.home, home);
  assert.deepEqual(reasons(pruneAll(w, refuses, { home }).kept), { A: REFUSED });
  const entry = fs.realpathSync(path.join(w.repo, ".git", "worktrees", "wt-r1"));
  const real = fs.realpathSync(wt);
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.relative(real, entry)}\n`);
  fs.writeFileSync(path.join(entry, "gitdir"), `${path.relative(entry, path.join(real, ".git"))}\n`);
  assert.deepEqual(reasons(pruneAll(w, refuses, { home }).kept), { A: REFUSED });
  assert.ok(fs.existsSync(path.join(wt, "a.txt")));
  cloneAgain(w, git);
  assert.deepEqual(pruneAll(w, refuses, { home }).kept, []);
  assert.ok(!fs.existsSync(dir));
});

test("a stray whose repo was cloned again goes when a live worktree reused its name, which stays; its command is rm alone", () => {
  const w = world();
  const { dir, wt, git } = strayMeasure(w);
  cloneAgain(w, git);
  const live = reuseName(w, git, wt);
  assert.equal(strayCommand({ dir, worktrees: [wt] }, realRunner), `rm -r ${dir}`);
  const { strays } = pruneAll(w);
  assert.deepEqual([strays.removed.map((s) => s.dir), strays.kept], [[dir], []]);
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(live, "b.txt")));
  assert.ok(git("worktree", "list", "--porcelain").includes(fs.realpathSync(live)));
});

test("a record's lock file goes with it", () => {
  const w = world();
  const file = w.launch("A", { status: "refused" });
  fs.writeFileSync(`${file}.lock`, "1");
  w.prune();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test("a deletion that throws keeps that run and says why; other repos go on", () => {
  const w = world();
  w.launch("A", { status: "refused" });
  w.launch("Z", { repo: "/z", status: "refused" });
  const rm = (p) => {
    if (p.endsWith("A.json")) throw new Error("EACCES: denied");
    fs.rmSync(p, { recursive: true, force: true });
  };
  const { removed, kept } = applyPrune(w.plan(), { runner: noRunner, rm });
  assert.deepEqual(removed.map((u) => u.id), ["Z"]);
  assert.deepEqual(reasons(kept), { A: "remove failed: EACCES: denied" });
});
