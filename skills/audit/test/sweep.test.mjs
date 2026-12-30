// sweep.mjs: what crashed or finished runs leave under AM_HOME and nothing else removes — old preview snapshots, interrupted staging directories, recovery
// journals nobody can apply any more, claim files, and the run state of audits whose checkout is gone. Every case is a tmpdir AM_HOME; the process
// table is injected except where the CLI runs as a subprocess.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { digestOf, recoveryDir, writeRecovery } from "../evidence-journal.mjs";
import { claimDestination, claimRecovery, claimState, releaseRun } from "../state-owner.mjs";
import { RETENTION_DAYS, sweepHome, trySweep } from "../sweep.mjs";
import { cliEnv } from "./helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sweep.mjs");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-21T12:00:00Z");
const E1 = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
const E2 = "1f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
// `startedMs` as readProcess gives it: `lstart` names no zone, so without it the owner's age against NOW would depend on the machine's time zone.
const HOST = { 100: { ppid: 1, lstart: "Mon Dec 21 09:00:00 2026", comm: "claude", startedMs: Date.parse("2026-12-21T09:00:00Z") } };
const alive = (pid) => HOST[pid] ?? null;
const dead = () => null;
const unreadable = () => {
  throw new Error("ps unavailable");
};

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const age = (p, ms, now = NOW) => fs.utimesSync(p, new Date(now.getTime() - ms), new Date(now.getTime() - ms));
function preview(home, name, ms, now) {
  const file = path.join(home, "coverage", "previews", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}");
  age(file, ms, now);
  return file;
}
function pendingDir(home, name, ms, now) {
  const dir = path.join(home, "coverage", "pending", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "facts.json"), "{}");
  age(dir, ms, now);
  return dir;
}
/** A state claimed from its own checkout by session 100, with one destination claim and one slot reservation; `gone` deletes the checkout afterwards. */
function run(home, name, { gone = true, manifest = true } = {}) {
  const repo = path.join(home, "..", `${path.basename(home)}-co`, name);
  fs.mkdirSync(repo, { recursive: true });
  const state = path.join(home, "audit-state", name);
  fs.mkdirSync(state, { recursive: true });
  if (manifest) fs.writeFileSync(path.join(state, "manifest.json"), JSON.stringify({ invokedAt: repo }));
  const c = claimState({ home, state, invokedAt: repo, ppid: 100, readProc: alive, startedAt: NOW.getTime() });
  assert.ok(c.ok && c.owner, "the fixture's claim must record its owner");
  const d = claimDestination({ home, state, token: c.token, destination: repo, slot: path.join(repo, "audits", "2026-12-21-audit.md"), readProc: alive });
  assert.ok(d.ok);
  if (gone) fs.rmSync(repo, { recursive: true });
  return { repo, state, token: c.token };
}
/** A home whose sibling checkouts folder (run) is removed with it. */
function homeOf(t) {
  const home = path.join(tmp(t, "sweep-"), "home");
  fs.mkdirSync(home);
  return home;
}
const RUN = "20261220T100000-abc1234";
const PRIOR = "prior\n";
const INTENDED = "intended\n";
/**
 * The recovery journal of run `e` against a checkout of its own, written `ms` ago; it can still be applied. `broken` spoils that one way: the checkout is
 * gone, no report in it carries the run, or its ledger moved on.
 */
function recovery(home, e, ms, { broken, now = NOW } = {}) {
  const repo = path.join(home, "..", `${path.basename(home)}-co`, e);
  fs.mkdirSync(path.join(repo, "audits"), { recursive: true });
  fs.writeFileSync(path.join(repo, "audits", "coverage.json"), PRIOR);
  fs.writeFileSync(path.join(repo, "audits", "2026-12-20-audit.json"), JSON.stringify({ evidenceId: e, runId: RUN }));
  writeRecovery(home, e, { outcome: "failed", prior: PRIOR, intended: INTENDED, priorDigest: digestOf(PRIOR), intendedDigest: digestOf(INTENDED), repoRoot: repo, runId: RUN });
  if (broken === "checkout") fs.rmSync(repo, { recursive: true });
  if (broken === "report") fs.rmSync(path.join(repo, "audits", "2026-12-20-audit.json"));
  if (broken === "ledger") fs.writeFileSync(path.join(repo, "audits", "coverage.json"), "another run's\n");
  const dir = recoveryDir(home, e);
  age(path.join(dir, "journal.json"), ms, now);
  return { dir, repo };
}
const claimFiles = (home) => fs.readdirSync(path.join(home, "claims")).filter((n) => /^(state|dest)-/.test(n));
const reservations = (home) =>
  fs.readdirSync(path.join(home, "claims")).filter((n) => n.startsWith("slots-")).flatMap((n) => Object.values(JSON.parse(fs.readFileSync(path.join(home, "claims", n), "utf8"))));
