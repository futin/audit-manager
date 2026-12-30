// state-owner.mjs: one owner at a time for an audit's run state and its destination. The process table is injected everywhere except the two tests that
// exercise the real `ps` reader and the CLI as a subprocess, which only assert on this test process as the owner.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { withFileLock } from "../file-lock.mjs";
import { readProcess } from "../process-identity.mjs";
import { processStartedAt, claimDestination, claimState as claimStateAt, cleanupState, findOwner as findOwnerAt, main, ownerStatus, physicalPath, releaseClaim, releaseRun, claimRecovery, sweepStates } from "../state-owner.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "state-owner.mjs");
const T0 = "Mon Dec 21 09:00:00 2026";
const T1 = "Mon Dec 21 11:30:00 2026";
const SHELL = "Mon Dec 21 11:59:59 2026"; // the Bash call's shell: started a second before the CLI
const CLI_AT = Date.parse("Mon Dec 21 12:00:00 2026");
const claimState = (a) => claimStateAt({ startedAt: CLI_AT, ...a });
const findOwner = (a) => findOwnerAt({ startedAt: CLI_AT, ...a });
/** Blocks until this process is old enough that the real CLI's parent (this process) counts as outliving the call. */
const ageProcess = () => { while (process.uptime() < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); };

/** A fake process table: `procs` is pid → { ppid, lstart, comm }. */
const table = (procs) => (pid) => procs[pid] ?? null;
/** Two host sessions (100 and 200), each with a Bash-call shell below it (101, 201) that the CLI's parent is. */
const procs = () => ({
  100: { ppid: 1, lstart: T0, comm: "claude" },
  101: { ppid: 100, lstart: SHELL, comm: "/bin/zsh" },
  200: { ppid: 1, lstart: T1, comm: "claude" },
  201: { ppid: 200, lstart: SHELL, comm: "bash" },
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

test("findOwner takes the first ancestor that is neither a shell/wrapper by name nor younger than the margin, and reports no match as unverifiable", () => {
  assert.deepEqual(findOwner({ ppid: 101, readProc: table(procs()) }), { pid: 100, lstart: T0, comm: "claude" });
  assert.deepEqual(findOwner({ ppid: 100, readProc: table(procs()) }), { pid: 100, lstart: T0, comm: "claude" });
  // a short-lived wrapper no name list knows is as young as the call: skipped by age
  const unlisted = { ...procs(), 102: { ppid: 101, lstart: SHELL, comm: "mystery-wrap" }, 103: { ppid: 102, lstart: SHELL, comm: "mystery-wrap" } };
  assert.equal(findOwner({ ppid: 103, readProc: table(unlisted) }).pid, 100);
  // a long-running shell that outlives the call is skipped by name, so the host above it is the owner
  const persistent = { 10: { ppid: 1, lstart: T0, comm: "claude" }, 11: { ppid: 10, lstart: T1, comm: "-zsh" }, 12: { ppid: 11, lstart: SHELL, comm: "/usr/bin/sandbox-exec" } };
  assert.equal(findOwner({ ppid: 12, readProc: table(persistent) }).pid, 10);
  const onlyYoung = { 10: { ppid: 11, lstart: SHELL, comm: "-zsh" }, 11: { ppid: 1, lstart: SHELL, comm: "/bin/bash" } };
  assert.equal(findOwner({ ppid: 10, readProc: table(onlyYoung) }), null);
  assert.equal(findOwner({ ppid: 10, readProc: table({ 10: { ppid: 1, lstart: "garbage", comm: "x" } }) }), null);
  assert.equal(findOwner({ ppid: 999, readProc: table({}) }), null);
  assert.equal(findOwner({ ppid: 101, readProc: () => { throw new Error("ps unavailable"); } }), null);
});

test("the age margin is judged at ps's whole-second resolution: a shell 1-2 s older than the CLI is skipped, a host more than 2 s older is chosen, one too young fails closed", () => {
  const at = (sec) => `Mon Dec 21 11:59:${String(sec).padStart(2, "0")} 2026`;
  const chain = (hostSec, shellSec) => ({ 1: null, 20: { ppid: 1, lstart: at(hostSec), comm: "host" }, 21: { ppid: 20, lstart: at(shellSec), comm: "unlisted" } });
  const CLI_MID = CLI_AT + 700; // 12:00:00.7: the CLI started within second 12:00:00
  const owner = (t) => findOwnerAt({ ppid: 21, readProc: table(t), startedAt: CLI_MID })?.pid ?? null;
  for (const shellSec of [59, 58]) assert.equal(owner(chain(50, shellSec)), 20, `shell ${60 - shellSec}s older is skipped, host chosen`);
  assert.equal(owner(chain(57, 58)), 20, "host exactly 3 s older is chosen");
  assert.equal(owner(chain(58, 58)), null, "host only 2 s older is too young: unverifiable");
  assert.equal(owner(chain(59, 59)), null, "host 1 s older is too young");
  assert.equal(findOwnerAt({ ppid: 21, readProc: table(chain(57, 59)), startedAt: CLI_AT + 999 })?.pid, 20, "sub-second part of the CLI start does not move the boundary");
  assert.equal(owner(chain(57, 57)), 21, "an unlisted ancestor 3 s older is itself old enough: names are only a denylist");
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
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout; // a pid that just exited
  assert.equal(readProcess(Number(gone)), null);
  // An invalid pid is ps failing, not a process that is absent. -1 is refused with a message by both BSD ps ("Invalid process id") and procps
  // ("process ID out of range"); a pid merely above the maximum is not: procps prints nothing and exits 1, the same as an absent process.
  assert.throws(() => readProcess(-1), /ps exited 1/);
  assert.ok(Math.abs(me.startedMs - processStartedAt()) < 5000, "startedMs is the UTC start instant");
  ageProcess();
  assert.equal(findOwnerAt({ ppid: process.pid, readProc: readProcess, startedAt: Date.now() }).pid, process.pid);
});

test("the start time ps prints does not depend on the caller's time zone", () => {
  const code = `import { readProcess } from ${JSON.stringify(path.join(path.dirname(CLI), "process-identity.mjs"))}; process.stdout.write(readProcess(${process.pid}).lstart);`;
  const seen = ["Pacific/Auckland", "America/Los_Angeles"].map((TZ) => spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, TZ } }).stdout);
  assert.equal(seen[0], readProcess(process.pid).lstart);
  assert.equal(seen[1], seen[0]);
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
  assert.equal(fs.readdirSync(s.state).includes("evidence-id.txt"), true);
});

