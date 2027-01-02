// process-group.mjs against real `detached` children: what a terminated, abandoned or released group leaves running. The signal bookkeeping that real
// processes cannot show (no signal to pid 0, one timer per group) is read off a mocked `process.kill`. `endGroupsOnStop` ends its own process, so it runs in
// a child.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import "./tmp-cleanup.mjs";
import { processGroups } from "../process-group.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const goneWithin = async (pid, ms) => {
  for (const until = Date.now() + ms; alive(pid) && Date.now() < until; ) await sleep(25);
  return !alive(pid);
};

/**
 * A `detached` shell with a stubborn child: a background `sleep` that ignores SIGTERM and holds none of the leader's stdio. `leader` is what the shell does
 * once the child runs. Resolves when the child has written its pid, which it does after its `trap`, so a signal sent from then on cannot beat the trap.
 */
async function group(t, leader = "wait") {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pgroup-")), "pid");
  const child = `trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60`;
  const proc = spawn("/bin/sh", ["-c", `sh -c '${child}' > /dev/null 2>&1 &\n${leader}`], { detached: true, stdio: "ignore" });
  const closed = new Promise((r) => proc.once("close", r));
  t.after(() => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* nothing outlived the test */
    }
  });
  const read = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : "");
  for (let i = 0; i < 400 && !read().endsWith("\n"); i++) await sleep(25);
  const stubborn = Number(read());
  assert.ok(stubborn > 0, "the stubborn child started");
  return { pid: proc.pid, stubborn, closed };
}

/** Records every signal instead of sending it. */
const recordSignals = (t) => {
  const sent = [];
  t.mock.method(process, "kill", (pid, signal) => void sent.push([pid, signal]));
  return sent;
};

test("release after terminate kills the child that outlives a leader which exits on SIGTERM", { timeout: 30_000 }, async (t) => {
  const groups = processGroups();
  const g = await group(t);
  groups.track(g.pid);
  groups.terminate(g.pid, 60_000); // far past the test: only `release` can be what kills the child
  await g.closed;
  assert.equal(alive(g.stubborn), true, "the child ignored SIGTERM");
  groups.release(g.pid);
  assert.equal(await goneWithin(g.stubborn, 2000), true);
});

test("terminate alone ends a group whose leader ignores SIGTERM too, once the grace is over", { timeout: 30_000 }, async (t) => {
  const groups = processGroups();
  const g = await group(t, "trap '' TERM\nwait");
  await sleep(100); // the leader sets its own trap beside the child's start
  groups.track(g.pid);
  groups.terminate(g.pid, 100);
  await g.closed;
  assert.equal(await goneWithin(g.stubborn, 2000), true);
});

test("release without terminate sends nothing: what a command left running on purpose stays", { timeout: 30_000 }, async (t) => {
  const groups = processGroups();
  const g = await group(t, `sleep 0.2`);
  groups.track(g.pid);
  await g.closed;
  groups.release(g.pid);
  await sleep(300);
  assert.equal(alive(g.stubborn), true);
});

test("terminateAll and killAll each reach every tracked group", { timeout: 30_000 }, async (t) => {
  for (const end of [(groups) => groups.terminateAll(100), (groups) => groups.killAll()]) {
    const groups = processGroups();
    const both = await Promise.all([group(t, "trap '' TERM\nwait"), group(t, "trap '' TERM\nwait")]);
    await sleep(100);
    for (const g of both) groups.track(g.pid);
    end(groups);
    for (const g of both) {
      await g.closed;
      assert.equal(await goneWithin(g.stubborn, 2000), true);
    }
  }
});

