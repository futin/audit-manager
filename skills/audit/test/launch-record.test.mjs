import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { claimOf, isRepoBusy, oneRunPerDimension, launchFile, launchesDir, liveness, listLaunches, listLoops, newLaunchId, newReadCache, pairLoop, readLaunch, updateLaunch, updateLaunchAsync, writeLaunch } from "../launch-record.mjs";

const T = new Date("2026-12-04T12:00:00Z");
const ago = (min) => new Date(T.getTime() - min * 60_000).toISOString();
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "launch-record-"));
const rec = (over = {}) => ({ schema: 1, launchId: "L1", repo: "/r", kind: "improve", surface: "dashboard", status: "starting", startedAt: ago(60), updatedAt: ago(1), ...over });

test("newLaunchId uses UTC digits and the hex suffix", () => {
  assert.equal(newLaunchId(new Date("2026-12-04T09:05:07Z"), "a1b2c3"), "20261204T090507-a1b2c3");
});

test("paths live under <home>/launches", () => {
  assert.equal(launchesDir("/h"), "/h/launches");
  assert.equal(launchFile("/h", "x"), "/h/launches/x.json");
});

test("readLaunch reports missing, unparsable, non-object and other-schema files", () => {
  const home = tmpHome();
  const f = (n, body) => {
    const p = path.join(home, n);
    fs.writeFileSync(p, body);
    return p;
  };
  assert.ok(readLaunch(path.join(home, "nope.json")).error);
  assert.ok(readLaunch(f("a.json", "{")).error);
  assert.ok(readLaunch(f("b.json", "[]")).error);
  assert.ok(readLaunch(f("c.json", '{"schema":2}')).error);
  assert.deepEqual(readLaunch(f("d.json", '{"schema":1}')), { record: { schema: 1 } });
});

test("listLaunches skips unreadable and other-schema files and filters by repo", () => {
  const home = tmpHome();
  writeLaunch(launchFile(home, "good"), rec({ launchId: "good" }));
  writeLaunch(launchFile(home, "other"), rec({ launchId: "other", repo: "/x" }));
  fs.writeFileSync(path.join(launchesDir(home), "bad.json"), "{");
  fs.writeFileSync(path.join(launchesDir(home), "v2.json"), '{"schema":2}');
  const all = listLaunches(home);
  assert.equal(all.launches.length, 2);
  assert.equal(all.skipped, 2);
  assert.deepEqual(all.skippedFiles.map((f) => path.basename(f)).sort(), ["bad.json", "v2.json"]);
  assert.equal(listLaunches(home, "/r").launches.length, 1);
  assert.deepEqual(listLaunches(tmpHome()), { launches: [], skipped: 0, skippedFiles: [] });
});

test("updateLaunch applies only the fields the writer owns", () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec({ sessionId: "s0" }));
  assert.equal(updateLaunch(file, "skill", { sessionId: "x" }, T).record.sessionId, "s0");
  assert.deepEqual(updateLaunch(file, "skill", { scored: ["db"] }, T).record.scored, ["db"]);
  assert.equal(updateLaunch(file, "board", { loopId: "y" }, T).record.loopId, undefined);
  assert.equal(updateLaunch(file, "board", { sessionId: "s1" }, T).record.sessionId, "s1");
  assert.ok(updateLaunch(path.join(path.dirname(file), "missing.json"), "skill", {}, T).error);
});

test("status only moves forward", () => {
  const status = (from, writer, to) => {
    const file = launchFile(tmpHome(), "L1");
    writeLaunch(file, rec({ status: from }));
    return updateLaunch(file, writer, { status: to }, T).record.status;
  };
  assert.equal(status("starting", "skill", "started"), "started");
  assert.equal(status("starting", "skill", "refused"), "refused");
  assert.equal(status("starting", "board", "failed"), "failed");
  assert.equal(status("started", "skill", "starting"), "started");
  assert.equal(status("refused", "skill", "started"), "refused");
  assert.equal(status("failed", "skill", "started"), "failed");
  assert.equal(status("started", "board", "failed"), "started");
  assert.equal(status("starting", "board", "started"), "starting");
});

test("every successful update sets updatedAt", () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec());
  assert.equal(updateLaunch(file, "skill", { phase: "audit" }, T).record.updatedAt, T.toISOString());
  assert.equal(updateLaunch(file, "board", {}, new Date(T.getTime() + 1000)).record.updatedAt, new Date(T.getTime() + 1000).toISOString());
});

