// sweep.mjs: what crashed or finished runs leave under AM_HOME and nothing else removes — old preview snapshots, interrupted staging directories and the run
// state of audits whose checkout is gone. Every case is a tmpdir AM_HOME; the process table is injected except where the CLI runs as a subprocess.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { claimDestination, claimState, releaseRun } from "../state-owner.mjs";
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

test("an empty or missing home sweeps nothing and creates nothing", (t) => {
  const home = path.join(homeOf(t), "never-made");
  assert.deepEqual(sweep(home), { removed: [], kept: [] });
  assert.equal(fs.existsSync(home), false);
});

test("dryRun names what a real sweep removes and removes nothing", (t) => {
  const home = homeOf(t);
  const paths = [pendingDir(home, ".staging-x", 2 * HOUR), preview(home, `${E1}.json`, 31 * DAY), run(home, "orphan").state];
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