test("two live invocations: the second is blocked, names the first's invocation path and owner, and the first's token still works", () => {
  const s = setup();
  const first = claim(s);
  const second = claim(s, { ppid: 201 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "live");
  assert.equal(second.claim.token, first.token);
  // what the CLI tells the blocked session: the first's invocation path and owner (pid, command, start time)
  const log = [];
  const io = { home: s.home, ppid: 201, readProc: table(procs()), startedAt: CLI_AT, out: (x) => log.push(x), err: (x) => log.push(x) };
  assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo], io), 1);
  const msg = log.join("");
  assert.ok(msg.includes(`invoked from: ${s.repo}`), msg);
  assert.ok(msg.includes(`owner: pid 100 (claude), started ${T0}`), msg);
  assert.equal(releaseRun({ home: s.home, state: s.state, token: first.token }).ok, true);
  assert.equal(claim(s, { ppid: 201 }).ok, true);
});

test("the same host session re-enters its own claim and gets its token back", () => {
  const s = setup();
  const first = claim(s);
  const again = claim(s);
  assert.equal(again.ok, true);
  assert.equal(again.token, first.token);
  assert.equal(again.reclaimed, false);
});

test("a second live session is blocked even when it presents the first one's token, which sits readable in the shared state", () => {
  const s = setup();
  const first = claim(s);
  const b = claim(s, { ppid: 201 });
  assert.equal(b.ok, false);
  assert.equal(b.reason, "live");
  // the CLI takes no token on a state claim at all
  const io = { home: s.home, ppid: 201, readProc: table(procs()), startedAt: CLI_AT, out: () => {}, err: () => {} };
  assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo, "--token", first.token], io), 2);
  assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo], io), 1);
  // the owner on file is still A, and A's token still releases
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, "claims", fs.readdirSync(path.join(s.home, "claims")).find((f) => f.startsWith("state-"))), "utf8")).owner.pid, 100);
  assert.equal(releaseRun({ home: s.home, state: s.state, token: first.token }).ok, true);
});

test("an unverifiable owner never re-enters: two sessions that both cannot be verified do not look like one", () => {
  const s = setup();
  const noHost = table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } });
  assert.equal(claim(s, { ppid: 10, readProc: noHost }).ok, true);
  assert.equal(claim(s, { ppid: 10, readProc: noHost }).reason, "unverifiable");
});