test("a missing pid, an untracked pid and a second release throw nothing and send no signal", (t) => {
  const sent = recordSignals(t);
  const groups = processGroups();
  groups.track(undefined);
  groups.terminate(undefined, 0);
  groups.terminate(4242, 0);
  groups.release(undefined);
  groups.terminateAll(0);
  groups.killAll();
  assert.deepEqual(sent, []);

  groups.track(4242);
  groups.terminate(4242, 60_000);
  groups.release(4242);
  assert.deepEqual(sent, [[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
  groups.release(4242);
  groups.killAll();
  assert.equal(sent.length, 2);
});

test("a second terminate leaves one grace timer, and release clears it", async (t) => {
  const sent = recordSignals(t);
  const kills = (pid) => sent.filter(([p, s]) => p === -pid && s === "SIGKILL").length;
  const groups = processGroups();
  groups.track(4242);
  groups.terminate(4242, 20);
  groups.terminate(4242, 20);
  await sleep(150);
  assert.equal(kills(4242), 1);

  groups.track(4343);
  groups.terminate(4343, 20);
  groups.release(4343);
  await sleep(150);
  assert.equal(kills(4343), 1, "release's own SIGKILL and none from the timer");
});

const LIBRARY = new URL("../process-group.mjs", import.meta.url).href;

/**
 * A process that tracks one `detached` group, calls `endGroupsOnStop` with the source text `cleanup` as its second argument, and waits. It is sent `signal`
 * once it runs; answers how it ended, the lines it logged from then on, and the pid of its group's leader.
 */
async function stopped(t, signal, cleanup = "undefined") {
  const script = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import { endGroupsOnStop, processGroups } from ${JSON.stringify(LIBRARY)};
    const log = (line) => fs.writeSync(1, line + "\\n");
    const groups = processGroups();
    const leader = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    groups.track(leader.pid);
    endGroupsOnStop({ ...groups, killAll: () => { groups.killAll(); log("killed"); } }, ${cleanup});
    log(leader.pid);
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((r) => proc.once("close", (...end) => r(end)));
  let out = "";
  let leader = 0;
  t.after(() => {
    proc.kill("SIGKILL");
    if (leader > 0 && alive(leader)) process.kill(leader, "SIGKILL");
  });
  proc.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  for (let i = 0; i < 400 && !out.includes("\n"); i++) await sleep(25);
  leader = Number(out.split("\n")[0]);
  assert.ok(leader > 0, "the group started");
  proc.kill(signal);
  const end = await closed;
  return { end, logged: out.trim().split("\n").slice(1), leader };
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  test(`endGroupsOnStop: ${signal} ends the group and exits ${code}`, { timeout: 30_000 }, async (t) => {
    const { end, leader } = await stopped(t, signal);
    assert.deepEqual(end, [code, null]);
    assert.equal(await goneWithin(leader, 2000), true);
  });
}

test("endGroupsOnStop: cleanup runs once, after the group was signalled", { timeout: 30_000 }, async (t) => {
  const { end, logged } = await stopped(t, "SIGTERM", `() => log("cleanup")`);
  assert.deepEqual(logged, ["killed", "cleanup"]);
  assert.deepEqual(end, [143, null]);
});

test("endGroupsOnStop: a cleanup that throws still gives the signal's exit code", { timeout: 30_000 }, async (t) => {
  const { end, logged } = await stopped(t, "SIGHUP", `() => { log("cleanup"); throw new Error("boom"); }`);
  assert.deepEqual(logged, ["killed", "cleanup"]);
  assert.deepEqual(end, [129, null]);
});

/**
 * A process whose one group is in the `finishing` tracker: its leader runs `onTerm` when it gets SIGTERM. It is sent SIGTERM `signals` times, 100 ms apart;
 * answers how it ended, after how long, and whether the leader wrote `done`.
 */
async function finished(t, onTerm, { graceMs, signals = 1 }) {
  const done = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfinish-")), "done");
  const command = `trap '${onTerm.replaceAll("DONE", done)}' TERM; echo up; while :; do sleep 0.05; done`;
  const script = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import { endGroupsOnStop, processGroups } from ${JSON.stringify(LIBRARY)};
    const commits = processGroups();
    const leader = spawn("/bin/sh", ["-c", ${JSON.stringify(command)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    commits.track(leader.pid);
    leader.once("close", () => commits.release(leader.pid));
    endGroupsOnStop(processGroups(), undefined, { finishing: commits, graceMs: ${graceMs} });
    leader.stdout.once("data", () => fs.writeSync(1, leader.pid + "\\n"));
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise((r) => proc.once("close", (...end) => r(end)));
  const leader = Number(await new Promise((r) => proc.stdout.setEncoding("utf8").once("data", r)));
  t.after(() => {
    proc.kill("SIGKILL");
    if (leader > 0 && alive(leader)) process.kill(leader, "SIGKILL");
  });
  const started = Date.now();
  for (let i = 0; i < signals; i++) {
    proc.kill("SIGTERM");
    await sleep(100);
  }
  const end = await closed;
  return { end, ms: Date.now() - started, wrote: fs.existsSync(done), gone: await goneWithin(leader, 2000) };
}

test("endGroupsOnStop: a finishing group gets SIGTERM and its clean-up is waited for, a repeated signal included", { timeout: 30_000 }, async (t) => {
  const { end, wrote, gone } = await finished(t, "sleep 0.5; touch DONE; exit 0", { graceMs: 10_000, signals: 2 });
  assert.deepEqual({ end, wrote, gone }, { end: [143, null], wrote: true, gone: true });
});

test("endGroupsOnStop: a finishing group that does not end is killed once the grace is over", { timeout: 30_000 }, async (t) => {
  const { end, ms, gone } = await finished(t, ":", { graceMs: 500 });
  assert.deepEqual({ end, gone }, { end: [143, null], gone: true });
  assert.ok(ms < 8000, `took ${ms} ms`);
});