const sweep = (home, readProc = dead, over = {}) => sweepHome({ home, now: NOW, readProc, ...over });
const reasonOf = (r, p) => r.kept.find((k) => k.path === p)?.reason;

test("previews: one older than the retention goes, a recent one stays, and a name that is not an evidence id is never touched", (t) => {
  const home = homeOf(t);
  const old = preview(home, `${E1}.json`, 31 * DAY);
  const recent = preview(home, `${E2}.json`, DAY);
  const other = preview(home, "notes.json", 400 * DAY);
  const r = sweep(home);
  assert.equal(RETENTION_DAYS, 30);
  assert.deepEqual(r.removed, [old]);
  assert.deepEqual([old, recent, other].map((f) => fs.existsSync(f)), [false, true, true]);
  assert.match(reasonOf(r, recent), /30 days/);
  assert.equal(reasonOf(r, other), undefined);
});

test("staging: a directory older than an hour goes, a minute-old one stays with a reason, and a package is never touched", (t) => {
  const home = homeOf(t);
  const old = pendingDir(home, ".staging-x", 2 * HOUR);
  const live = pendingDir(home, ".staging-y", 60_000);
  const pkg = pendingDir(home, `run-${E1}`, 400 * DAY);
  const r = sweep(home);
  assert.deepEqual(r.removed, [old]);
  assert.deepEqual([old, live, pkg].map((f) => fs.existsSync(f)), [false, true, true]);
  assert.match(reasonOf(r, live), /hour/);
  assert.equal(reasonOf(r, pkg), undefined);
});

test("a linked pending/ or coverage/ throws EVIDENCE_PATH and nothing is removed or followed", (t) => {
  for (const linked of ["pending", "coverage"]) {
    const home = homeOf(t);
    const elsewhere = homeOf(t);
    const staging = pendingDir(elsewhere, ".staging-x", 2 * HOUR);
    const foreign = preview(elsewhere, `${E2}.json`, 31 * DAY);
    const mine = linked === "pending" ? preview(home, `${E1}.json`, 31 * DAY) : foreign;
    const at = linked === "pending" ? path.join("coverage", "pending") : "coverage";
    fs.symlinkSync(path.join(elsewhere, at), path.join(home, at));
    assert.throws(() => sweep(home), (e) => e.code === "EVIDENCE_PATH", linked);
    for (const f of [staging, foreign, mine]) assert.ok(fs.existsSync(f), `${linked}: ${f}`);
  }
});

test("a linked previews/ is kept with a reason and never followed", (t) => {
  const home = homeOf(t);
  const elsewhere = homeOf(t);
  const foreign = preview(elsewhere, `${E1}.json`, 31 * DAY);
  fs.mkdirSync(path.join(home, "coverage"));
  const link = path.join(home, "coverage", "previews");
  fs.symlinkSync(path.dirname(foreign), link);
  assert.match(reasonOf(sweep(home), link), /not a real directory/);
  assert.ok(fs.existsSync(foreign));
});

test("recovery journals: one nobody can apply any more goes after the retention, whatever the cause", (t) => {
  for (const broken of ["checkout", "report", "ledger"]) {
    const home = homeOf(t);
    const old = recovery(home, E1, 31 * DAY, { broken });
    const young = recovery(home, E2, 29 * DAY, { broken });
    const dry = sweep(home, dead, { dryRun: true });
    assert.ok(fs.existsSync(old.dir), broken);
    const r = sweep(home);
    assert.deepEqual(r, dry, broken);
    assert.deepEqual(r.removed, [old.dir], broken);
    assert.deepEqual([old.dir, young.dir].map((d) => fs.existsSync(d)), [false, true], broken);
    assert.equal(reasonOf(r, young.dir), "written within 30 days", broken);
  }
});