test("the CLI warns that a claim with no host session above it blocks takeover, and prints no warning for a verified one", () => {
  const run = (over) => {
    const s = setup();
    const out = [];
    const err = [];
    const io = { home: s.home, ppid: 101, readProc: table(procs()), startedAt: CLI_AT, out: (x) => out.push(x), err: (x) => err.push(x), ...over };
    assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo], io), 0);
    assert.match(out.join(""), /^[0-9a-f]+\n$/, "stdout is the token alone");
    return err.join("");
  };
  const noHost = table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } });
  assert.match(run({ ppid: 10, readProc: noHost }), /^state-owner\.mjs: warning: no host session found .* blocks takeover until released\n$/);
  assert.equal(run({}), "");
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

test("re-entry needs the same start time as well as the same pid: a new session on a reused pid is a takeover with a new token", () => {
  const s = setup();
  const first = claim(s);
  // pid 100 now belongs to a different process (started at T1) whose Bash-call shell is 101
  s.table = { ...procs(), 100: { ppid: 1, lstart: T1, comm: "claude" } };
  const second = claim(s);
  assert.equal(second.ok, true);
  assert.equal(second.reclaimed, true);
  assert.notEqual(second.token, first.token);
  assert.deepEqual(second.owner, { pid: 100, lstart: T1, comm: "claude" });
});

// ---- a clock step, and a reused pid, for a claim with the owner's startId and for one an older copy wrote without it ----

const NOON = Date.parse("2026-12-21T12:00:00Z");
/** The hosts and shells of `procs` as Linux gives them. */
const linuxProcs = () => {
  const ids = { 100: 900, 101: 1_979_900, 200: 900_900, 201: 1_979_901 };
  return Object.fromEntries(Object.entries(procs()).map(([pid, p]) => [pid, { ...p, startedMs: Date.parse(`${p.lstart} UTC`), startId: `linux:boot:${ids[pid]}` }]));
};
const T0_STEPPED = "Mon Dec 21 09:00:01 2026";
/** The same processes after the clock stepped one second forward. */
const stepped = () => ({ ...linuxProcs(), 100: { ...linuxProcs()[100], lstart: T0_STEPPED, startedMs: Date.parse(`${T0_STEPPED} UTC`) } });
/** Pid 100 as another process, started at T1 (11:30). */
const reused = () => ({ ...linuxProcs(), 100: { ...linuxProcs()[200], startId: "linux:boot:900901" } });
const claimedOn = (s, over = {}) => claim(s, { startedAt: NOON, ...over });
const claimFilesOf = (home, kind) => fs.readdirSync(path.join(home, "claims")).filter((f) => f.startsWith(`${kind}-`)).map((f) => path.join(home, "claims", f));
/** Dates every claim under `home` to 10:00, and with `old` drops the owner's startId, as an older copy of the skills wrote them. */
function dateClaims(home, { old }) {
  for (const f of [...claimFilesOf(home, "state"), ...claimFilesOf(home, "dest")]) {
    const rec = JSON.parse(fs.readFileSync(f, "utf8"));
    if (old) delete rec.owner.startId;
    fs.writeFileSync(f, JSON.stringify({ ...rec, claimedAt: "2026-12-21T10:00:00.000Z" }));
  }
}

test("a claim records the owner's startId when the process has one", () => {
  const s = { ...setup(), table: linuxProcs() };
  claimedOn(s);
  const rec = JSON.parse(fs.readFileSync(claimFilesOf(s.home, "state")[0], "utf8"));
  assert.deepEqual(rec.owner, { pid: 100, lstart: T0, comm: "claude", startId: "linux:boot:900" });
});

