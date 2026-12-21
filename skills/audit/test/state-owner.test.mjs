// state-owner.mjs: one owner at a time for an audit's run state and its destination. The process table is injected everywhere except the two tests that
// exercise the real `ps` reader and the CLI as a subprocess, which only assert on this test process as the owner.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { claimDestination, claimState, cleanupState, findOwner, main, ownerStatus, physicalPath, readProcess, releaseClaim, releaseRun } from "../state-owner.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "state-owner.mjs");
const T0 = "Mon Dec 21 09:00:00 2026";
const T1 = "Mon Dec 21 11:30:00 2026";

/** A fake process table: `procs` is pid → { ppid, lstart, comm }. */
const table = (procs) => (pid) => procs[pid] ?? null;
/** Two host sessions (100 and 200), each with a Bash-call shell below it (101, 201) that the CLI's parent is. */
const procs = () => ({
  100: { ppid: 1, lstart: T0, comm: "claude" },
  101: { ppid: 100, lstart: T0, comm: "/bin/zsh" },
  200: { ppid: 1, lstart: T1, comm: "claude" },
  201: { ppid: 200, lstart: T1, comm: "bash" },
});
const mkdtemp = (prefix) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));

function setup() {
  const home = mkdtemp("so-home-");
  const repo = mkdtemp("so-repo-");
  const state = path.join(home, "audit-state", "repo-a");
  fs.mkdirSync(state, { recursive: true });
  return { home, repo, state, table: procs() };
}
const claim = (s, over = {}) => claimState({ home: s.home, state: s.state, invokedAt: s.repo, ppid: 101, readProc: table(s.table), ...over });

test("findOwner walks past the Bash call's shells to the host session, and reports no match as unverifiable", () => {
  assert.deepEqual(findOwner({ ppid: 101, readProc: table(procs()) }), { pid: 100, lstart: T0, comm: "claude" });
  assert.deepEqual(findOwner({ ppid: 100, readProc: table(procs()) }), { pid: 100, lstart: T0, comm: "claude" });
  const onlyShells = { 10: { ppid: 11, lstart: T0, comm: "-zsh" }, 11: { ppid: 1, lstart: T0, comm: "/bin/bash" } };
  assert.equal(findOwner({ ppid: 10, readProc: table(onlyShells) }), null);
  assert.equal(findOwner({ ppid: 999, readProc: table({}) }), null);
  assert.equal(findOwner({ ppid: 101, readProc: () => { throw new Error("ps unavailable"); } }), null);
});

test("ownerStatus: live, dead (gone, or the pid reused with another start time), unverifiable (no owner, ps failing)", () => {
  const owner = { pid: 100, lstart: T0, comm: "claude" };
  assert.equal(ownerStatus(owner, table(procs())), "live");
  assert.equal(ownerStatus(owner, table({})), "dead");
  assert.equal(ownerStatus(owner, table({ 100: { ppid: 1, lstart: T1, comm: "claude" } })), "dead");
  assert.equal(ownerStatus(null, table(procs())), "unverifiable");
  assert.equal(ownerStatus(owner, () => { throw new Error("boom"); }), "unverifiable");
});

test("the real ps reader sees this process, and nothing at an unused pid", () => {
  const me = readProcess(process.pid);
  assert.equal(me.ppid, process.ppid);
  assert.match(me.lstart, /\d{2}:\d{2}:\d{2} \d{4}$/);
  assert.equal(readProcess(2 ** 22 + 12345), null);
});

test("a claim lives outside the state directory and stores the physical invocation path, the owner's pid and start time, and a random token", () => {
  const s = setup();
  const r = claim(s);
  assert.equal(r.ok, true);
  assert.match(r.token, /^[0-9a-f]{32}$/);
  const files = fs.readdirSync(path.join(s.home, "claims")).filter((f) => f.startsWith("state-"));
  assert.equal(files.length, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(s.home, "claims", files[0]), "utf8"));
  assert.equal(rec.state, s.state);
  assert.equal(rec.invokedAt, s.repo);
  assert.deepEqual(rec.owner, { pid: 100, lstart: T0, comm: "claude" });
  assert.equal(fs.readdirSync(s.state).includes("run-id.txt"), true);
  assert.equal(claim(s, { newToken: () => "x" }).ok, false);
});