test("recovery journals: one that can still be applied, or cannot be read, stays however old it is", (t) => {
  const home = homeOf(t);
  const good = recovery(home, E1, 400 * DAY);
  const bad = recovery(home, E2, 400 * DAY, { broken: "checkout" });
  fs.writeFileSync(path.join(bad.dir, "journal.json"), "{");
  age(path.join(bad.dir, "journal.json"), 400 * DAY);
  const notes = path.join(home, "coverage", "recovery", "notes");
  fs.mkdirSync(notes);
  let r = sweep(home);
  assert.deepEqual(r.removed, []);
  assert.equal(reasonOf(r, good.dir), "its ledger write can still be finished");
  assert.equal(reasonOf(r, bad.dir), "its journal cannot be read");
  assert.equal(reasonOf(r, notes), undefined);
  // The intended ledger already on disk still has its upgrade to stage.
  fs.writeFileSync(path.join(good.repo, "audits", "coverage.json"), INTENDED);
  r = sweep(home);
  assert.equal(reasonOf(r, good.dir), "its ledger write can still be finished");
});

test("recovery journals: a checkout that cannot be read counts as one the journal still applies to", (t) => {
  for (const locked of ["audits", path.join("audits", "2026-12-20-audit.json"), path.join("audits", "coverage.json")]) {
    const home = homeOf(t);
    const j = recovery(home, E1, 400 * DAY);
    const at = path.join(j.repo, locked);
    fs.chmodSync(at, 0o000);
    const r = sweep(home);
    fs.chmodSync(at, 0o755);
    assert.deepEqual(r.removed, [], locked);
    assert.equal(reasonOf(r, j.dir), "its ledger write can still be finished", locked);
  }
});

test("recovery journals: a damaged report counts as one that may carry the run; once repaired without it, the journal goes", (t) => {
  const report = "2026-12-20-audit.json";
  const whole = (e) => JSON.stringify({ evidenceId: e, runId: RUN });
  for (const [label, text] of [["conflict markers", `<<<<<<< HEAD\n${whole(E1)}\n=======\n${whole(E2)}\n>>>>>>> other\n`], ["cut off", whole(E1).slice(0, 20)], ["empty", ""]]) {
    const home = homeOf(t);
    const j = recovery(home, E1, 400 * DAY);
    const file = path.join(j.repo, "audits", report);
    fs.writeFileSync(file, text);
    const r = sweep(home);
    assert.deepEqual(r.removed, [], label);
    assert.equal(reasonOf(r, j.dir), "its ledger write can still be finished", label);
    fs.writeFileSync(file, whole(E2));
    assert.deepEqual(sweep(home).removed, [j.dir], `${label}: every report reads now and none carries the run`);
  }
});

test("recovery journals: a damaged ledger counts as moved on, also beside a damaged report; it is kept for the retention and then goes", (t) => {
  for (const damaged of [["coverage.json"], ["coverage.json", "2026-12-20-audit.json"]]) {
    for (const [days, goes] of [[29, false], [31, true]]) {
      const home = homeOf(t);
      const j = recovery(home, E1, days * DAY);
      for (const n of damaged) fs.writeFileSync(path.join(j.repo, "audits", n), `<<<<<<< HEAD\n${PRIOR}=======\n${INTENDED}>>>>>>> other\n`);
      assert.deepEqual(sweep(home).removed, goes ? [j.dir] : [], `${damaged.join(" and ")}, ${days} days`);
    }
  }
});

test("a linked coverage/recovery/ is kept with a reason and never followed", (t) => {
  const home = homeOf(t);
  const elsewhere = homeOf(t);
  const foreign = recovery(elsewhere, E1, 31 * DAY, { broken: "checkout" });
  fs.mkdirSync(path.join(home, "coverage"));
  const link = path.join(home, "coverage", "recovery");
  fs.symlinkSync(path.dirname(foreign.dir), link);
  const r = sweep(home);
  assert.deepEqual(r.removed, []);
  assert.match(reasonOf(r, link), /not a real directory/);
  assert.ok(fs.existsSync(foreign.dir));
});

test("run state: a dead owner whose checkout is gone loses its state, claims and reservations; another run's stay", (t) => {
  const home = homeOf(t);
  const orphan = run(home, "orphan");
  const other = run(home, "other", { gone: false });
  assert.equal(claimFiles(home).length, 4);
  const r = sweep(home);
  assert.deepEqual(r.removed, [orphan.state]);
  assert.equal(fs.existsSync(orphan.state), false);
  assert.ok(fs.existsSync(other.state));
  assert.equal(claimFiles(home).length, 2);
  assert.deepEqual(reservations(home).map((s) => s.state), [other.state]);
});

