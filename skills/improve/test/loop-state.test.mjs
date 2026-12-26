import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../../audit/test/tmp-cleanup.mjs";
import { readProcess } from "../../audit/process-identity.mjs";
import { amHome, createLoop, findLoops, isRunning, loopDir, newLoopId, readLoop, readPctOf, setDriver, validateLoop, writeLoop } from "../loop-state.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "loop-"));
const loop = (over = {}) => ({
  schema: 1, loopId: "20261204T090507-docs-1ddbded", repo: "/r", dimension: "docs",
  target: { score: 100, grade: "A", source: "default" }, maxRounds: 3, status: "round", rounds: [], pid: 1, startedAt: "2026-12-04T09:05:07.000Z", ...over,
});

test("amHome follows AM_HOME, else ~/.audit-manager", () => {
  assert.equal(amHome({ AM_HOME: "/x/y" }), "/x/y");
  assert.equal(amHome({}), path.join(os.homedir(), ".audit-manager"));
});

test("loopDir and newLoopId", () => {
  assert.equal(loopDir("/h", "id"), path.join("/h", "improve", "id"));
  assert.equal(newLoopId(new Date("2026-12-04T09:05:07Z"), "docs", "1ddbded9aaaa"), "20261204T090507-docs-1ddbded");
  assert.equal(newLoopId(new Date("2026-12-04T09:05:07Z"), "docs", "1ddbded9aaaa", 1), "20261204T090507-docs-1ddbded");
  assert.equal(newLoopId(new Date("2026-12-04T09:05:07Z"), "docs", "1ddbded9aaaa", 2), "20261204T090507-docs-1ddbded-2");
});

test("validateLoop accepts the doc's example and rejects the absence of each checked field", () => {
  const md = fs.readFileSync(path.join(REPO, "docs", "subsystems", "improve-json.md"), "utf8");
  const example = () => JSON.parse(md.match(/## loop\.json[\s\S]*?```json\n([\s\S]*?)\n```/)[1]);
  assert.deepEqual(validateLoop(example()), []);
  const breaks = {
    schema: (l) => { delete l.schema; },
    loopId: (l) => { delete l.loopId; },
    dimension: (l) => { delete l.dimension; },
    status: (l) => { delete l.status; },
    "target.score": (l) => { delete l.target.score; },
    rounds: (l) => { delete l.rounds; },
    "rounds (not an array)": (l) => { l.rounds = {}; },
    "schema 2": (l) => { l.schema = 2; },
  };
  for (const [field, breakIt] of Object.entries(breaks)) {
    const l = example();
    breakIt(l);
    assert.ok(validateLoop(l).length > 0, `accepts a loop without ${field}`);
  }
  assert.deepEqual(validateLoop(null), ["loop.json is not an object"]);
});

test("writeLoop/readLoop round-trip; no temp file left; rewrite replaces by rename", () => {
  const dir = path.join(tmp(), "nested", "id");
  writeLoop(dir, loop());
  assert.deepEqual(readLoop(dir), { loop: loop() });
  const ino = fs.statSync(path.join(dir, "loop.json")).ino;
  writeLoop(dir, loop({ status: "merging" }));
  assert.notEqual(fs.statSync(path.join(dir, "loop.json")).ino, ino);
  assert.deepEqual(fs.readdirSync(dir), ["loop.json"]);
  assert.equal(readLoop(dir).loop.status, "merging");
});

test("createLoop: creates loop.json once; a second call leaves the first loop byte-identical; no temp file left", () => {
  const dir = path.join(tmp(), "nested", "id");
  assert.deepEqual(createLoop(dir, loop()), { created: true });
  assert.deepEqual(readLoop(dir), { loop: loop() });
  const bytes = fs.readFileSync(path.join(dir, "loop.json"));
  assert.deepEqual(createLoop(dir, loop({ status: "merging" })), { created: false });
  assert.deepEqual(fs.readFileSync(path.join(dir, "loop.json")), bytes);
  assert.deepEqual(fs.readdirSync(dir), ["loop.json"]);
});

test("createLoop: an unreadable loop.json counts as existing and is not replaced", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "loop.json"), "{not json");
  assert.deepEqual(createLoop(dir, loop()), { created: false });
  assert.equal(fs.readFileSync(path.join(dir, "loop.json"), "utf8"), "{not json");
  assert.deepEqual(fs.readdirSync(dir), ["loop.json"]);
});