for (const old of [false, true]) {
  const which = old ? "an older claim without a startId" : "a claim with a startId";
  test(`${which}: after a clock step its owner still holds it against a second session and gets its own token back`, () => {
    const s = { ...setup(), table: linuxProcs() };
    const first = claimedOn(s);
    dateClaims(s.home, { old });
    s.table = stepped();
    const other = claimedOn(s, { ppid: 201 });
    assert.deepEqual([other.ok, other.reason], [false, "live"]);
    const again = claimedOn(s);
    assert.deepEqual([again.ok, again.token, again.reclaimed], [true, first.token, false]);
  });

  test(`${which}: after its owner's pid was reused it is taken over, by a second session and by the process that has the pid now`, () => {
    for (const ppid of [201, 101]) {
      const s = { ...setup(), table: linuxProcs() };
      const first = claimedOn(s);
      dateClaims(s.home, { old });
      s.table = reused();
      const next = claimedOn(s, { ppid });
      assert.deepEqual([next.ok, next.reclaimed], [true, true], `from ${ppid}`);
      assert.notEqual(next.token, first.token);
    }
  });

  test(`${which}: a destination, a report slot, a ledger recovery and the sweep all see its owner live after a clock step`, () => {
    const s = { ...setup(), table: linuxProcs() };
    const pkg = mkdtemp("so-pkg-");
    const slot = path.join(pkg, "audits", "2026-12-21-audit.md");
    const { token } = claimedOn(s);
    assert.equal(claimDestination({ home: s.home, state: s.state, token, destination: pkg, slot, readProc: table(s.table) }).ok, true);
    const b = path.join(s.home, "audit-state", "repo-b");
    fs.mkdirSync(b);
    const second = claimedOn(s, { state: b, ppid: 201 });
    dateClaims(s.home, { old });
    const readProc = table(stepped());
    const claimB = (over) => claimDestination({ home: s.home, state: b, token: second.token, destination: pkg, readProc, ...over });
    assert.equal(claimB().reason, "live", "the destination");
    assert.equal(claimRecovery({ home: s.home, destination: pkg, e: "e", ppid: 201, readProc, startedAt: NOON }).reason, "live", "a ledger recovery");
    fs.rmSync(s.repo, { recursive: true }); // the checkout gone: only a live owner still holds the state
    assert.equal(sweepStates({ home: s.home, readProc, dryRun: true }).kept.find((k) => k.path === s.state)?.reason, "its audit session is live", "the sweep");
    fs.rmSync(claimFilesOf(s.home, "dest")[0]); // only the reservation is left
    assert.equal(claimB({ slot }).reason, "slot-taken", "the slot");
  });
}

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
  // the CLI says so, whether the owner lives or cannot be verified, and names the other checkout
  for (const readProc of [t, () => { throw new Error("ps unavailable"); }]) {
    const log = [];
    const io = { home, ppid: 201, readProc, startedAt: CLI_AT, out: (x) => log.push(x), err: (x) => log.push(x) };
    assert.equal(main(["claim", "--state", state, "--invoked-at", two], io), 1);
    const msg = log.join("");
    assert.ok(msg.startsWith(`state-owner.mjs: blocked: state ${state} belongs to a different checkout.\n`), msg);
    assert.ok(msg.includes(`invoked from: ${one}\n`), msg);
  }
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
  const noHost = { 10: { ppid: 1, lstart: SHELL, comm: "zsh" } };
  const first = claim(s, { ppid: 10, readProc: table(noHost) });
  assert.equal(first.ok, true);
  assert.equal(first.owner, null);
  const io = (log) => ({ home: s.home, ppid: 201, readProc: table(procs()), startedAt: CLI_AT, out: (x) => log.push(x), err: (x) => log.push(x) });
  const log = [];
  assert.equal(main(["claim", "--state", s.state, "--invoked-at", s.repo], io(log)), 1);
  const msg = log.join("");
  assert.match(msg, /cannot be verified/);
  assert.ok(msg.includes(s.repo), "names the claim's invocation path");
  const m = msg.match(/release-claim --state (\S+) --token ([0-9a-f]+)/);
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