test("run state is kept while its owner is live or unverifiable, and while its checkout exists", (t) => {
  const home = homeOf(t);
  const gone = run(home, "gone");
  const live = sweep(home, alive);
  assert.deepEqual(live.removed, []);
  assert.match(reasonOf(live, gone.state), /live/);
  const unknown = sweep(home, unreadable);
  assert.deepEqual(unknown.removed, []);
  assert.match(reasonOf(unknown, gone.state), /cannot be verified/);
  const here = run(home, "here", { gone: false });
  const r = sweep(home);
  assert.deepEqual(r.removed, [gone.state]);
  assert.match(reasonOf(r, here.state), /checkout still exists/);
});

test("run state with an unsettled or unreadable publication is kept as unpublished; a settled one goes", (t) => {
  const home = homeOf(t);
  const at = { half: '{"version":1,"stage":"recovery"}', torn: "{", done: '{"version":1,"stage":"settled"}' };
  const states = {};
  for (const [name, text] of Object.entries(at)) {
    states[name] = run(home, name).state;
    fs.writeFileSync(path.join(states[name], "publication.json"), text);
  }
  const r = sweep(home);
  assert.deepEqual(r.removed, [states.done]);
  assert.equal(reasonOf(r, states.half), "unpublished");
  assert.equal(reasonOf(r, states.torn), "unpublished");
});

test("run state with no claim: the manifest's checkout decides; with no manifest either, only its age does", (t) => {
  const home = homeOf(t);
  const paused = run(home, "paused");
  releaseRun({ home, state: paused.state, token: paused.token });
  const here = run(home, "paused-here", { gone: false });
  releaseRun({ home, state: here.state, token: here.token });
  const bare = (name, ms) => {
    const dir = path.join(home, "audit-state", name);
    fs.mkdirSync(dir);
    age(dir, ms);
    return dir;
  };
  const young = bare("young", DAY);
  const old = bare("old", 31 * DAY);
  const r = sweep(home);
  assert.deepEqual(r.removed.sort(), [old, paused.state].sort());
  assert.match(reasonOf(r, here.state), /checkout still exists/);
  assert.match(reasonOf(r, young), /30 days/);
  assert.deepEqual(reservations(home).map((s) => s.state), [here.state], "the paused orphan's reservation went with it");
});

test("a claim file that cannot be read keeps its own state only", (t) => {
  const home = homeOf(t);
  const bad = run(home, "bad");
  const file = claimFiles(home).find((n) => n.startsWith("state-"));
  const orphan = run(home, "orphan");
  fs.writeFileSync(path.join(home, "claims", file), "{not json");
  const r = sweep(home);
  assert.deepEqual(r.removed, [orphan.state]);
  assert.match(reasonOf(r, bad.state), /unreadable claim file/);
});

test("a claim taken over between the first look and the lock keeps the state", (t) => {
  const home = homeOf(t);
  const orphan = run(home, "orphan");
  let looks = 0;
  const r = sweep(home, (pid) => (looks++ === 0 ? null : alive(pid)));
  assert.deepEqual(r.removed, []);
  assert.match(reasonOf(r, orphan.state), /live/);
  assert.ok(fs.existsSync(orphan.state));
});

/**
 * One claim file of each kind whose run is gone: a registry emptied by an earlier version, a reservation whose state is gone, a state claim whose folder was
 * deleted by hand (its destination claim with it) and a recover-ledger claim nobody released. Session 100 owns the claims. Returns their paths by kind.
 */
function leftClaims(home) {
  const claims = path.join(home, "claims");
  const added = (make) => {
    const before = new Set(fs.existsSync(claims) ? fs.readdirSync(claims) : []);
    make();
    return fs.readdirSync(claims).filter((n) => !before.has(n)).map((n) => path.join(claims, n)).sort();
  };
  const [slots, dest, state] = [/slots-/, /dest-/, /state-/].map((kind) => (files) => files.find((f) => kind.test(path.basename(f))));
  const hand = added(() => fs.rmSync(run(home, "by-hand").state, { recursive: true }));
  const paused = added(() => {
    const p = run(home, "paused");
    releaseRun({ home, state: p.state, token: p.token });
    fs.rmSync(p.state, { recursive: true });
  });
  const [recover] = added(() => {
    const r = claimRecovery({ home, destination: path.join(home, "..", "recovering"), e: E1, ppid: 100, readProc: alive, startedAt: NOW.getTime() });
    assert.ok(r.ok && r.token);
  });
  const empty = path.join(claims, `slots-${"0".repeat(32)}.json`);
  fs.writeFileSync(empty, "{}\n");
  return { registries: [slots(hand), slots(paused), empty], owned: [state(hand), dest(hand), recover] };
}