test("createLoop: any other error than an existing loop.json is thrown, not read as an id already taken; no temp file left", (t) => {
  const dir = tmp();
  t.mock.method(fs, "linkSync", () => {
    throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
  });
  assert.throws(() => createLoop(dir, loop()), { code: "EPERM" });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("readLoop: truncated, wrong schema, missing -> one-line { error }", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "loop.json"), '{"schema": 1, "loop');
  const bad = readLoop(dir);
  assert.ok(typeof bad.error === "string" && bad.error.length > 0 && !bad.error.includes("\n"));
  fs.writeFileSync(path.join(dir, "loop.json"), JSON.stringify(loop({ schema: 2 })));
  assert.match(readLoop(dir).error, /schema/);
  assert.ok(readLoop(path.join(dir, "none")).error);
});

const STARTED_AT = "Fri Dec  4 09:05:07 2026";
const psSays = (lstart) => () => (lstart === null ? null : { ppid: 1, lstart, comm: "node" });

test("isRunning", () => {
  const driver = (over = {}) => loop({ pidStart: STARTED_AT, ...over });
  const readProc = psSays(STARTED_AT);
  assert.equal(isRunning(driver({ outcome: "reached" }), { kill: () => true, readProc }), false);
  assert.equal(isRunning(driver(), { kill: () => true, readProc }), true);
  const err = (code) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(isRunning(driver(), { kill: err("ESRCH"), readProc }), false);
  assert.equal(isRunning(driver(), { kill: err("EPERM"), readProc }), true);
  assert.equal(isRunning(driver({ pid: undefined }), { kill: () => true, readProc }), false);
});

test("isRunning: a live pid with another start time is a reused number, not the driver; so is one ps no longer finds", () => {
  const live = { kill: () => true };
  assert.equal(isRunning(loop({ pidStart: STARTED_AT }), { ...live, readProc: psSays("Fri Dec  4 11:00:00 2026") }), false);
  assert.equal(isRunning(loop({ pidStart: STARTED_AT }), { ...live, readProc: psSays(null) }), false);
});

test("isRunning: when ps fails the signal decides, whatever start time is recorded", () => {
  const readProc = () => { throw new Error("spawn ps ENOENT"); };
  assert.equal(isRunning(loop({ pidStart: STARTED_AT }), { kill: () => true, readProc }), true);
});

test("isRunning: a loop with no pidStart (an older driver's) also needs a beat, else a startedAt, within 5 minutes; ps is not asked", () => {
  const NOW = Date.parse("2026-12-04T12:00:00Z");
  const deps = { kill: () => true, now: () => NOW, readProc: () => assert.fail("no start time to compare") };
  const at = (min) => new Date(NOW - min * 60_000).toISOString();
  const old = "2026-12-01T00:00:00.000Z";
  assert.equal(isRunning(loop({ startedAt: old, beat: at(5) }), deps), true);
  assert.equal(isRunning(loop({ startedAt: old, beat: at(5.1) }), deps), false);
  assert.equal(isRunning(loop({ startedAt: at(1), beat: undefined }), deps), true);
  assert.equal(isRunning(loop({ startedAt: old, beat: undefined }), deps), false);
});

test("isRunning: the real ps recognises this process by its start time", () => {
  const { lstart } = readProcess(process.pid);
  assert.equal(isRunning(loop({ pid: process.pid, pidStart: lstart })), true);
  assert.equal(isRunning(loop({ pid: process.pid, pidStart: STARTED_AT })), false);
});

/** The driver as `ps` and /proc give it on Linux; `reused` is another process with its number, started two hours later. */
const DRIVER_PROC = { ppid: 1, comm: "node", lstart: STARTED_AT, startedMs: Date.parse("2026-12-04T09:05:07Z"), startId: "linux:boot:500" };
const STEPPED_PROC = { ...DRIVER_PROC, lstart: "Fri Dec  4 09:05:08 2026", startedMs: DRIVER_PROC.startedMs + 1000 };
const REUSED_PROC = { ...DRIVER_PROC, lstart: "Fri Dec  4 11:05:07 2026", startedMs: DRIVER_PROC.startedMs + 2 * 60 * 60_000, startId: "linux:boot:720500" };