test("a stale copy never clobbers the other writer's field", () => {
  const file = launchFile(tmpHome(), "L1");
  // The stale copy carries an older skill-owned phase, so only the board's field filter keeps it from overwriting the newer one.
  writeLaunch(file, rec({ phase: "census" }));
  const stale = readLaunch(file).record;
  assert.equal(stale.phase, "census");
  updateLaunch(file, "skill", { phase: "audit" }, T);
  updateLaunch(file, "board", { dismissedAt: ago(0), ...stale }, T);
  const now = readLaunch(file).record;
  assert.equal(now.phase, "audit");
  assert.equal(now.dismissedAt, ago(0));
});

const LIVENESS = [
  ["starting dashboard 9 min", rec({ updatedAt: ago(9) }), undefined, { state: "live" }],
  ["starting dashboard 11 min", rec({ updatedAt: ago(11) }), undefined, { state: "lost", quietMin: 11 }],
  ["starting desktop 3 days", rec({ surface: "desktop", updatedAt: ago(3 * 1440) }), undefined, { state: "live" }],
  ["starting desktop dismissed", rec({ surface: "desktop", dismissedAt: ago(1) }), undefined, { state: "ended" }],
  ["audit beat 4", rec({ status: "started", phase: "audit", beat: ago(4) }), undefined, { state: "live", noWord: false }],
  ["audit beat 6", rec({ status: "started", phase: "audit", beat: ago(6) }), undefined, { state: "live", noWord: true, quietMin: 6 }],
  ["audit beat 30", rec({ status: "started", phase: "audit", beat: ago(30) }), undefined, { state: "live", noWord: true, quietMin: 30 }],
  ["audit beat 31", rec({ status: "started", phase: "audit", beat: ago(31) }), undefined, { state: "lost", quietMin: 31 }],
  ["typed trace beat 6", rec({ origin: "typed", kind: "audit", status: "started", beat: ago(6) }), undefined, { state: "live", noWord: true, quietMin: 6 }],
  ["typed trace beat 30", rec({ origin: "typed", kind: "audit", status: "started", beat: ago(30) }), undefined, { state: "live", noWord: true, quietMin: 30 }],
  ["typed measure with loop", rec({ origin: "typed", kind: "measure", status: "started", loopId: "l", beat: ago(40) }), { beat: ago(1) }, { state: "live", noWord: false }],
  ["loop file absent", rec({ status: "started", loopId: "l", updatedAt: ago(6) }), null, { state: "lost", quietMin: 6 }],
  ["loop beat 4", rec({ status: "started", loopId: "l" }), { beat: ago(4) }, { state: "live", noWord: false }],
  ["loop beat 6", rec({ status: "started", loopId: "l" }), { beat: ago(6) }, { state: "lost", quietMin: 6 }],
  ["loop no beat", rec({ status: "started", loopId: "l" }), { startedAt: ago(6) }, { state: "lost", quietMin: 6 }],
  ["loop outcome", rec({ status: "started", loopId: "l" }), { outcome: "reached", beat: ago(60) }, { state: "ended" }],
  ["trace done", rec({ origin: "typed", kind: "audit", status: "started", outcome: "done", beat: ago(1) }), undefined, { state: "ended" }],
  ["refused", rec({ status: "refused" }), undefined, { state: "ended" }],
  ["audit phase with loop", rec({ status: "started", phase: "audit", loopId: "l", beat: ago(40) }), { beat: ago(1) }, { state: "live", noWord: false }],
  ["improve no stamps but startedAt", { schema: 1, kind: "improve", status: "started", startedAt: ago(6) }, undefined, { state: "lost", quietMin: 6 }],
];
for (const [name, launch, loop, expected] of LIVENESS) {
  test(`liveness: ${name}`, () => assert.deepEqual(liveness({ launch, loop, now: T }), expected));
}

const putLoop = (home, id, loop) => {
  fs.mkdirSync(path.join(home, "improve", id), { recursive: true });
  fs.writeFileSync(path.join(home, "improve", id, "loop.json"), JSON.stringify({ schema: 1, ...loop }));
};
const putLaunch = (home, id, over) => writeLaunch(launchFile(home, id), rec({ launchId: id, ...over }));

test("isRepoBusy: loops", () => {
  const home = tmpHome();
  putLoop(home, "a", { repo: "/other", dimension: "tests", beat: ago(1) });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: false });
  putLoop(home, "b", { repo: "/r", dimension: "tests", beat: ago(1) });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: true, what: "tests", loopId: "b", holders: [{ what: "tests", dims: ["tests"], loopId: "b" }] });
  putLoop(home, "b", { repo: "/r", dimension: "tests", beat: ago(1), outcome: "reached" });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: false });
  putLoop(home, "c", { repo: "/r", dims: ["tests", "docs"], beat: ago(1) });
  assert.equal(isRepoBusy(home, "/r", T).what, "An audit of 2 dimensions");
});