test("nothing in claims/ outlives its run", (t) => {
  const home = homeOf(t);
  const other = run(home, "other", { gone: false });
  const kept = fs.readdirSync(path.join(home, "claims")).sort();
  const { registries, owned } = leftClaims(home);
  for (const f of [...registries, ...owned]) assert.ok(fs.existsSync(f), "fixture");
  const all = [...registries, ...owned].sort();
  const dry = sweep(home, dead, { dryRun: true });
  for (const f of all) assert.ok(fs.existsSync(f), `dry run: ${f}`);
  const r = sweep(home);
  assert.deepEqual(r, dry);
  assert.deepEqual(r.removed, all);
  assert.deepEqual(fs.readdirSync(path.join(home, "claims")).sort(), kept, "another run's claims stay");
  assert.deepEqual(reservations(home).map((s) => s.state), [other.state]);
});

test("claims whose owner is live or cannot be verified stay; their registries hold no run and go", (t) => {
  for (const [label, readProc] of Object.entries({ live: alive, unverifiable: unreadable })) {
    const home = homeOf(t);
    const { registries, owned } = leftClaims(home);
    const r = sweep(home, readProc);
    assert.deepEqual(r.removed, [...registries].sort(), label);
    for (const f of owned) assert.ok(fs.existsSync(f), `${label}: ${f}`);
  }
});

test("a registry loses the reservations of gone states and keeps the others'", (t) => {
  const home = homeOf(t);
  const here = run(home, "here", { gone: false });
  const claims = path.join(home, "claims");
  const file = path.join(claims, fs.readdirSync(claims).find((n) => n.startsWith("slots-")));
  const reg = JSON.parse(fs.readFileSync(file, "utf8"));
  const [slot] = Object.keys(reg);
  fs.writeFileSync(file, JSON.stringify({ ...reg, [`${slot}-2`]: { runId: E2, state: path.join(home, "audit-state", "gone") } }));
  const dry = sweep(home, dead, { dryRun: true });
  assert.equal(reservations(home).length, 2);
  const r = sweep(home);
  assert.deepEqual(r, dry);
  assert.deepEqual(r.removed, [], "the file stays, so it is not listed");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), reg);
  assert.ok(fs.existsSync(here.state));
});

test("a claim file that cannot be read is kept with a reason and stops no other", (t) => {
  const home = homeOf(t);
  const { registries, owned } = leftClaims(home);
  const bad = [registries[0], owned[0]];
  for (const f of bad) fs.writeFileSync(f, "{not json");
  const r = sweep(home);
  assert.deepEqual(r.removed, [...registries, ...owned].filter((f) => !bad.includes(f)).sort());
  for (const f of bad) assert.match(reasonOf(r, f), /unreadable claim file/);
});

test("an orphan state swept with a reservation of an older run beside its own: the dry run names the same items", (t) => {
  const home = homeOf(t);
  const orphan = run(home, "orphan");
  const claims = path.join(home, "claims");
  const file = path.join(claims, fs.readdirSync(claims).find((n) => n.startsWith("slots-")));
  const reg = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...reg, "/older.md": { runId: E2, state: path.join(home, "audit-state", "gone") } }));
  fs.writeFileSync(path.join(claims, `slots-${"0".repeat(32)}.json`), "{}\n");
  const dry = sweep(home, dead, { dryRun: true });
  const r = sweep(home);
  assert.deepEqual(r, dry);
  assert.ok(r.removed.includes(orphan.state));
  assert.deepEqual(fs.readdirSync(claims), []);
});

test("an empty or missing home sweeps nothing and creates nothing", (t) => {
  const home = path.join(homeOf(t), "never-made");
  assert.deepEqual(sweep(home), { removed: [], kept: [] });
  assert.equal(fs.existsSync(home), false);
});

test("dryRun names what a real sweep removes and removes nothing", (t) => {
  const home = homeOf(t);
  const paths = [pendingDir(home, ".staging-x", 2 * HOUR), preview(home, `${E1}.json`, 31 * DAY), recovery(home, E1, 31 * DAY, { broken: "checkout" }).dir, run(home, "orphan").state];
  const dry = sweep(home, dead, { dryRun: true });
  for (const p of paths) assert.ok(fs.existsSync(p), p);
  assert.equal(claimFiles(home).length, 2);
  assert.deepEqual(dry.removed, paths);
  assert.deepEqual(sweep(home), dry);
});