test("two live invocations: the second is blocked, names the first's invocation path and owner, and the first's token still works", () => {
  const s = setup();
  const first = claim(s);
  const second = claim(s, { ppid: 201 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "live");
  assert.equal(second.claim.token, first.token);
  assert.equal(releaseRun({ home: s.home, state: s.state, token: first.token }).ok, true);
  assert.equal(claim(s, { ppid: 201 }).ok, true);
});

test("the same session re-enters its own claim with its token, but not without it", () => {
  const s = setup();
  const first = claim(s);
  assert.equal(claim(s).ok, false);
  const again = claim(s, { token: first.token });
  assert.equal(again.ok, true);
  assert.equal(again.token, first.token);
});

test("a crashed owner (gone, or its pid reused) allows reclaim under a new token, and the old token is then stale", () => {
  for (const after of [{}, { 100: { ppid: 1, lstart: T1, comm: "other" } }]) {
    const s = setup();
    const first = claim(s);
    s.table = { ...procs(), 100: undefined, ...after };
    const second = claim(s, { ppid: 201 });
    assert.equal(second.ok, true);
    assert.equal(second.reclaimed, true);
    assert.notEqual(second.token, first.token);
    assert.deepEqual(releaseRun({ home: s.home, state: s.state, token: first.token }), { ok: false, reason: "stale-token" });
    assert.equal(releaseRun({ home: s.home, state: s.state, token: second.token }).ok, true);
  }
});

test("a stale token cannot clean up or release after succession, and the successor's state stays", () => {
  const s = setup();
  const first = claim(s);
  s.table[100] = undefined;
  const second = claim(s, { ppid: 201 });
  fs.writeFileSync(path.join(s.state, "findings-raw.md"), "x");
  assert.deepEqual(cleanupState({ home: s.home, state: s.state, token: first.token }), { ok: false, reason: "stale-token" });
  assert.deepEqual(releaseClaim({ home: s.home, state: s.state, token: first.token }), { ok: false, reason: "stale-token" });
  assert.equal(fs.existsSync(path.join(s.state, "findings-raw.md")), true);
  assert.equal(claim(s).ok, false); // the successor's claim is untouched
  assert.equal(cleanupState({ home: s.home, state: s.state, token: second.token }).ok, true);
});

test("colliding state paths: two checkouts whose paths flatten to one state directory are refused, and a symlink to the same checkout is not a collision", () => {
  const home = mkdtemp("so-home-");
  const base = mkdtemp("so-flat-");
  const one = path.join(base, "a-b", "c");
  const two = path.join(base, "a", "b-c");
  fs.mkdirSync(one, { recursive: true });
  fs.mkdirSync(two, { recursive: true });
  const flat = (p) => p.replace(/\//g, "-").replace(/^-+/, "");
  assert.equal(flat(one), flat(two));
  const state = path.join(home, "audit-state", flat(one));
  fs.mkdirSync(state, { recursive: true });
  const t = table(procs());
  const a = claimState({ home, state, invokedAt: one, ppid: 101, readProc: t });
  assert.equal(a.ok, true);
  const b = claimState({ home, state, invokedAt: two, ppid: 201, readProc: t });
  assert.equal(b.ok, false);
  assert.equal(b.reason, "collision");
  assert.equal(b.claim.invokedAt, one);
  // even after the owner died, a different physical checkout never reuses the state
  const dead = table({});
  assert.equal(claimState({ home, state, invokedAt: two, ppid: 201, readProc: dead }).reason, "collision");
  const link = path.join(base, "link");
  fs.symlinkSync(one, link);
  assert.equal(physicalPath(link), one);
  assert.equal(claimState({ home, state, invokedAt: link, ppid: 201, readProc: dead }).ok, true);
});

test("independent worktrees have independent claims", () => {
  const home = mkdtemp("so-home-");
  const t = table(procs());
  const wt = (n) => {
    const repo = mkdtemp(`so-wt${n}-`);
    const state = path.join(home, "audit-state", `wt${n}`);
    fs.mkdirSync(state, { recursive: true });
    return { repo, state };
  };
  const a = wt(1);
  const b = wt(2);
  assert.equal(claimState({ home, state: a.state, invokedAt: a.repo, ppid: 101, readProc: t }).ok, true);
  assert.equal(claimState({ home, state: b.state, invokedAt: b.repo, ppid: 201, readProc: t }).ok, true);
});

test("an unverifiable owner blocks takeover, the message prints the release-claim command, and release-claim then allows it", () => {
  const s = setup();
  const noHost = { 10: { ppid: 1, lstart: T0, comm: "zsh" } };
  const first = claim(s, { ppid: 10, readProc: table(noHost) });
  assert.equal(first.ok, true);
  assert.equal(first.owner, null);
  const io = (log) => ({ home: s.home, ppid: 201, readProc: table(procs()), out: (x) => log.push(x), err: (x) => log.push(x) });
  const log = [];
  assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo], io(log)), 1);
  const msg = log.join("");
  assert.match(msg, /cannot be verified/);
  assert.ok(msg.includes(s.repo), "names the claim's invocation path");
  const m = msg.match(/release-claim --state "([^"]+)" --token ([0-9a-f]+)/);
  assert.ok(m, msg);
  assert.equal(m[1], s.state);
  assert.equal(m[2], first.token);
  assert.equal(main(["release-claim", "--state", m[1], "--token", m[2]], io([])), 0);
  assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo], io([])), 0);
});