test("isRunning: a clock step that moves the driver's start time leaves it running, for a record with pidStartId and for an older one with a beat", () => {
  const beat = "2026-12-04T09:30:00.000Z";
  for (const [name, over] of Object.entries({ new: { pidStart: STARTED_AT, pidStartId: "linux:boot:500" }, old: { pidStart: STARTED_AT } })) {
    const driver = loop({ ...over, beat });
    assert.equal(isRunning(driver, { kill: () => true, readProc: () => STEPPED_PROC }), true, `${name}: stepped`);
    assert.equal(isRunning(driver, { kill: () => true, readProc: () => REUSED_PROC }), false, `${name}: reused pid`);
  }
});

test("isRunning: an older record without a beat was last seen at startedAt", () => {
  const driver = loop({ pidStart: STARTED_AT, startedAt: "2026-12-04T09:05:30.000Z" });
  assert.equal(isRunning(driver, { kill: () => true, readProc: () => STEPPED_PROC }), true);
  assert.equal(isRunning(driver, { kill: () => true, readProc: () => REUSED_PROC }), false);
});

test("setDriver writes pidStartId with pidStart, and a dead driver's never stays beside a new pid", () => {
  const first = setDriver(loop(), 7, () => DRIVER_PROC);
  assert.deepEqual([first.pid, first.pidStart, first.pidStartId], [7, STARTED_AT, "linux:boot:500"]);
  const { startId, ...noId } = REUSED_PROC;
  const next = setDriver(first, 8, () => noId);
  assert.deepEqual([next.pid, next.pidStart, "pidStartId" in next], [8, REUSED_PROC.lstart, false]);
  for (const unknown of [() => null, () => { throw new Error("spawn ps ENOENT"); }]) {
    const l = setDriver(setDriver(loop(), 7, () => DRIVER_PROC), 9, unknown);
    assert.deepEqual([l.pid, "pidStart" in l, "pidStartId" in l], [9, false, false]);
  }
});

test("validateLoop: pidStartId is a string when present", () => {
  assert.deepEqual(validateLoop(loop({ pidStart: STARTED_AT, pidStartId: "linux:boot:500" })), []);
  assert.match(validateLoop(loop({ pidStartId: 5 })).join("\n"), /pidStartId must be a string/);
});

test("validateLoop: pidStart is a string when present", () => {
  assert.deepEqual(validateLoop(loop({ pidStart: STARTED_AT })), []);
  assert.match(validateLoop(loop({ pidStart: 5 })).join("\n"), /pidStart must be a string/);
});

test("findLoops filters by repo and dimension, newest first, skips unreadable", () => {
  const home = tmp();
  const mk = (id, repo, dimension, startedAt) => writeLoop(loopDir(home, id), loop({ loopId: id, repo, dimension, startedAt }));
  mk("a1", "/A", "docs", "2026-12-01T00:00:00.000Z");
  mk("a2", "/A", "tests", "2026-12-02T00:00:00.000Z");
  mk("a3", "/A", "docs", "2026-12-03T00:00:00.000Z");
  mk("b1", "/B", "docs", "2026-12-04T00:00:00.000Z");
  fs.mkdirSync(loopDir(home, "broken"), { recursive: true });
  fs.writeFileSync(path.join(loopDir(home, "broken"), "loop.json"), "{");
  const ids = (rows) => rows.map((r) => r.loop.loopId);
  assert.deepEqual(ids(findLoops(home, "/A", "docs")), ["a3", "a1"]);
  assert.deepEqual(ids(findLoops(home, "/A")), ["a3", "a2", "a1"]);
  assert.equal(findLoops(home, "/A")[0].dir, loopDir(home, "a3"));
  assert.deepEqual(findLoops(path.join(home, "nothing"), "/A"), []);
});

test("validateLoop: step.sessionPid is an integer above 1 when present", () => {
  const withPid = (sessionPid) => loop({ step: { round: 1, at: "session", sessionPid } });
  for (const bad of ["1", 0, 1, -4242, 1.5, null]) assert.match(validateLoop(withPid(bad)).join("\n"), /step\.sessionPid must be an integer above 1/, `sessionPid ${JSON.stringify(bad)}`);
  assert.deepEqual(validateLoop(withPid(4242)), []);
  assert.deepEqual(validateLoop(loop({ step: { round: 1, at: "session" } })), []);
});