test("trySweep never throws: a refused folder is one reported line", (t) => {
  const home = homeOf(t);
  fs.mkdirSync(path.join(home, "coverage"));
  fs.symlinkSync(homeOf(t), path.join(home, "coverage", "pending"));
  const said = [];
  assert.equal(trySweep({ home, now: NOW, readProc: dead }, (s) => said.push(s)), null);
  assert.equal(said.length, 1);
  assert.match(said[0], /^sweep: refusing .*pending/);
});

test("an item that cannot be deleted is kept as `remove failed`, the others still go, and trySweep reports it in one line", { skip: process.getuid?.() === 0 }, (t) => {
  // Each maker returns the item and the folder whose write permission its deletion needs.
  const kinds = {
    staging: (home) => ((p) => [p, p])(pendingDir(home, ".staging-x", 2 * HOUR)),
    preview: (home) => ((p) => [p, path.dirname(p)])(preview(home, `${E1}.json`, 31 * DAY)),
    "run state": (home) => ((p) => [p, p])(run(home, "stuck").state),
  };
  for (const [kind, make] of Object.entries(kinds)) {
    const home = homeOf(t);
    const [item, folder] = make(home);
    const other = kind === "run state" ? preview(home, `${E2}.json`, 31 * DAY) : run(home, "orphan").state;
    const said = [];
    let swept;
    fs.chmodSync(folder, 0o555);
    try {
      swept = trySweep({ home, now: NOW, readProc: dead }, (line) => said.push(line));
    } finally {
      fs.chmodSync(folder, 0o755);
    }
    assert.ok(fs.existsSync(item), `fixture: the ${kind} could not be deleted`);
    assert.deepEqual(swept.removed, [other], kind);
    assert.match(reasonOf(swept, item) ?? "", /^remove failed: .*EACCES/, kind);
    assert.deepEqual(said, [`sweep: ${item}: ${reasonOf(swept, item)}`], kind);
  }
});

test("an item another sweep removes after this one listed it is neither removed nor a failure", (t) => {
  // Each maker returns the item and the folder it is listed from.
  const kinds = {
    staging: (home) => ((p) => [p, path.dirname(p)])(pendingDir(home, ".staging-x", 2 * HOUR)),
    preview: (home) => ((p) => [p, path.dirname(p)])(preview(home, `${E1}.json`, 31 * DAY)),
    "run state": (home) => ((p) => [p, path.dirname(p)])(run(home, "orphan").state),
  };
  for (const [kind, make] of Object.entries(kinds)) {
    const home = homeOf(t);
    const [item, folder] = make(home);
    const real = fs.readdirSync;
    let other = null;
    const listing = t.mock.method(fs, "readdirSync", (dir, ...rest) => {
      const names = real(dir, ...rest);
      if (dir === folder && !other) {
        other = { removed: [] }; // the other sweep lists the folder too
        other = sweep(home);
      }
      return names;
    });
    const said = [];
    const swept = trySweep({ home, now: NOW, readProc: dead }, (line) => said.push(line));
    listing.mock.restore();
    assert.deepEqual(other?.removed, [item], `fixture: the other sweep took the ${kind}`);
    assert.deepEqual(swept, { removed: [], kept: [] }, kind);
    assert.deepEqual(said, [], kind);
  }
});

test("the CLI: --dry-run and the real sweep print the same lines, the first deleting nothing; bad arguments exit 2, a linked folder 1", (t) => {
  const home = homeOf(t);
  const now = new Date();
  const old = preview(home, `${E1}.json`, 31 * DAY, now);
  const staging = pendingDir(home, ".staging-x", 2 * HOUR, now);
  const live = pendingDir(home, ".staging-y", 60_000, now);
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: cliEnv({ AM_HOME: home }) });
  const dry = cli("--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, new RegExp(`^remove ${staging}\nremove ${old}\nkept ${live}: .+\n$`));
  assert.ok(fs.existsSync(old) && fs.existsSync(staging));
  const real = cli();
  assert.equal(real.status, 0, real.stderr);
  assert.equal(real.stdout, dry.stdout);
  assert.deepEqual([old, staging, live].map((f) => fs.existsSync(f)), [false, false, true]);
  assert.equal(cli("extra").status, 2);
  assert.equal(cli("--nope").status, 2);
  fs.rmSync(path.join(home, "coverage", "pending"), { recursive: true });
  fs.symlinkSync(homeOf(t), path.join(home, "coverage", "pending"));
  const linked = cli();
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /^sweep\.mjs: refusing /);
});
