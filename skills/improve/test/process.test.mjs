// makeAsyncRunner against a descendant that left the call's process group (setsid: what a daemon started by a postinstall script does) and still holds the
// call's stdout: no signal to the group reaches it, so `close` never comes, and the runner has to settle by itself.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../audit/test/tmp-cleanup.mjs";
import { makeAsyncRunner } from "../process.mjs";

const GRACE_MS = 200;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A node script that prints `out`, starts a 60 s child in its own session with this call's stdio, then runs `then`. The child's pid goes to `pidFile`. */
function escaping(t, then) {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "escaped-")), "pid");
  t.after(() => {
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  const script = `
    const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    process.stdout.write("out");
    c.unref();
    ${then}`;
  return { args: ["-e", script], pidFile };
}

async function timed(timeoutMs, args) {
  const started = Date.now();
  const r = await makeAsyncRunner(timeoutMs, { graceMs: GRACE_MS })(process.execPath, args);
  return { r, ms: Date.now() - started };
}

test("a timed-out call whose escaped child keeps stdout open resolves failed within timeout + grace + 1 s", { timeout: 20_000 }, async (t) => {
  // The call itself has exited by the time of the timeout: only the escaped child is left, and it is nobody's group member.
  const timeoutMs = 1000;
  const { args, pidFile } = escaping(t, "");
  const { r, ms } = await timed(timeoutMs, args);
  assert.deepEqual(r, { status: 1, stdout: "out", stderr: "timed out after 1 s" });
  assert.ok(ms <= timeoutMs + GRACE_MS + 1000, `resolved after ${ms} ms`);
  assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), true, "the child really was out of the group's reach");
});

test("a call still running at its timeout, with an escaped child on its stdout, resolves failed too", { timeout: 20_000 }, async (t) => {
  const { args } = escaping(t, "setInterval(() => {}, 1000);");
  const { r, ms } = await timed(1000, args);
  assert.deepEqual(r, { status: 1, stdout: "out", stderr: "timed out after 1 s" });
  assert.ok(ms < 10_000, `resolved after ${ms} ms`);
});

test("a call that ended by itself keeps its own status: an escaped child on its stdout delays it by the grace, not to the timeout", { timeout: 20_000 }, async (t) => {
  const { args } = escaping(t, "process.exitCode = 3;");
  const { r, ms } = await timed(60_000, args);
  assert.deepEqual(r, { status: 3, stdout: "out", stderr: "" });
  assert.ok(ms < 10_000, `resolved after ${ms} ms`);
});