test("cleanup re-checks the claim after the delete: a successor that took over meanwhile keeps its claim and destination claim", () => {
  const s = setup();
  const pkg = mkdtemp("so-pkg-");
  const first = claim(s);
  let successor;
  const out = cleanupState({
    home: s.home, state: s.state, token: first.token,
    beforeDelete: () => {
      assert.equal(releaseClaim({ home: s.home, state: s.state, token: first.token }).ok, true);
      successor = claim(s, { ppid: 201 });
      fs.mkdirSync(s.state, { recursive: true });
      assert.equal(claimDestination({ home: s.home, state: s.state, token: successor.token, destination: pkg, readProc: table(procs()) }).ok, true);
    },
  });
  assert.equal(out.ok, true);
  assert.equal(successor.ok, true);
  const names = fs.readdirSync(path.join(s.home, "claims")).filter((f) => f.endsWith(".json"));
  assert.equal(names.filter((f) => f.startsWith("state-")).length, 1, "the successor's state claim survives");
  assert.equal(names.filter((f) => f.startsWith("dest-")).length, 1, "the successor's destination claim survives");
  assert.equal(claim(s, { ppid: 201 }).token, successor.token);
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

test("cleanup drops the run's slot reservation: after cleanup a fresh claim on the same $STATE can reserve the same slot", () => {
  const { pkg, a } = twoRuns();
  const slot = path.join(pkg, "audits", "2026-12-21-audit.md");
  assert.equal(dest(a, pkg, { slot }).ok, true);
  const repo = mkdtemp("so-again-");
  assert.equal(cleanupState({ home: a.home, state: a.state, token: a.token }).ok, true);
  fs.mkdirSync(a.state, { recursive: true });
  const again = claimState({ home: a.home, state: a.state, invokedAt: repo, ppid: 101, readProc: a.readProc });
  assert.equal(again.ok, true);
  assert.deepEqual(dest({ ...a, token: again.token }, pkg, { slot }), { ok: true, token: again.token });
});

const slotFiles = (home) => fs.readdirSync(path.join(home, "claims")).filter((n) => n.startsWith("slots-"));

test("cleanup and release-claim delete the slot registry of a run that held its only reservation", () => {
  for (const end of [(r) => cleanupState({ home: r.home, state: r.state, token: r.token }), (r) => releaseClaim({ home: r.home, state: r.state, token: r.token })]) {
    const { pkg, a } = twoRuns();
    assert.equal(dest(a, pkg, { slot: path.join(pkg, "audits", "2026-12-21-audit.md") }).ok, true);
    assert.equal(slotFiles(a.home).length, 1, "fixture");
    assert.equal(end(a).ok, true);
    assert.deepEqual(slotFiles(a.home), []);
  }
});

test("cleanup leaves another run's reservation in the same registry, and deletes one that is already empty", () => {
  const { pkg, a, b } = twoRuns();
  const slots = ["2026-12-21-audit.md", "2026-12-21-audit-2.md"].map((n) => path.join(pkg, "audits", n));
  assert.equal(dest(a, pkg, { slot: slots[0] }).ok, true);
  assert.equal(releaseRun({ home: a.home, state: a.state, token: a.token, destination: pkg }).ok, true);
  assert.equal(dest(b, pkg, { slot: slots[1] }).ok, true);
  const [file] = slotFiles(a.home);
  fs.writeFileSync(path.join(a.home, "claims", `slots-${"0".repeat(32)}.json`), "{}\n");
  assert.equal(cleanupState({ home: a.home, state: a.state, token: a.token }).ok, true);
  assert.deepEqual(slotFiles(a.home), [file]);
  const reg = JSON.parse(fs.readFileSync(path.join(a.home, "claims", file), "utf8"));
  assert.deepEqual(Object.keys(reg).map((p) => path.basename(p)), [path.basename(slots[1])]);
});

// What the CLI prints when it could not take the claims lock within its wait, and how long a racing test keeps retrying that answer before it fails.
const BUSY = "the claims lock is busy";
const BUSY_LIMIT_MS = 120_000;

test("racing processes: of several runs claiming one destination at once exactly one wins, and the others are blocked with exit 1", async () => {
  ageProcess();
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
  const claimOnce = (r) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "claim", "--state", r.state, "--token", r.token, "--destination", pkg], { env });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stderr }));
  });
  // Each contender runs `ps` under the claims lock, so on a loaded machine one can wait past the lock's limit. That answer says to retry, and decides nothing.
  const deadline = Date.now() + BUSY_LIMIT_MS;
  const codes = await Promise.all(runs.map(async (r) => {
    for (;;) {
      const out = await claimOnce(r);
      if (!out.stderr.includes(BUSY) || Date.now() > deadline) return out;
    }
  }));
  assert.deepEqual(codes.map((c) => c.code).sort(), [0, 1, 1, 1]);
  // a blocked contender is refused by the destination claim, not by a busy claims lock
  for (const c of codes.filter((x) => x.code === 1)) assert.match(c.stderr, /blocked: destination/);
});

