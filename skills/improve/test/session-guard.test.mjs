// What keeps a headless session from outliving its driver: session-guard.mjs, which runs the session and ends its process group, and reapSession, which finds
// and kills the group a dead driver left behind.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "../../audit/test/tmp-cleanup.mjs";
import { reapSession, unreapedLine } from "../process.mjs";

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "session-guard.mjs");
const LOOP_ID = "20261204T090000-docs-abc1234";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (fn, what, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (fn()) return;
  assert.fail(`timed out waiting for ${what}`);
};

/** Runs `fn` with a PATH that holds no `ps`, as in an image without procps. */
async function withoutPs(fn) {
  const { PATH } = process.env;
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "no-ps-"));
  try {
    return await fn();
  } finally {
    process.env.PATH = PATH;
  }
}

/** An executable shell script whose last act before `body` is to say it is up: `ready()` is then true. */
function script(body) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
  const command = path.join(d, "claude");
  const flag = path.join(d, "ready");
  fs.writeFileSync(command, `#!/bin/sh\n${body.replace("READY", `: > '${flag}'`)}\n`, { mode: 0o755 });
  return { command, ready: () => fs.existsSync(flag) };
}

/** Spawns `command args` as a group leader, killed with its group when the test ends; `exited` resolves `{ code, signal }`. */
function leader(t, command, args = []) {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
  t.after(() => {
    if (groupAlive(child.pid)) process.kill(-child.pid, "SIGKILL");
  });
  return { pid: child.pid, exited };
}

const STUBBORN = "trap '' TERM\nREADY\nwhile :; do sleep 0.2; done";
const loopWith = (sessionPid) => ({ loopId: LOOP_ID, step: { round: 1, at: "session", ...(sessionPid === undefined ? {} : { sessionPid }) } });

// ---- session-guard.mjs ----

test("the guard passes the arguments after -- on and exits with the child's exit code", () => {
  const r = spawnSync(process.execPath, [GUARD, "60000", "--", "/bin/sh", "-c", 'echo "$1|$2"; exit 7', "sh", "-n", "a b"], { encoding: "utf8" });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stdout, "-n|a b\n");
});

test("the guard kills the child's whole group at its deadline, a child that ignores SIGTERM included", { timeout: 15_000 }, async (t) => {
  const { command, ready } = script(STUBBORN);
  const g = leader(t, process.execPath, [GUARD, "1500", "--", command]);
  await until(ready, "the child to start");
  assert.equal(groupAlive(g.pid), true);
  const { code } = await g.exited;
  assert.notEqual(code, 0);
  await until(() => !groupAlive(g.pid), "the group to be gone");
});

test("SIGTERM to the group: the guard outlives a child that is still shutting down, and reports that child's exit code", { timeout: 15_000 }, async (t) => {
  const { command, ready } = script("trap 'sleep 0.5; exit 5' TERM\nREADY\nwhile :; do sleep 0.1; done");
  const g = leader(t, process.execPath, [GUARD, "60000", "--", command]);
  await until(ready, "the child to start");
  process.kill(-g.pid, "SIGTERM");
  assert.deepEqual(await g.exited, { code: 5, signal: null });
});

