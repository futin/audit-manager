// process-group.mjs against real `detached` children: what a terminated, abandoned or released group leaves running. The signal bookkeeping that real
// processes cannot show (no signal to pid 0, one timer per group) is read off a mocked `process.kill`.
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