test("the destination claim's read and write happen under the claims lock: another taker finds it busy in between", () => {
  const { pkg, a } = twoRuns();
  let busy;
  const r = dest(a, pkg, {
    beforeWrite: () => {
      busy = withFileLock(path.join(a.home, "claims", "claims.lock"), () => "taken", { waitMs: 0 }).busy;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(busy, true, "a second taker got the claims lock between the read of the claim and its write");
});

test("the CLI end to end as a subprocess: this test process is the verified owner, and cleanup removes the state", () => {
  ageProcess();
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
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout.trim(), c.stdout.trim()); // the same session gets its own token back
  assert.equal(run("cleanup", "--state", state, "--token", c.stdout.trim()).status, 0);
  assert.equal(fs.existsSync(state), false);
});

test("the CLI's cleanup also sweeps an orphaned state beside it; a sweep that throws costs one stderr line, never the exit code", () => {
  ageProcess();
  const home = mkdtemp("so-home-");
  const env = { ...process.env, AM_HOME: home };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
  const claimed = (name) => {
    const state = path.join(home, "audit-state", name);
    fs.mkdirSync(state, { recursive: true });
    const c = run("claim", "--state", state, "--invoked-at", mkdtemp("so-sweep-"));
    assert.equal(c.status, 0, c.stderr);
    return { state, token: c.stdout.trim() };
  };
  const orphan = path.join(home, "audit-state", "orphan");
  fs.mkdirSync(orphan, { recursive: true });
  fs.writeFileSync(path.join(orphan, "manifest.json"), JSON.stringify({ invokedAt: path.join(home, "deleted-worktree") }));
  const a = claimed("a");
  const refused = run("cleanup", "--state", a.state, "--token", "0".repeat(32));
  assert.equal(refused.status, 1);
  assert.ok(fs.existsSync(orphan), "a refused cleanup sweeps nothing");
  const done = run("cleanup", "--state", a.state, "--token", a.token);
  assert.equal(done.status, 0, done.stderr);
  assert.doesNotMatch(done.stderr, /sweep/);
  assert.deepEqual([a.state, orphan].map((d) => fs.existsSync(d)), [false, false]);

  const b = claimed("b");
  fs.mkdirSync(path.join(home, "coverage"));
  fs.symlinkSync(mkdtemp("so-elsewhere-"), path.join(home, "coverage", "pending"));
  const r = run("cleanup", "--state", b.state, "--token", b.token);
  assert.equal(r.status, 0);
  const said = r.stderr.match(/^state-owner\.mjs: .*$/gm) ?? [];
  assert.equal(said.length, 1, r.stderr);
  assert.match(said[0], /^state-owner\.mjs: sweep: refusing /);
  assert.equal(fs.existsSync(b.state), false);
});

test("usage: no arguments, an unknown command, an unknown flag and a missing flag exit 2", () => {
  const io = { home: mkdtemp("so-home-"), ppid: 101, readProc: table(procs()), startedAt: CLI_AT, out: () => {}, err: () => {} };
  for (const argv of [[], ["nope"], ["claim"], ["claim", "--state", "x"], ["claim", "--bogus"], ["release", "--state", "x"], ["cleanup", "--token", "t"], ["release-claim", "--token", "t"]]) {
    assert.equal(main(argv, io), 2, argv.join(" "));
  }
});

test("the release-claim command a blocked destination prints works: it frees an unverifiable destination owner", () => {
  const home = mkdtemp("so-home-");
  const pkg = mkdtemp("so-pkg-");
  const noHost = table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } });
  const mk = (name, ppid, readProc) => {
    const state = path.join(home, "audit-state", name);
    fs.mkdirSync(state, { recursive: true });
    const c = claimState({ home, state, invokedAt: mkdtemp(`so-${name}-`), ppid, readProc });
    return { state, token: c.token };
  };
  const a = mk("a", 10, noHost);
  const b = mk("b", 201, table(procs()));
  const io = (log) => ({ home, ppid: 201, readProc: table(procs()), startedAt: CLI_AT, out: (x) => log.push(x), err: (x) => log.push(x) });
  assert.equal(main(["claim", "--state", a.state, "--token", a.token, "--destination", pkg], io([])), 0);
  const log = [];
  assert.equal(main(["claim", "--state", b.state, "--token", b.token, "--destination", pkg], io(log)), 1);
  const m = log.join("").match(/release-claim --destination (\S+) --token ([0-9a-f]+)/);
  assert.ok(m, log.join(""));
  assert.equal(main(["release-claim", "--destination", m[1], "--token", m[2]], io([])), 0);
  assert.equal(main(["claim", "--state", b.state, "--token", b.token, "--destination", pkg], io([])), 0);
});