test("isRepoBusy: launches name what is running", () => {
  const measure = (over) => ({ kind: "measure", status: "started", phase: "audit", beat: ago(1), ...over });
  const what = (over) => {
    const home = tmpHome();
    putLaunch(home, "L1", measure(over));
    const r = isRepoBusy(home, "/r", T);
    assert.equal(r.launchId, "L1");
    return r.what;
  };
  assert.equal(what({ dims: null }), "An audit of the whole repo");
  assert.equal(what({ dims: ["a", "b", "c"] }), "An audit of 3 dimensions");
  assert.equal(what({ dims: ["db"] }), "db");
  assert.equal(what({ origin: "typed", kind: "audit" }), "An audit typed in a terminal");
  assert.equal(what({ origin: "typed", dims: null }), "An audit of the whole repo");
  assert.equal(what({ kind: "improve", dim: "docs", phase: undefined, beat: undefined, updatedAt: ago(1) }), "docs");
});

test("isRepoBusy: exceptLaunchId skips the named record and its loop", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { kind: "measure", status: "started", loopId: "lp", dims: null });
  putLoop(home, "lp", { repo: "/r", dims: ["a", "b"], beat: ago(1), launch: "L1" });
  assert.equal(isRepoBusy(home, "/r", T).busy, true);
  assert.deepEqual(isRepoBusy(home, "/r", T, { exceptLaunchId: "L1" }), { busy: false });
});

test("isRepoBusy: a loop whose launch is exceptLaunchId does not block even when the record names no loopId", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { kind: "measure", status: "started", dims: null, updatedAt: ago(60) });
  putLoop(home, "lp", { repo: "/r", dims: ["a", "b"], beat: ago(1), launch: "L1" });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: true, what: "An audit of 2 dimensions", launchId: "L1", loopId: "lp", holders: [{ what: "An audit of 2 dimensions", dims: ["a", "b"], launchId: "L1", loopId: "lp" }] });
  assert.deepEqual(isRepoBusy(home, "/r", T, { exceptLaunchId: "L1" }), { busy: false });
});

// A record's loopId is joined into a path: one that is empty or leaves <home>/improve/<one segment> must never reach a loop.json. Each case plants a
// live loop where the crafted id would land, in another repo so listLoops never counts it, and a stale record; reading the loop would make it busy.
for (const [name, loopId, loopDir] of [
  ["empty", "", ["improve"]],
  ["with /", "a/b", ["improve", "a", "b"]],
  ["with \\", "a\\b", ["improve", "a\\b"]],
  ["..", "..", []],
  ["../x", "../x", ["x"]],
]) {
  test(`isRepoBusy: a loopId ${name} is refused, not read`, () => {
    const home = tmpHome();
    fs.mkdirSync(path.join(home, ...loopDir), { recursive: true });
    fs.writeFileSync(path.join(home, ...loopDir, "loop.json"), JSON.stringify({ schema: 1, repo: "/other", dimension: "tests", beat: ago(1) }));
    putLaunch(home, "L1", { status: "started", loopId, startedAt: ago(60), updatedAt: ago(60) });
    assert.deepEqual(isRepoBusy(home, "/r", T), { busy: false });
  });
}

test("isRepoBusy: a live launch in another repo does not block", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { repo: "/x", status: "starting" });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: false });
});

test("the board's failed carries the dashboard's reason, only when it takes the status", () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec({ status: "starting" }));
  const failed = updateLaunch(file, "board", { status: "failed", reason: "the dashboard answered 500" }, T).record;
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "the dashboard answered 500");
  const other = launchFile(tmpHome(), "L2");
  writeLaunch(other, rec({ status: "refused", reason: "preflight line" }));
  assert.equal(updateLaunch(other, "board", { status: "failed", reason: "late" }, T).record.reason, "preflight line");
  const third = launchFile(tmpHome(), "L3");
  writeLaunch(third, rec({ status: "starting" }));
  assert.equal(updateLaunch(third, "board", { reason: "no status" }, T).record.reason, undefined);
});

