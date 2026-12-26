import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../../audit/test/tmp-cleanup.mjs";
import { SCHEMA, loopDir, readLoop, writeLoop } from "../loop-state.mjs";
import { cliMain } from "../loop.mjs";
import { afterRound } from "../stop.mjs";

const round = (stop = null) => ({ schema: 1, round: 1, stop });
const call = (over = {}) => afterRound({ round: round(over.stop), n: 1, maxRounds: 3, fixCommits: 1, final: false, ...over, round: round(over.stop) });

test("stop reached is reached, no final audit", () => {
  assert.deepEqual(call({ stop: "reached" }), { outcome: "reached", needsFinalAudit: false });
});

test("needs-human with fix commits is pending a final audit; with none it is final", () => {
  assert.deepEqual(call({ stop: "needs-human", fixCommits: 2 }), { outcome: "needs-human", needsFinalAudit: true });
  assert.deepEqual(call({ stop: "needs-human", fixCommits: 0 }), { outcome: "needs-human", needsFinalAudit: false });
});

test("the last round with no stop and fix commits is budget pending; an earlier one continues", () => {
  assert.deepEqual(call({ n: 3 }), { outcome: "budget", needsFinalAudit: true });
  assert.deepEqual(call({ n: 2 }), { outcome: null, needsFinalAudit: false });
});

test("needs-human on the last round beats budget", () => {
  assert.deepEqual(call({ n: 3, stop: "needs-human" }), { outcome: "needs-human", needsFinalAudit: true });
});

test("the last round with no fix commits is stalled, not budget", () => {
  assert.deepEqual(call({ n: 3, fixCommits: 0 }), { outcome: "stalled", needsFinalAudit: false });
});

test("stop stalled, or no fix commits, is stalled", () => {
  assert.deepEqual(call({ stop: "stalled" }), { outcome: "stalled", needsFinalAudit: false });
  assert.deepEqual(call({ fixCommits: 0 }), { outcome: "stalled", needsFinalAudit: false });
});

test("otherwise the next round", () => {
  assert.deepEqual(call({ n: 1 }), { outcome: null, needsFinalAudit: false });
});

test("final session: only reached replaces the prior outcome", () => {
  for (const priorOutcome of ["budget", "needs-human"]) {
    const f = { n: 4, final: true, priorOutcome };
    assert.deepEqual(call({ ...f, stop: "reached" }), { outcome: "reached", needsFinalAudit: false });
    assert.deepEqual(call({ ...f, stop: "stalled" }), { outcome: priorOutcome, needsFinalAudit: false });
    assert.deepEqual(call({ ...f, stop: "needs-human" }), { outcome: priorOutcome, needsFinalAudit: false });
    assert.deepEqual(call({ ...f, stop: null, fixCommits: 0 }), { outcome: priorOutcome, needsFinalAudit: false });
  }
});

test("reached on the last round beats budget", () => {
  assert.deepEqual(call({ n: 3, stop: "reached" }), { outcome: "reached", needsFinalAudit: false });
});

test("stop provisional is provisional, not stalled, even with no fix commits", () => {
  assert.deepEqual(call({ stop: "provisional", fixCommits: 0 }), { outcome: "provisional", needsFinalAudit: false });
});

test("final session: provisional replaces the prior outcome, a null stop leaves it", () => {
  assert.deepEqual(call({ n: 4, final: true, priorOutcome: "budget", stop: "provisional" }), { outcome: "provisional", needsFinalAudit: false });
  assert.deepEqual(call({ n: 4, final: true, priorOutcome: "budget", stop: null }), { outcome: "budget", needsFinalAudit: false });
});

// ---- abandon and resume when the dead driver's pid belongs to another process now ----

const PID = 4242;
const DRIVER_START = "Fri Dec  4 09:05:07 2026";
const OTHER_START = "Mon Dec  7 14:00:00 2026";

/** A dead driver's unfinished loop whose pid is alive again as a process `ps` says started at OTHER_START; `signals` are the ones it was sent. */
function reusedPid(over = {}) {
  const dir = loopDir(fs.mkdtempSync(path.join(os.tmpdir(), "reused-")), "L1");
  writeLoop(dir, {
    schema: SCHEMA, loopId: "L1", repo: "/r", dimension: "docs", target: { score: 100 }, maxRounds: 3, status: "round", rounds: [], step: { round: 1, at: "session" },
    pid: PID, pidStart: DRIVER_START, startedAt: "2026-12-04T09:05:07.000Z", beat: "2026-12-04T09:30:00.000Z", ...over,
  });
  const signals = [];
  const out = [];
  const say = (line) => out.push(line);
  const deps = {
    kill: (pid, sig) => void signals.push([pid, sig]),
    readProc: (pid) => (pid === PID ? { ppid: 1, lstart: OTHER_START, comm: "editor" } : { ppid: 1, lstart: `start of ${pid}`, comm: "node" }),
    log: say,
    error: say,
  };
  return { dir, deps, out, signalled: () => signals.filter(([, sig]) => sig !== 0) };
}

test("abandon on a reused pid writes stopped and sends the other process no signal; an older loop.json with a stale beat likewise", async () => {
  for (const over of [{}, { pidStart: undefined }]) {
    const { dir, deps, out, signalled } = reusedPid(over);
    assert.equal(await cliMain(["abandon", "--loop", dir], { ...deps, abandonWaitMs: 0 }), 0, out.join("\n"));
    const { outcome, reason } = readLoop(dir).loop;
    assert.deepEqual([outcome, reason], ["stopped", "abandoned; no worktree"]);
    assert.deepEqual(signalled(), []);
  }
});

test("resume on a reused pid spawns the driver and records its pid with its own start time", async () => {
  const { dir, deps, out } = reusedPid();
  assert.equal(await cliMain(["resume", "--loop", dir], { ...deps, spawnDriver: () => ({ pid: 777, logFile: "x" }) }), 0, out.join("\n"));
  const { pid, pidStart } = readLoop(dir).loop;
  assert.deepEqual([pid, pidStart], [777, "start of 777"]);
});

test("resume whose new driver ps cannot name drops the dead driver's start time", async () => {
  const { dir, deps } = reusedPid();
  const readProc = (pid) => (pid === 777 ? null : deps.readProc(pid));
  assert.equal(await cliMain(["resume", "--loop", dir], { ...deps, readProc, spawnDriver: () => ({ pid: 777, logFile: "x" }) }), 0);
  assert.deepEqual([readLoop(dir).loop.pid, "pidStart" in readLoop(dir).loop], [777, false]);
});

test("abandon signals a live driver after a clock step", async () => {
  const proc = { ppid: 1, comm: "node", lstart: "Fri Dec  4 09:05:08 2026", startedMs: Date.parse("2026-12-04T09:05:08Z"), startId: "linux:boot:500" };
  for (const over of [{ pidStartId: "linux:boot:500" }, {}]) {
    const { dir, deps, out, signalled } = reusedPid(over);
    assert.equal(await cliMain(["abandon", "--loop", dir], { ...deps, readProc: () => proc, abandonWaitMs: 0 }), 0, out.join("\n"));
    assert.deepEqual(signalled(), [[PID, "SIGTERM"]]);
    assert.match(readLoop(dir).loop.reason, /^abandoned while running/);
  }
});