test("the guard on a command that cannot start: a non-zero exit and the error on stderr", () => {
  const r = spawnSync(process.execPath, [GUARD, "60000", "--", "/no/such/claude"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ENOENT/);
});

test("the guard without a deadline, the -- or a command: usage, exit 2", () => {
  for (const argv of [[], ["60000"], ["60000", "--"], ["0", "--", "true"], ["soon", "--", "true"], ["60000", "true"]]) {
    const r = spawnSync(process.execPath, [GUARD, ...argv], { encoding: "utf8" });
    assert.equal(r.status, 2, JSON.stringify(argv));
    assert.match(r.stderr, /usage: session-guard\.mjs/);
  }
});

// ---- reapSession ----

test("reapSession: a live session of this loop is killed with its group", { timeout: 15_000 }, async (t) => {
  const { command, ready } = script("READY\nsleep 60 &\nwait");
  const s = leader(t, command, ["-n", `improve ${LOOP_ID} r1`]);
  await until(ready, "the session to start");
  assert.equal(await reapSession(loopWith(s.pid)), "killed");
  assert.equal(groupAlive(s.pid), false);
});

test("reapSession: a group that ignores SIGTERM is sent SIGKILL after the grace", { timeout: 15_000 }, async (t) => {
  const { command, ready } = script(STUBBORN);
  const s = leader(t, command, ["-n", `improve ${LOOP_ID} r1`]);
  await until(ready, "the session to start");
  const sent = [];
  const kill = (pid, sig) => (sig !== 0 && sent.push([pid, sig]), process.kill(pid, sig));
  assert.equal(await reapSession(loopWith(s.pid), { kill, graceMs: 200 }), "killed");
  assert.deepEqual(sent, [[-s.pid, "SIGTERM"], [-s.pid, "SIGKILL"]]);
  assert.equal(groupAlive(s.pid), false);
});

test("reapSession: a live group without this loop's session name is foreign and gets no signal", { timeout: 15_000 }, async (t) => {
  const { command, ready } = script("READY\nsleep 60 &\nwait");
  const s = leader(t, command, ["-n", "improve 20261204T090000-tests-abc1234 r1"]);
  await until(ready, "the process to start");
  const sent = [];
  const kill = (pid, sig) => (sig !== 0 && sent.push(sig), process.kill(pid, sig));
  assert.equal(await reapSession(loopWith(s.pid), { kill }), "foreign");
  assert.deepEqual(sent, []);
  assert.equal(groupAlive(s.pid), true);
});

test("reapSession: the name in another process group does not make a reused pid ours", async () => {
  const ps = () => `  900 vim notes\n  901 claude -p x -n improve ${LOOP_ID} r1\n`;
  const sent = [];
  const kill = (_pid, sig) => void (sig !== 0 && sent.push(sig));
  assert.equal(await reapSession(loopWith(900), { kill, ps }), "foreign");
  assert.deepEqual(sent, []);
});

test("reapSession: a live group that ps cannot be asked about is unknown, never foreign, and gets no signal", { timeout: 15_000 }, async (t) => {
  const { command, ready } = script("READY\nsleep 60 &\nwait");
  const s = leader(t, command, ["-n", `improve ${LOOP_ID} r1`]);
  await until(ready, "the session to start");
  const sent = [];
  const kill = (pid, sig) => (sig !== 0 && sent.push(sig), process.kill(pid, sig));
  assert.equal(await withoutPs(() => reapSession(loopWith(s.pid), { kill })), "unknown");
  assert.deepEqual(sent, []);
  assert.equal(groupAlive(s.pid), true);
});

test("reapSession: a group still there after SIGKILL is survived, not killed", async () => {
  const ps = () => `  900 claude -p x -n improve ${LOOP_ID} r1\n`;
  const sent = [];
  const kill = (_pid, sig) => void (sig !== 0 && sent.push(sig));
  assert.equal(await reapSession(loopWith(900), { kill, ps, sleep: async () => {} }), "survived");
  assert.deepEqual(sent, ["SIGTERM", "SIGKILL"]);
});

test("unreapedLine: names the group for each result that may leave the session running, and is undefined for the others", () => {
  assert.equal(unreapedLine("unknown", 900), "process group 900 is alive but could not be identified (ps failed): it may be this loop's session");
  assert.equal(unreapedLine("survived", 900), "orphaned session 900 is still running after SIGKILL");
  for (const reaped of ["none", "gone", "foreign", "killed"]) assert.equal(unreapedLine(reaped, 900), undefined, reaped);
});

test("reapSession: a dead pid is gone; no recorded pid (or no step) is none, and nothing is probed", async () => {
  const { pid } = spawnSync("/bin/sh", ["-c", "exit 0"]);
  assert.equal(await reapSession(loopWith(pid)), "gone");
  const kill = () => assert.fail("no pid, no signal");
  assert.equal(await reapSession(loopWith(undefined), { kill }), "none");
  assert.equal(await reapSession({ loopId: LOOP_ID }, { kill }), "none");
});
