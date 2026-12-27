// The text the driver reads from its children stays whole when a character is cut between two chunks. And makeAsyncRunner against a descendant that left the
// call's process group (setsid: what a daemon started by a postinstall script does) and still holds the call's stdout: no signal to the group reaches it, so
// `close` never comes, and the runner has to settle by itself.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../audit/test/tmp-cleanup.mjs";
import { makeAsyncRunner, realSpawnSession } from "../process.mjs";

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

test("non-ASCII output longer than a pipe chunk comes back whole on both streams", { timeout: 60_000 }, async () => {
  const text = `a${"€".repeat(200_000)}`;
  const script = 'const s = "a" + "€".repeat(200_000); process.stdout.write(s); process.stderr.write(s);';
  const r = await makeAsyncRunner(60_000)(process.execPath, ["-e", script]);
  assert.equal(r.status, 0);
  for (const stream of ["stdout", "stderr"]) {
    assert.equal(r[stream].split("\uFFFD").length - 1, 0, `U+FFFD in ${stream}`);
    assert.equal(r[stream] === text, true, `${stream} differs: ${r[stream].length} characters of ${text.length}`);
  }
});

test("a session log line cut inside a multi-byte character between two reads still gives its session_id whole", { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cutline-"));
  const go = path.join(dir, "go");
  const line = Buffer.from(`${JSON.stringify({ type: "system", subtype: "init", session_id: "s-€" })}\n`);
  const cut = line.indexOf(Buffer.from("€")) + 1;
  // The rest of the line is written only once `go` exists, so the first look at the log ends inside the character.
  const command = path.join(dir, "fake-claude");
  fs.writeFileSync(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
const line = Buffer.from(${JSON.stringify(line.toString("hex"))}, "hex");
fs.writeSync(1, line.subarray(0, ${cut}));
const wait = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(go)})) return;
  clearInterval(wait);
  fs.writeSync(1, line.subarray(${cut}));
}, 20);
`,
    { mode: 0o755 },
  );
  const outFile = path.join(dir, "out.jsonl");
  const ids = [];
  const sessionPollMs = 20;
  const files = { outFile, errFile: path.join(dir, "err") };
  const done = realSpawnSession({ prompt: "p", cwd: dir, name: "n", ...files, timeoutMs: 30_000, command, onSession: (id) => ids.push(id), sessionPollMs });
  const written = setInterval(() => {
    if (fs.statSync(outFile).size !== cut) return;
    clearInterval(written);
    setTimeout(() => fs.writeFileSync(go, ""), 10 * sessionPollMs);
  }, 10);
  await done;
  clearInterval(written);
  assert.deepEqual(ids, ["s-€"]);
});