test("release-claim of a state frees every destination the same run holds, so an unverifiable session's package is not blocked for good; another run's stay", () => {
  const home = mkdtemp("so-home-");
  const run = (name, ppid, readProc) => {
    const state = path.join(home, "audit-state", name);
    fs.mkdirSync(state, { recursive: true });
    const c = claimState({ home, state, invokedAt: mkdtemp(`so-${name}-`), ppid, readProc });
    assert.equal(c.ok, true);
    return { home, state, token: c.token, owner: c.owner, readProc: table(procs()) };
  };
  const lost = run("lost", 10, table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } }));
  assert.equal(lost.owner, null, "fixture: the session cannot be verified");
  const live = run("live", 201, table(procs()));
  const [one, two, theirs] = ["one", "two", "theirs"].map((n) => mkdtemp(`so-pkg-${n}-`));
  assert.equal(dest(lost, one).ok, true);
  assert.equal(dest(lost, two).ok, true);
  assert.equal(dest(live, theirs).ok, true);
  assert.equal(dest(live, one).reason, "unverifiable", "fixture: the package is blocked");

  assert.deepEqual(releaseClaim({ home, state: lost.state, token: lost.token }), { ok: true });
  assert.equal(claimFilesOf(home, "dest").length, 1, "only the other run's destination claim is left");
  const next = run("next", 101, table(procs()));
  assert.equal(dest(next, one).ok, true);
  assert.equal(dest(next, two).ok, true);
  assert.equal(dest(next, theirs).reason, "live");
});

/** Runs the `release-claim` command a blocked message printed exactly as printed, from an empty directory, and returns that directory's entries after it. */
function pasteTakeover(message, home) {
  const command = message.match(/run: (node [^]*? --token [0-9a-f]+)$/m)?.[1];
  assert.ok(command, message);
  const cwd = mkdtemp("so-paste-");
  const r = spawnSync("sh", ["-c", command], { cwd, env: { ...process.env, AM_HOME: home }, encoding: "utf8" });
  assert.equal(r.status, 0, `${command}\n${r.stderr}`);
  return fs.readdirSync(cwd);
}

for (const name of ["pkg$(touch INJECTED)", "it's a dir"]) {
  test(`the takeover command for a destination named ${name} runs as printed: it releases that claim and runs nothing else`, () => {
    const home = mkdtemp("so-home-");
    const pkg = path.join(mkdtemp("so-pkg-"), name);
    fs.mkdirSync(pkg);
    const mk = (id, ppid, readProc) => {
      const state = path.join(home, "audit-state", id);
      fs.mkdirSync(state, { recursive: true });
      return { state, token: claimState({ home, state, invokedAt: mkdtemp(`so-${id}-`), ppid, readProc }).token };
    };
    const a = mk("a", 10, table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } }));
    const b = mk("b", 201, table(procs()));
    const log = [];
    const claimPkg = (s) => main(["claim", "--state", s.state, "--token", s.token, "--destination", pkg],
      { home, ppid: 201, readProc: table(procs()), startedAt: CLI_AT, out: () => {}, err: (x) => log.push(x) });
    assert.equal(claimPkg(a), 0);
    assert.equal(claimPkg(b), 1);
    assert.deepEqual(pasteTakeover(log.join(""), home), []);
    assert.equal(claimPkg(b), 0);
  });
}

test("the takeover command for a state directory named $(…) runs as printed: it releases that claim and runs nothing else", () => {
  const s = setup();
  s.state = path.join(s.home, "audit-state", "repo$(touch INJECTED)");
  fs.mkdirSync(s.state);
  assert.equal(claim(s, { ppid: 10, readProc: table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } }) }).owner, null);
  const log = [];
  const claimAgain = () => main(["claim", "--state", s.state, "--invoked-at", s.repo],
    { home: s.home, ppid: 201, readProc: table(procs()), startedAt: CLI_AT, out: () => {}, err: (x) => log.push(x) });
  assert.equal(claimAgain(), 1);
  assert.deepEqual(pasteTakeover(log.join(""), s.home), []);
  assert.equal(claimAgain(), 0);
});