test("pairLoop: the loop named by loopId first, else the one whose launch names the record, else null", () => {
  const byId = { loopId: "a", launch: "other" };
  const byLaunch = { loopId: "b", launch: "L1" };
  assert.equal(pairLoop({ launchId: "L1", loopId: "a" }, [byLaunch, byId]), byId);
  assert.equal(pairLoop({ launchId: "L1" }, [byId, byLaunch]), byLaunch);
  assert.equal(pairLoop({ launchId: "L1", loopId: "gone" }, [byLaunch]), byLaunch);
  assert.equal(pairLoop({ launchId: "L9" }, [byId, byLaunch]), null);
});

test("liveness: a record still starting with a loop is judged by the loop, not the starting window", () => {
  const launch = rec({ status: "starting", startedAt: ago(20), updatedAt: ago(20) });
  assert.deepEqual(liveness({ launch, loop: { beat: ago(1) }, now: T }), { state: "live", noWord: false });
  assert.deepEqual(liveness({ launch, loop: { beat: ago(1), outcome: "done" }, now: T }), { state: "ended" });
  assert.deepEqual(liveness({ launch, loop: { beat: ago(7) }, now: T }), { state: "lost", quietMin: 7 });
  assert.deepEqual(liveness({ launch, loop: null, now: T }), { state: "lost", quietMin: 20 });
});

// The pairing cases the board's run view and the one-run gate must agree on (test/server/run-view.test.ts feeds the same ones to buildRunView).
test("isRepoBusy pairs a loop by its launch when the record has no loopId", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { kind: "improve", dim: "tests", status: "starting", startedAt: ago(20), updatedAt: ago(20) });
  putLoop(home, "lp", { repo: "/r", loopId: "lp", dimension: "tests", beat: ago(1), launch: "L1" });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: true, what: "tests", launchId: "L1", loopId: "lp", holders: [{ what: "tests", dims: ["tests"], launchId: "L1", loopId: "lp" }] });
  putLoop(home, "lp", { repo: "/r", loopId: "lp", dimension: "tests", beat: ago(1), launch: "L1", outcome: "done" });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: false });
});

test("isRepoBusy: a started record without loopId whose loop (paired by launch) has an outcome is not busy", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { kind: "improve", dim: "tests", status: "started", updatedAt: ago(1) });
  putLoop(home, "lp", { repo: "/r", loopId: "lp", dimension: "tests", beat: ago(1), launch: "L1", outcome: "reached" });
  assert.deepEqual(isRepoBusy(home, "/r", T), { busy: false });
});

test("listLoops reads each loop once, keyed by its directory", () => {
  const home = tmpHome();
  putLoop(home, "x", { repo: "/r", loopId: "x" });
  assert.deepEqual(listLoops(home, "/r").map((l) => l.id), ["x"]);
});

test("listLoops gives each loop its folder's id, whatever loopId the file itself carries", () => {
  const home = tmpHome();
  putLoop(home, "folder-id", { repo: "/r", loopId: "written-id" });
  const [{ id, loop }] = listLoops(home, "/r");
  assert.equal(id, "folder-id");
  assert.equal(loop.loopId, "folder-id");
  const cache = newReadCache();
  listLoops(home, "/r", cache);
  assert.equal(listLoops(home, "/r", cache)[0].loop.loopId, "folder-id", "a cached read is stamped the same way");
});

test("updateLaunchAsync patches like updateLaunch, and answers locked on a held fresh lock without blocking the event loop", async () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec());
  assert.equal((await updateLaunchAsync(file, "board", { sessionId: "s1" }, T)).record.sessionId, "s1");
  fs.writeFileSync(`${file}.lock`, "999999 now\n");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  const out = await updateLaunchAsync(file, "board", { dismissedAt: ago(0) }, T, { waitMs: 150 });
  clearInterval(timer);
  assert.match(out.error, /locked/);
  // One tick is the proof: a wait that blocked the event loop gives none. How many fit in the wait depends on the machine.
  assert.ok(ticks >= 1, "the event loop ran while waiting");
  assert.equal(readLaunch(file).record.dismissedAt, undefined);
});

test("updateLaunch: a held fresh lock refuses the write and leaves the record as it was", () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec());
  fs.writeFileSync(`${file}.lock`, "999999 now\n");
  const before = fs.readFileSync(file, "utf8");
  const out = updateLaunch(file, "board", { dismissedAt: ago(0) }, T);
  assert.match(out.error, /locked/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.ok(fs.existsSync(`${file}.lock`), "someone else's lock is never removed");
});