test("release-claim with a token that is not the current one is refused", () => {
  const s = setup();
  claim(s);
  assert.deepEqual(releaseClaim({ home: s.home, state: s.state, token: "nope" }), { ok: false, reason: "stale-token" });
  assert.deepEqual(releaseClaim({ home: s.home, state: path.join(s.home, "audit-state", "other"), token: "nope" }), { ok: false, reason: "no-claim" });
});

test("cleanup deletes the state while the claim is held: a contender between the final check and the deletion is blocked, and the claim is gone after", () => {
  const s = setup();
  const r = claim(s);
  fs.writeFileSync(path.join(s.state, "census.json"), "{}");
  let during;
  const out = cleanupState({
    home: s.home, state: s.state, token: r.token,
    beforeDelete: () => {
      assert.equal(fs.existsSync(path.join(s.state, "census.json")), true);
      during = claim(s, { ppid: 201 });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(during.ok, false);
  assert.equal(during.reason, "live");
  assert.equal(fs.existsSync(s.state), false);
  assert.deepEqual(fs.readdirSync(path.join(s.home, "claims")).filter((f) => f.endsWith(".json")), []);
  fs.mkdirSync(s.state);
  assert.equal(claim(s, { ppid: 201 }).ok, true);
});

test("cleanup refuses a path outside <home>/audit-state/, the folder itself included, and a pause keeps the state", () => {
  const s = setup();
  const r = claim(s);
  const outside = mkdtemp("so-outside-");
  assert.equal(cleanupState({ home: s.home, state: outside, token: r.token }).reason, "outside");
  assert.equal(cleanupState({ home: s.home, state: path.join(s.home, "audit-state"), token: r.token }).reason, "outside");
  fs.writeFileSync(path.join(s.state, "scope.json"), "{}");
  assert.equal(releaseRun({ home: s.home, state: s.state, token: r.token }).ok, true);
  assert.equal(fs.existsSync(path.join(s.state, "scope.json")), true);
  assert.equal(claim(s, { ppid: 201 }).ok, true);
});

// ---- destination -------------------------------------------------------------------------------------------------------------------------------------

function twoRuns() {
  const home = mkdtemp("so-home-");
  const pkg = mkdtemp("so-pkg-");
  const t = table(procs());
  const run = (name, ppid) => {
    const state = path.join(home, "audit-state", name);
    fs.mkdirSync(state, { recursive: true });
    const repo = mkdtemp(`so-${name}-`);
    const c = claimState({ home, state, invokedAt: repo, ppid, readProc: t });
    return { home, state, token: c.token, readProc: t };
  };
  return { home, pkg, t, a: run("a", 101), b: run("b", 201) };
}
const dest = (r, pkg, over = {}) => claimDestination({ home: r.home, state: r.state, token: r.token, destination: pkg, readProc: r.readProc, ...over });

test("a destination claim needs the current state claim's token", () => {
  const { pkg, a } = twoRuns();
  assert.equal(dest({ ...a, token: "bogus" }, pkg).reason, "stale-token");
  assert.equal(dest(a, pkg).ok, true);
  assert.equal(dest(a, pkg).ok, true); // idempotent for the same run
});

test("a root selecting a package and a direct package invocation share one destination; separate worktrees do not", () => {
  const { pkg, a, b } = twoRuns();
  const rootView = path.join(mkdtemp("so-root-"), "pkg");
  fs.symlinkSync(pkg, rootView);
  assert.equal(dest(a, pkg).ok, true);
  const blocked = dest(b, rootView);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "live");
  assert.equal(blocked.claim.destination, path.join(fs.realpathSync(pkg), "audits"));
  assert.equal(dest(b, mkdtemp("so-other-pkg-")).ok, true);
});

test("a destination whose owner died is reclaimed by the next run; releasing it lets another run in", () => {
  const { pkg, a, b } = twoRuns();
  assert.equal(dest(a, pkg).ok, true);
  assert.equal(dest(b, pkg).ok, false);
  assert.equal(releaseRun({ home: a.home, state: a.state, token: a.token, destination: pkg }).ok, true);
  assert.equal(dest(b, pkg).ok, true);
  assert.equal(dest(a, pkg, { readProc: table({ ...procs(), 200: undefined }) }).ok, true);
});

test("releasing the state claim drops the run's destination claims too, and a stale release leaves them", () => {
  const { pkg, a, b } = twoRuns();
  dest(a, pkg);
  assert.equal(releaseRun({ home: a.home, state: a.state, token: "stale", destination: pkg }).reason, "stale-token");
  assert.equal(dest(b, pkg).ok, false);
  assert.equal(releaseRun({ home: a.home, state: a.state, token: a.token }).ok, true);
  assert.equal(dest(b, pkg).ok, true);
});

test("the destination claim carries the state claim's owner, so a blocked contender sees who holds it", () => {
  const { pkg, a, b } = twoRuns();
  dest(a, pkg);
  const r = dest(b, pkg);
  assert.deepEqual(r.claim.owner, { pid: 100, lstart: T0, comm: "claude" });
  assert.equal(r.claim.token, a.token);
});

test("an occupied report slot that no run registered is refused, never overwritten", () => {
  const { pkg, a } = twoRuns();
  fs.mkdirSync(path.join(pkg, "audits"));
  for (const taken of ["2026-12-21-audit.md", "2026-12-22-audit.json"]) {
    const slot = path.join(pkg, "audits", taken.replace(/\.json$/, ".md"));
    fs.writeFileSync(path.join(pkg, "audits", taken), "x");
    assert.equal(dest(a, pkg, { slot }).reason, "slot-occupied");
  }
  assert.equal(dest(a, pkg, { slot: path.join(pkg, "audits", "2026-12-23-audit.md") }).ok, true);
});

test("the owning run resumes its slot under a new claim and token; a reservation whose state is gone does not block", () => {
  const home = mkdtemp("so-home-");
  const pkg = mkdtemp("so-pkg-");
  const repoA = mkdtemp("so-a-");
  const stateA = path.join(home, "audit-state", "a");
  const stateB = path.join(home, "audit-state", "b");
  fs.mkdirSync(stateA, { recursive: true });
  fs.mkdirSync(stateB, { recursive: true });
  const t = table(procs());
  const slot = path.join(pkg, "audits", "2026-12-21-audit.md");
  const c1 = claimState({ home, state: stateA, invokedAt: repoA, ppid: 101, readProc: t });
  assert.equal(claimDestination({ home, state: stateA, token: c1.token, destination: pkg, slot, readProc: t }).ok, true);
  assert.equal(releaseRun({ home, state: stateA, token: c1.token }).ok, true);
  fs.mkdirSync(path.join(pkg, "audits"));
  fs.writeFileSync(slot, "# partial"); // the run wrote its report, then paused
  const c2 = claimState({ home, state: stateA, invokedAt: repoA, ppid: 101, readProc: t });
  assert.equal(claimDestination({ home, state: stateA, token: c2.token, destination: pkg, slot, readProc: t }).ok, true);
  assert.equal(releaseRun({ home, state: stateA, token: c2.token }).ok, true);
  const cb = claimState({ home, state: stateB, invokedAt: mkdtemp("so-b-"), ppid: 201, readProc: t });
  assert.equal(claimDestination({ home, state: stateB, token: cb.token, destination: pkg, slot, readProc: t }).reason, "slot-taken");
  fs.rmSync(stateA, { recursive: true });
  fs.rmSync(slot);
  assert.equal(claimDestination({ home, state: stateB, token: cb.token, destination: pkg, slot, readProc: t }).ok, true);
});

test("cleanup releases the run's destination claims with its state claim", () => {
  const { pkg, a, b } = twoRuns();
  dest(a, pkg);
  assert.equal(cleanupState({ home: a.home, state: a.state, token: a.token }).ok, true);
  assert.equal(dest(b, pkg).ok, true);
});

test("racing processes: of several runs claiming one destination at once exactly one wins, and the others are blocked with exit 1", async () => {
  const home = mkdtemp("so-home-");
  const pkg = mkdtemp("so-pkg-");
  const env = { ...process.env, AM_HOME: home };
  const runs = [0, 1, 2, 3].map((i) => {
    const state = path.join(home, "audit-state", `r${i}`);
    fs.mkdirSync(state, { recursive: true });
    const r = spawnSync(process.execPath, [CLI, "claim", "--state", state, "--invoked-at", mkdtemp("so-r-")], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return { state, token: r.stdout.trim() };
  });
  const codes = await Promise.all(runs.map((r) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "claim", "--state", r.state, "--token", r.token, "--destination", pkg], { env });
    child.on("close", resolve);
  })));
  assert.deepEqual(codes.slice().sort(), [0, 1, 1, 1]);
});

