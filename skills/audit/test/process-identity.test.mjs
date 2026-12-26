// process-identity.mjs: whether a live process is the one a record names. Every case is a made-up proc folder or a made-up record, except the one that asks
// the real `ps`; none changes a clock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "./tmp-cleanup.mjs";
import { readProcess, sameProcess, startIdOf } from "../process-identity.mjs";

const BOOT = "0b5e7f4c-3a53-4f0e-9d53-1f0a4c1f9a11";
const PID = 4242;
/** A `/proc/<pid>/stat` line as the kernel prints it: `starttime` is field 22. */
const stat = (comm, ticks) => `${PID} (${comm}) S 1 ${PID} ${PID} 0 -1 4194304 100 0 0 0 7 3 0 0 20 0 11 0 ${ticks} 1000000 500 18446744073709551615\n`;

/** A proc folder holding `line` as PID's stat and `boot` as the boot id; null leaves that file out. */
function procRoot({ line = stat("node", 2174990), boot = `${BOOT}\n` } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
  fs.mkdirSync(path.join(root, "sys", "kernel", "random"), { recursive: true });
  fs.mkdirSync(path.join(root, String(PID)));
  if (boot !== null) fs.writeFileSync(path.join(root, "sys", "kernel", "random", "boot_id"), boot);
  if (line !== null) fs.writeFileSync(path.join(root, String(PID), "stat"), line);
  return root;
}

test("startIdOf joins the boot id and the start ticks", () => {
  assert.equal(startIdOf(PID, procRoot()), `linux:${BOOT}:2174990`);
});

test("startIdOf counts the fields after the last ), whatever the process is called", () => {
  for (const comm of ["a) b (c", "tmux: server", ") S 1 2 3"]) assert.equal(startIdOf(PID, procRoot({ line: stat(comm, 77) })), `linux:${BOOT}:77`, comm);
});

test("startIdOf is null, never a throw, when the pid, the boot id or the field is missing", () => {
  const cut = stat("node", 2174990).split(" ").slice(0, 21).join(" ");
  const cases = { "no such pid": { line: null }, "no boot id": { boot: null }, "an empty boot id": { boot: "\n" }, "a cut-off line": { line: cut }, "an empty line": { line: "" } };
  for (const [name, over] of Object.entries(cases)) assert.equal(startIdOf(PID, procRoot(over)), null, name);
  assert.equal(startIdOf(PID, path.join(os.tmpdir(), "no-proc-here")), null, "no proc folder at all, as on macOS");
});

test("readProcess adds the startId where /proc has one, and no such key elsewhere", () => {
  const me = readProcess(process.pid);
  assert.match(me.lstart, /\d{2}:\d{2}:\d{2} \d{4}$/);
  if (fs.existsSync("/proc/self/stat")) {
    assert.match(me.startId, /^linux:[0-9a-f-]{36}:\d+$/);
    assert.equal(readProcess(process.pid).startId, me.startId, "the same process gives the same id every time");
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('/proc/self/stat', 'utf8'))"], { encoding: "utf8" });
    assert.notEqual(child.stdout.trim().split(" ").at(21), me.startId.split(":").at(-1), "another process has other ticks");
  } else {
    assert.equal("startId" in me, false);
  }
});

const AT = "Fri Dec  4 09:05:07 2026";
const STEPPED = "Fri Dec  4 09:05:08 2026";
const ID = `linux:${BOOT}:500`;
const live = (over = {}) => ({ ppid: 1, comm: "node", lstart: AT, startedMs: Date.parse("2026-12-04T09:05:07Z"), startId: ID, ...over });
const stepped = { lstart: STEPPED, startedMs: Date.parse("2026-12-04T09:05:08Z") };
const noId = (proc) => {
  const { startId, ...rest } = proc;
  return rest;
};
const LATER = "2026-12-04T09:30:00.000Z";
const EARLIER = "2026-12-04T09:00:00.000Z";

for (const { name, recorded, now, seenAt, want } of [
  { name: "a clock step keeps the same process", recorded: { lstart: AT, startId: ID }, now: live(stepped), want: true },
  { name: "the same second with other ticks is a reused pid", recorded: { lstart: AT, startId: ID }, now: live({ startId: `linux:${BOOT}:501` }), seenAt: LATER, want: false },
  { name: "the same ticks after another boot are another process", recorded: { lstart: AT, startId: ID }, now: live({ startId: "linux:other-boot:500" }), seenAt: LATER, want: false },
  { name: "an old record holds for a process that started before it was last seen", recorded: { lstart: AT }, now: live(stepped), seenAt: LATER, want: true },
  { name: "an old record does not hold for a process that started after it was last seen", recorded: { lstart: AT }, now: live(stepped), seenAt: EARLIER, want: false },
  { name: "an old record never seen needs the exact start date: another one", recorded: { lstart: AT }, now: live(stepped), want: false },
  { name: "an old record never seen needs the exact start date: the same one", recorded: { lstart: AT }, now: live(), want: true },
  { name: "an old record with an unreadable seenAt needs the exact start date", recorded: { lstart: AT }, now: live(stepped), seenAt: "soon", want: false },
  { name: "with no startId on either side equal dates are the same process", recorded: { lstart: AT }, now: noId(live()), want: true },
  { name: "with no startId on either side other dates are not, whenever it was last seen", recorded: { lstart: AT }, now: noId(live(stepped)), seenAt: LATER, want: false },
  { name: "a recorded startId the live process cannot answer leaves the dates to decide", recorded: { lstart: AT, startId: ID }, now: noId(live(stepped)), seenAt: LATER, want: false },
  { name: "no live process is never the recorded one", recorded: { lstart: AT, startId: ID }, now: null, seenAt: LATER, want: false },
]) {
  test(name, () => assert.equal(sameProcess(recorded, now, seenAt), want));
}