test("updateLaunch breaks a lock older than the stale limit", () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec());
  fs.writeFileSync(`${file}.lock`, "999999 long ago\n");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(updateLaunch(file, "board", { dismissedAt: ago(0) }, T).record.dismissedAt, ago(0));
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test("updateLaunch removes its lock after a successful and after a throwing write", () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec());
  updateLaunch(file, "skill", { phase: "audit" }, T);
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.throws(() => updateLaunch(file, "skill", { beat: 1n }, T));
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.equal(updateLaunch(file, "skill", { phase: "fix" }, T).record.phase, "fix");
});

test("two processes updating one record concurrently lose neither writer's field", async () => {
  const file = launchFile(tmpHome(), "L1");
  writeLaunch(file, rec());
  const lib = fileURLToPath(new URL("../launch-record.mjs", import.meta.url));
  const script = `
    import { readLaunch, updateLaunch } from ${JSON.stringify(lib)};
    const [file, writer, key] = process.argv.slice(1);
    for (let i = 1; i <= 100; i++) {
      // Far longer than the default wait: on a loaded machine a writer can miss the lock for seconds, and giving up is not what this test is about.
      const out = updateLaunch(file, writer, { [key]: String(i) }, new Date(), { waitMs: 60_000 });
      if (out.error) { console.error(out.error); process.exit(1); }
      // A write the other process clobbered shows here as this writer's own value going backwards.
      const back = Number(readLaunch(file).record?.[key]);
      if (!(back >= i)) { console.error(\`lost write: \${key} \${back} after \${i}\`); process.exit(2); }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); // a real writer pauses between updates; this keeps both interleaving
    }`;
  const run = (writer, key) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, writer, key], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.setEncoding("utf8").on("data", (c) => (err += c));
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${writer} exited ${code}: ${err}`))));
    });
  await Promise.all([run("skill", "beat"), run("board", "sessionId")]);
  const final = readLaunch(file).record;
  assert.equal(final.beat, "100");
  assert.equal(final.sessionId, "100");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["L1.json"]);
});

// ---- dimension claims (parallel runs spec §4.1, §8 "Reading a claim") ----

const ALL = ["architecture", "fe-be", "db", "runtime", "tests", "docs", "bugs", "security", "dependencies"];

test("claimOf: an improve launch claims its dim, else its loop's dimension; other launches their dims, else the loop's; nothing known claims all", () => {
  assert.deepEqual(claimOf({ kind: "improve", dim: "docs" }, null), ["docs"]);
  assert.deepEqual(claimOf({ kind: "improve" }, { dimension: "tests" }), ["tests"]);
  assert.deepEqual(claimOf({ kind: "improve" }, null), ALL);
  assert.deepEqual(claimOf({ kind: "measure", dims: ["tests", "docs"] }, null), ["tests", "docs"]);
  assert.deepEqual(claimOf({ kind: "measure", dims: ["security", "docs"] }, null), ["docs", "security"]);
  assert.deepEqual(claimOf({ kind: "measure", dims: null }, { dims: ["db"] }), ["db"]);
  assert.deepEqual(claimOf({ kind: "measure", dims: null }, null), ALL);
  assert.deepEqual(claimOf(null, { dimension: "tests" }), ["tests"]);
  assert.deepEqual(claimOf(null, { dimension: "", dims: ["docs"] }), ["docs"]);
  assert.deepEqual(claimOf(null, { dims: ["docs", "tests"] }), ["tests", "docs"]);
  assert.deepEqual(claimOf(null, {}), ALL);
  assert.deepEqual(claimOf(null, null), ALL);
});

test("isRepoBusy with dims: a disjoint run passes, an overlapping one holds", () => {
  const home = tmpHome();
  putLoop(home, "d", { repo: "/r", dimension: "docs", beat: ago(1) });
  assert.deepEqual(isRepoBusy(home, "/r", T, { dims: ["tests"] }), { busy: false });
  assert.equal(isRepoBusy(home, "/r", T, { dims: ["tests", "docs"] }).what, "docs");
  assert.equal(isRepoBusy(home, "/r", T, { dims: [] }).busy, true);
});

test("isRepoBusy with dims: a board improve launch with no loop yet claims its dim; a Measure loop claims its dims; a dims:null launch claims all", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { kind: "improve", dim: "docs", status: "starting", updatedAt: ago(1) });
  assert.equal(isRepoBusy(home, "/r", T, { dims: ["docs"] }).busy, true);
  assert.deepEqual(isRepoBusy(home, "/r", T, { dims: ["tests"] }), { busy: false });
  const h2 = tmpHome();
  putLoop(h2, "m", { repo: "/r", dims: ["docs", "tests"], beat: ago(1) });
  assert.equal(isRepoBusy(h2, "/r", T, { dims: ["tests"] }).busy, true);
  assert.deepEqual(isRepoBusy(h2, "/r", T, { dims: ["db"] }), { busy: false });
  const h3 = tmpHome();
  putLaunch(h3, "L1", { kind: "measure", status: "started", dims: null, beat: ago(1) });
  assert.equal(isRepoBusy(h3, "/r", T, { dims: ["db"] }).busy, true);
});

test("isRepoBusy: holders lists every overlapping live run in scan order, what from the first; no dims keeps the top-level fields", () => {
  const home = tmpHome();
  putLaunch(home, "L1", { kind: "measure", status: "started", dims: ["tests", "docs"], beat: ago(1) });
  putLoop(home, "lp", { repo: "/r", dimension: "docs", beat: ago(1) });
  const withDims = isRepoBusy(home, "/r", T, { dims: ["docs"] });
  assert.deepEqual(withDims, {
    busy: true,
    what: "An audit of 2 dimensions",
    launchId: "L1",
    holders: [
      { what: "An audit of 2 dimensions", dims: ["tests", "docs"], launchId: "L1" },
      { what: "docs", dims: ["docs"], loopId: "lp" },
    ],
  });
  const without = isRepoBusy(home, "/r", T);
  assert.equal(without.what, "An audit of 2 dimensions");
  assert.equal(without.launchId, "L1");
  assert.equal(without.holders.length, 2);
});

test("oneRunPerDimension: the refusal copy, shared dims in DIMENSIONS order", () => {
  const one = { busy: true, what: "docs", holders: [{ what: "docs", dims: ["docs"] }] };
  assert.equal(oneRunPerDimension(one, ["docs"]), "docs is running on this repo: one run per dimension (docs)");
  const two = {
    busy: true,
    what: "docs",
    holders: [{ what: "docs", dims: ["docs"] }, { what: "An audit of 2 dimensions", dims: ["tests", "security"] }],
  };
  assert.equal(oneRunPerDimension(two, ["security", "docs", "db"]), "docs, An audit of 2 dimensions are running on this repo: one run per dimension (docs, security)");
});

// ---- the read cache ----

/** Runs `fn` and returns `{ value, reads }`, `reads` the files under `dir` it read. */
const readsUnder = (dir, fn) => {
  const spy = mock.method(fs, "readFileSync");
  try {
    const value = fn();
    return { value, reads: spy.mock.calls.map((c) => String(c.arguments[0])).filter((f) => f.startsWith(dir + path.sep)) };
  } finally {
    spy.mock.restore();
  }
};

/** Rewrites a loop.json the way the driver does: a temp file renamed into place. */
const renameLoop = (home, id, loop) => {
  const file = path.join(home, "improve", id, "loop.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ schema: 1, ...loop }));
  fs.renameSync(`${file}.tmp`, file);
};

test("listLaunches answers the same with and without a cache, and one cache serves every repo", () => {
  const home = tmpHome();
  putLaunch(home, "a1", { repo: "/A" });
  putLaunch(home, "b1", { repo: "/B" });
  fs.writeFileSync(path.join(launchesDir(home), "bad.json"), "{");
  const cache = newReadCache();
  const plain = listLaunches(home, "/A");
  assert.deepEqual(plain.launches.map((l) => l.record.launchId), ["a1"]);
  assert.equal(plain.skipped, 1);
  assert.deepEqual(plain.skippedFiles, [path.join(launchesDir(home), "bad.json")]);
  assert.deepEqual(listLaunches(home, "/A", cache), plain);
  assert.deepEqual(listLaunches(home, "/A", cache), plain);
  assert.deepEqual(listLaunches(home, "/B", cache), listLaunches(home, "/B"));
});

test("a cached listLaunches reads no unchanged file again, the unreadable ones included", () => {
  const home = tmpHome();
  putLaunch(home, "a", {});
  putLaunch(home, "b", {});
  fs.writeFileSync(path.join(launchesDir(home), "bad.json"), "{");
  const cache = newReadCache();
  assert.equal(readsUnder(launchesDir(home), () => listLaunches(home, undefined, cache)).reads.length, 3);
  const again = readsUnder(launchesDir(home), () => listLaunches(home, undefined, cache));
  assert.deepEqual(again.reads, []);
  assert.equal(again.value.launches.length, 2);
  assert.equal(again.value.skipped, 1);
});

test("a cached listLaunches sees a record rewritten at the same byte length and the same mtime", () => {
  const home = tmpHome();
  const at = new Date("2026-12-04T11:00:00Z");
  const file = launchFile(home, "a");
  putLaunch(home, "a", { status: "starting", reason: "" });
  fs.utimesSync(file, at, at);
  const { size } = fs.statSync(file);
  const cache = newReadCache();
  listLaunches(home, undefined, cache);
  putLaunch(home, "a", { status: "refused", reason: "x" });
  fs.utimesSync(file, at, at);
  assert.equal(fs.statSync(file).size, size);
  assert.equal(listLaunches(home, undefined, cache).launches[0].record.status, "refused");
});

test("a cached listLaunches drops a deleted record, from the answer and from the cache", () => {
  const home = tmpHome();
  putLaunch(home, "a", {});
  putLaunch(home, "b", {});
  const cache = newReadCache();
  listLaunches(home, undefined, cache);
  assert.equal(cache.launches.size, 2);
  fs.rmSync(launchFile(home, "a"));
  assert.deepEqual(listLaunches(home, undefined, cache).launches.map((l) => l.record.launchId), ["b"]);
  assert.equal(cache.launches.size, 1);
});

test("a cached listLaunches lists a file that was unparsable once it is fixed", () => {
  const home = tmpHome();
  fs.mkdirSync(launchesDir(home), { recursive: true });
  fs.writeFileSync(launchFile(home, "a"), "{");
  const cache = newReadCache();
  assert.equal(listLaunches(home, undefined, cache).skipped, 1);
  putLaunch(home, "a", {});
  const fixed = listLaunches(home, undefined, cache);
  assert.equal(fixed.skipped, 0);
  assert.equal(fixed.launches.length, 1);
});

test("with a cache, a file that vanishes between the listing and the stat is absent, not skipped", () => {
  const home = tmpHome();
  putLaunch(home, "a", {});
  putLoop(home, "lp", { repo: "/r", dimension: "docs" });
  const cache = newReadCache();
  listLaunches(home, undefined, cache);
  listLoops(home, undefined, cache);
  const spy = mock.method(fs, "statSync", () => {
    throw Object.assign(new Error("gone"), { code: "ENOENT" });
  });
  try {
    assert.deepEqual(listLaunches(home, undefined, cache), { launches: [], skipped: 0, skippedFiles: [] });
    assert.deepEqual(listLoops(home, undefined, cache), []);
  } finally {
    spy.mock.restore();
  }
  assert.equal(cache.launches.size, 0);
  assert.equal(cache.loops.size, 0);
});

const ioError = (code) => Object.assign(new Error(`${code}: read failed`), { code });

/** Runs `fn` with `fs[method]` failing with `code` for `file` only: the disk is healthy, the one call is not. */
const failingFor = (method, file, code, fn) => {
  const real = fs[method];
  const spy = mock.method(fs, method, (f, ...rest) => {
    if (f === file) throw ioError(code);
    return real(f, ...rest);
  });
  try {
    return fn();
  } finally {
    spy.mock.restore();
  }
};

for (const method of ["readFileSync", "statSync"]) {
  test(`with a cache, one failed ${method} of a launch record names it as skipped, and the next call returns it and holds the repo busy`, () => {
    const home = tmpHome();
    putLaunch(home, "a", { dim: "docs", surface: "desktop" });
    const file = launchFile(home, "a");
    const cache = newReadCache();
    const failed = failingFor(method, file, "EMFILE", () => listLaunches(home, "/r", cache));
    assert.deepEqual(failed, { launches: [], skipped: 1, skippedFiles: [file] });
    assert.equal(isRepoBusy(home, "/r", T, { cache }).busy, true);
    assert.deepEqual(listLaunches(home, "/r", cache), listLaunches(home, "/r"));
    assert.equal(listLaunches(home, "/r", cache).launches.length, 1);
  });

  test(`with a cache, one failed ${method} of a loop.json leaves the loop out once, and the next call returns it and holds the repo busy`, () => {
    const home = tmpHome();
    putLoop(home, "lp", { repo: "/r", dimension: "docs", beat: ago(1) });
    const file = path.join(home, "improve", "lp", "loop.json");
    const cache = newReadCache();
    assert.deepEqual(failingFor(method, file, "EMFILE", () => listLoops(home, "/r", cache)), []);
    assert.equal(isRepoBusy(home, "/r", T, { cache }).busy, true);
    assert.deepEqual(listLoops(home, "/r", cache).map((l) => l.id), ["lp"]);
  });
}

test("a failed stat of a cached record leaves its entry: the next call reads nothing again", () => {
  const home = tmpHome();
  putLaunch(home, "a", {});
  const cache = newReadCache();
  listLaunches(home, undefined, cache);
  failingFor("statSync", launchFile(home, "a"), "EIO", () => listLaunches(home, undefined, cache));
  const again = readsUnder(launchesDir(home), () => listLaunches(home, undefined, cache));
  assert.equal(again.value.launches.length, 1);
  assert.deepEqual(again.reads, []);
});

test("a cached listLoops reads a loop.json of bad content once", () => {
  const home = tmpHome();
  for (const [id, body] of [["bad", "{"], ["list", "[]"]]) {
    fs.mkdirSync(path.join(home, "improve", id), { recursive: true });
    fs.writeFileSync(path.join(home, "improve", id, "loop.json"), body);
  }
  const cache = newReadCache();
  assert.deepEqual(listLoops(home, undefined, cache), []);
  assert.deepEqual(readsUnder(path.join(home, "improve"), () => listLoops(home, undefined, cache)), { value: [], reads: [] });
});

test("listLoops without a repo returns every repo's loops; a cache re-reads only a rewritten loop.json and drops a deleted one", () => {
  const home = tmpHome();
  putLoop(home, "l1", { repo: "/A", dimension: "docs" });
  putLoop(home, "l2", { repo: "/B", dimension: "docs" });
  assert.deepEqual(listLoops(home).map((l) => l.id), ["l1", "l2"]);
  assert.deepEqual(listLoops(home, "/B").map((l) => l.id), ["l2"]);
  const cache = newReadCache();
  const root = path.join(home, "improve");
  assert.deepEqual(listLoops(home, undefined, cache), listLoops(home));
  const again = readsUnder(root, () => listLoops(home, "/A", cache));
  assert.deepEqual(again.reads, []);
  assert.deepEqual(again.value.map((l) => l.id), ["l1"]);
  renameLoop(home, "l1", { repo: "/A", dimension: "docs", outcome: "reached" });
  const changed = readsUnder(root, () => listLoops(home, undefined, cache));
  assert.deepEqual(changed.reads, [path.join(root, "l1", "loop.json")]);
  assert.equal(changed.value[0].loop.outcome, "reached");
  fs.rmSync(path.join(root, "l2"), { recursive: true });
  assert.deepEqual(listLoops(home, undefined, cache).map((l) => l.id), ["l1"]);
  assert.equal(cache.loops.size, 1);
});

test("isRepoBusy answers the same with a cache, and reads nothing twice", () => {
  const cache = newReadCache();
  const home = tmpHome();
  const both = () => {
    const plain = isRepoBusy(home, "/r", T);
    assert.deepEqual(isRepoBusy(home, "/r", T, { cache }), plain);
    return plain;
  };
  assert.deepEqual(both(), { busy: false });
  putLaunch(home, "L1", { status: "refused" });
  putLoop(home, "lp", { repo: "/r", dimension: "docs", beat: ago(1) });
  assert.equal(both().what, "docs");
  assert.deepEqual(readsUnder(home, () => isRepoBusy(home, "/r", T, { cache })).reads, []);
  renameLoop(home, "lp", { repo: "/r", dimension: "docs", beat: ago(1), outcome: "reached" });
  assert.deepEqual(both(), { busy: false });
});

test("isRepoBusy answers the same from a listing the caller already has, and then lists nothing itself", () => {
  const idle = tmpHome();
  putLaunch(idle, "L1", { status: "refused" });
  const launched = tmpHome();
  putLaunch(launched, "L1", { status: "started", dim: "tests", loopId: "lp" });
  putLoop(launched, "lp", { repo: "/r", dimension: "tests", beat: ago(1) });
  const typed = tmpHome();
  putLoop(typed, "lp", { repo: "/r", dimension: "docs", beat: ago(1) });
  const cases = [
    ["an idle repo", idle, {}, false],
    ["a live launch", launched, {}, true],
    ["a live hand-typed loop", typed, {}, true],
    ["exceptLaunchId", launched, { exceptLaunchId: "L1" }, false],
    ["dims", typed, { dims: ["tests"] }, false]
  ];
  for (const [name, home, opts, busy] of cases) {
    const plain = isRepoBusy(home, "/r", T, opts);
    assert.equal(plain.busy, busy, name);
    const listed = { launches: listLaunches(home, "/r").launches, loops: listLoops(home, "/r") };
    const spy = mock.method(fs, "readdirSync");
    try {
      assert.deepEqual(isRepoBusy(home, "/r", T, { ...opts, listed }), plain, name);
      assert.equal(spy.mock.callCount(), 0, name);
    } finally {
      spy.mock.restore();
    }
  }
});