test("the CLI end to end as a subprocess: this test process is the verified owner, and cleanup removes the state", () => {
  const home = mkdtemp("so-home-");
  const state = path.join(home, "audit-state", "e2e");
  fs.mkdirSync(state, { recursive: true });
  const env = { ...process.env, AM_HOME: home };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
  const c = run("claim", "--state", state, "--invoked-at", mkdtemp("so-e2e-"));
  assert.equal(c.status, 0, c.stderr);
  const rec = JSON.parse(fs.readFileSync(path.join(home, "claims", fs.readdirSync(path.join(home, "claims")).find((f) => f.startsWith("state-"))), "utf8"));
  assert.equal(rec.owner.pid, process.pid);
  const again = run("claim", "--state", state, "--invoked-at", rec.invokedAt);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /release-claim --state/);
  assert.equal(run("cleanup", "--state", state, "--token", c.stdout.trim()).status, 0);
  assert.equal(fs.existsSync(state), false);
});

test("usage: no arguments, an unknown command, an unknown flag and a missing flag exit 2", () => {
  const io = { home: mkdtemp("so-home-"), ppid: 101, readProc: table(procs()), out: () => {}, err: () => {} };
  for (const argv of [[], ["nope"], ["claim"], ["claim", "--state", "x"], ["claim", "--bogus"], ["release", "--state", "x"], ["cleanup", "--token", "t"], ["release-claim", "--token", "t"]]) {
    assert.equal(main(argv, io), 2, argv.join(" "));
  }
});