test("validateLoop accepts beat, stopCommand, step.session and step.auditSession; a loop without them (an old file) still validates", () => {
  assert.deepEqual(validateLoop(loop()), []);
  const live = loop({
    beat: "2026-12-04T09:06:00.000Z",
    stopCommand: "node /a/loop.mjs abandon --loop /b",
    step: { round: 1, at: "session", session: "s-1", auditSession: "s-0" },
    rounds: [{ n: 1, session: "s-1" }],
  });
  assert.deepEqual(validateLoop(live), []);
  assert.ok(validateLoop(loop({ beat: 5 })).length > 0);
  assert.ok(validateLoop(loop({ stopCommand: {} })).length > 0);
  assert.ok(validateLoop(loop({ step: { round: 1, at: "session", session: 3 } })).length > 0);
  assert.deepEqual(validateLoop(loop({ step: { round: 1, at: "session", auditSession: 3 } })), ["step.auditSession must be a string"]);
});

// ---- Measure loops ----

const measure = (over = {}) => ({
  schema: 1, loopId: "20261204T100000-measure-abc1234", kind: "measure", repo: "/r", dims: ["docs", "tests"], status: "merging",
  step: { at: "pr-audit", prs: {} }, rounds: [], pid: 1, startedAt: "2026-12-04T10:00:00.000Z", ...over,
});

test("validateLoop: a measure loop needs non-empty dims and no dimension or target; an unknown kind is rejected", () => {
  assert.deepEqual(validateLoop(measure()), []);
  assert.match(validateLoop(measure({ dims: [] }))[0], /dims/);
  assert.match(validateLoop(measure({ dims: undefined }))[0], /dims/);
  assert.match(validateLoop(measure({ dims: [1] }))[0], /dims/);
  assert.match(validateLoop(measure({ dims: [""] }))[0], /dims/);
  assert.match(validateLoop(measure({ kind: "other" }))[0], /kind/);
  assert.deepEqual(validateLoop(loop({ kind: "improve" })), []);
  assert.match(validateLoop({ ...loop(), dimension: undefined })[0], /dimension/);
});

test("findLoops returns Measure loops of the repo, and an Improve-dimension filter leaves them out", () => {
  const home = tmp();
  writeLoop(loopDir(home, "m1"), measure({ loopId: "m1" }));
  writeLoop(loopDir(home, "i1"), loop({ loopId: "i1", startedAt: "2026-12-04T09:00:00.000Z" }));
  assert.deepEqual(findLoops(home, "/r").map((e) => e.loop.loopId), ["m1", "i1"]);
  assert.deepEqual(findLoops(home, "/r", "docs").map((e) => e.loop.loopId), ["i1"]);
  assert.deepEqual(findLoops(home, "/other").map((e) => e.loop.loopId), []);
});

test("validateLoop: target.score must be an integer from 1 to 100; status must be a known value", () => {
  for (const score of [0, 101, 50.5]) assert.match(validateLoop(loop({ target: { score, grade: "A", source: "typed" } }))[0], /target\.score/, `score ${score}`);
  for (const score of [1, 100]) assert.deepEqual(validateLoop(loop({ target: { score, grade: "A", source: "typed" } })), [], `score ${score}`);
  assert.match(validateLoop(loop({ status: "paused" }))[0], /status must be one of round, merging, measuring, done/);
});

test("writeLoop: a failed rename throws and leaves no temp file behind", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "loop.json", "keep"), { recursive: true });
  assert.throws(() => writeLoop(dir, loop()));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  assert.ok(fs.existsSync(path.join(dir, "loop.json", "keep")));
});

test("target.readPct: checked when present (an integer 1-100), absent reads as 80", () => {
  const withPct = (readPct) => loop({ target: { score: 100, grade: "A", source: "default", readPct } });
  assert.deepEqual(validateLoop(withPct(70)), []);
  assert.equal(readPctOf(withPct(70)), 70);
  assert.deepEqual(validateLoop(loop()), []);
  assert.equal(readPctOf(loop()), 80);
  for (const bad of [0, 101, "80", 79.5]) assert.match(validateLoop(withPct(bad)).join("\n"), /target\.readPct must be an integer from 1 to 100/, `readPct ${JSON.stringify(bad)}`);
});