test("a crashed run's slot reservation does not wedge the package: a dead holder's slot is taken over, and release-claim clears an unverifiable holder's", () => {
  const { pkg, a, b } = twoRuns();
  fs.mkdirSync(path.join(pkg, "audits"));
  const slot = path.join(pkg, "audits", "2026-12-21-audit.md");
  assert.equal(dest(a, pkg, { slot }).ok, true);
  assert.equal(dest(b, pkg, { slot }).reason, "live"); // A is publishing: the destination itself is held
  const crashed = table({ ...procs(), 100: undefined });
  assert.equal(dest(b, pkg, { slot, readProc: crashed }).ok, true);
  // an unverifiable holder keeps the slot until the user releases its claim; the refusal names the holder
  const home = mkdtemp("so-home-");
  const noHost = table({ 10: { ppid: 1, lstart: SHELL, comm: "zsh" } });
  const mk = (name, ppid, readProc) => {
    const state = path.join(home, "audit-state", name);
    fs.mkdirSync(state, { recursive: true });
    return { state, token: claimState({ home, state, invokedAt: mkdtemp(`so-${name}-`), ppid, readProc }).token };
  };
  const x = mk("x", 10, noHost);
  const y = mk("y", 201, table(procs()));
  const slot2 = path.join(pkg, "audits", "2026-12-22-audit.md");
  assert.equal(claimDestination({ home, state: x.state, token: x.token, destination: pkg, slot: slot2, readProc: noHost }).ok, true);
  assert.equal(releaseRun({ home, state: x.state, token: x.token, destination: pkg }).ok, true);
  const taken = claimDestination({ home, state: y.state, token: y.token, destination: pkg, slot: slot2, readProc: table(procs()) });
  assert.equal(taken.reason, "slot-taken");
  assert.equal(taken.holder, x.state);
  assert.equal(releaseClaim({ home, state: x.state, token: x.token }).ok, true);
  assert.equal(claimDestination({ home, state: y.state, token: y.token, destination: pkg, slot: slot2, readProc: table(procs()) }).ok, true);
});

test("racing publishers through one destination, half by a symlinked root view: no duplicate slot and no lost ledger update", async () => {
  ageProcess();
  const home = mkdtemp("so-home-");
  const pkg = mkdtemp("so-pkg-");
  fs.mkdirSync(path.join(pkg, "audits"));
  fs.writeFileSync(path.join(pkg, "audits", "ledger.txt"), "0");
  const view = path.join(mkdtemp("so-view-"), "pkg");
  fs.symlinkSync(pkg, view);
  const reportPath = path.join(path.dirname(CLI), "report-path.mjs");
  const worker = path.join(mkdtemp("so-worker-"), "worker.mjs");
  fs.writeFileSync(worker, `
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const [cli, reportPath, state, repo, pkg, id] = process.argv.slice(2);
const deadline = Date.now() + ${BUSY_LIMIT_MS};
// A busy claims lock (every claim runs ps under it, so a loaded machine can outlast its wait) decides nothing: any call may get that answer, and retries it.
const run = (script, ...a) => {
  for (;;) {
    const r = spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });
    if (!r.stderr.includes(${JSON.stringify(BUSY)}) || Date.now() > deadline) return r;
  }
};
const token = run(cli, "claim", "--state", state, "--invoked-at", repo).stdout.trim();
if (!token) process.exit(2); // without a token every later claim is refused as stale
while (run(cli, "claim", "--state", state, "--token", token, "--destination", pkg).status !== 0) {
  if (Date.now() > deadline) process.exit(3);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
}
const slot = run(reportPath, pkg, "--date", "2026-12-21").stdout.trim();
if (run(cli, "claim", "--state", state, "--token", token, "--destination", pkg, "--slot", slot).status !== 0) process.exit(4);
const ledger = path.join(pkg, "audits", "ledger.txt");
const n = Number(fs.readFileSync(ledger, "utf8"));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
fs.writeFileSync(slot, id);
fs.writeFileSync(ledger, String(n + 1));
if (run(cli, "release", "--state", state, "--token", token, "--destination", pkg).status !== 0) process.exit(5);
`);
  const env = { ...process.env, AM_HOME: home };
  const N = 6;
  const codes = await Promise.all(Array.from({ length: N }, (_, i) => new Promise((resolve) => {
    const state = path.join(home, "audit-state", `w${i}`);
    fs.mkdirSync(state, { recursive: true });
    const child = spawn(process.execPath, [worker, CLI, reportPath, state, mkdtemp("so-w-"), i % 2 ? view : pkg, String(i)], { env });
    child.on("close", resolve);
  })));
  assert.deepEqual(codes, Array(N).fill(0));
  const reports = fs.readdirSync(path.join(pkg, "audits")).filter((f) => f.endsWith("-audit.md") || /-audit-\d+\.md$/.test(f));
  assert.equal(reports.length, N, "one distinct report per publisher");
  assert.deepEqual(reports.map((f) => fs.readFileSync(path.join(pkg, "audits", f), "utf8")).sort(), ["0", "1", "2", "3", "4", "5"]);
  assert.equal(fs.readFileSync(path.join(pkg, "audits", "ledger.txt"), "utf8"), String(N));
});
