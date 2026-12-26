import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "./tmp-cleanup.mjs";
import { LOCK_STALE_MS, withFileLock, withFileLockAsync } from "../file-lock.mjs";

// A wait no working lock ever uses up, for the cases that must end with the lock taken: a loaded machine can stall a few file calls for seconds.
const AMPLE_MS = 60_000;
const tmpLock = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-")), "x.json.lock");
const age = (file, ms) => {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(file, t, t);
};
const staleLock = (lock) => {
  fs.writeFileSync(lock, "999999 long ago old-token\n");
  age(lock, LOCK_STALE_MS + 50_000);
};

test("withFileLock runs fn holding the lock, answers its value and releases", () => {
  const lock = tmpLock();
  const out = withFileLock(lock, () => {
    assert.ok(fs.existsSync(lock), "held while fn runs");
    return 42;
  });
  assert.deepEqual(out, { busy: false, value: 42 });
  assert.equal(fs.existsSync(lock), false);
});

test("a fresh lock held by another writer: busy after waitMs, fn never runs, the lock stays", () => {
  const lock = tmpLock();
  fs.writeFileSync(lock, "999999 now other\n");
  let ran = false;
  assert.deepEqual(withFileLock(lock, () => (ran = true), { waitMs: 30 }), { busy: true });
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(lock, "utf8"), "999999 now other\n");
});

test("a stale lock is reclaimed", () => {
  const lock = tmpLock();
  staleLock(lock);
  assert.deepEqual(withFileLock(lock, () => "ran", { waitMs: 30 }), { busy: false, value: "ran" });
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(`${lock}.break`), false);
});

test("a fresh lock swapped in between the stale check and the removal survives, and the waiter does not run fn", () => {
  const lock = tmpLock();
  staleLock(lock);
  let ran = false;
  let swapped = 0;
  const onStale = () => {
    // Another waiter broke the stale lock and took a fresh one right after this waiter saw it stale.
    if (swapped++ > 0) return;
    fs.rmSync(lock);
    fs.writeFileSync(lock, "888888 now winner\n");
  };
  assert.deepEqual(withFileLock(lock, () => (ran = true), { waitMs: 30, onStale }), { busy: true });
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(lock, "utf8"), "888888 now winner\n", "the winner's fresh lock is never removed");
  assert.equal(fs.existsSync(`${lock}.break`), false);
});

test("a holder whose lock was replaced does not delete the new one", () => {
  const lock = tmpLock();
  withFileLock(lock, () => {
    // This holder stalled past the stale limit; another writer broke its lock and took its own.
    fs.rmSync(lock);
    fs.writeFileSync(lock, "777777 now successor\n");
  });
  assert.equal(fs.readFileSync(lock, "utf8"), "777777 now successor\n");
});

test("a held fresh <lock>.break is waited on: the stale lock is left to the breaker", () => {
  const lock = tmpLock();
  staleLock(lock);
  fs.writeFileSync(`${lock}.break`, "");
  let ran = false;
  assert.deepEqual(withFileLock(lock, () => (ran = true), { waitMs: 30 }), { busy: true });
  assert.equal(ran, false);
  assert.ok(fs.existsSync(lock));
  assert.ok(fs.existsSync(`${lock}.break`));
});

test("a stale <lock>.break left by a crash is removed and the stale lock then reclaimed", () => {
  const lock = tmpLock();
  staleLock(lock);
  fs.writeFileSync(`${lock}.break`, "");
  age(`${lock}.break`, LOCK_STALE_MS + 50_000);
  assert.deepEqual(withFileLock(lock, () => "ran", { waitMs: AMPLE_MS }), { busy: false, value: "ran" });
  assert.equal(fs.existsSync(`${lock}.break`), false);
});

test("fn throwing releases the lock and the throw propagates", () => {
  const lock = tmpLock();
  assert.throws(() => withFileLock(lock, () => { throw new Error("boom"); }), /boom/);
  assert.equal(fs.existsSync(lock), false);
});

test("a missing directory runs fn unlocked and creates nothing", () => {
  const lock = path.join(os.tmpdir(), `file-lock-missing-${process.pid}-${Date.now()}`, "x.lock");
  assert.deepEqual(withFileLock(lock, () => "ran"), { busy: false, value: "ran" });
  assert.equal(fs.existsSync(path.dirname(lock)), false);
});

test("withFileLockAsync lets a timer fire while it waits on a held lock", async () => {
  const lock = tmpLock();
  fs.writeFileSync(lock, "999999 now other\n");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  try {
    assert.deepEqual(await withFileLockAsync(lock, () => "ran", { waitMs: 200 }), { busy: true });
  } finally {
    clearInterval(timer);
  }
  // One tick is the proof: a wait that blocked the event loop gives none. How many fit in the wait depends on the machine.
  assert.ok(ticks >= 1, "the event loop ran while waiting");
});

test("withFileLockAsync takes the lock once the holder releases it", async () => {
  const lock = tmpLock();
  fs.writeFileSync(lock, "999999 now other\n");
  setTimeout(() => fs.rmSync(lock), 30);
  assert.deepEqual(await withFileLockAsync(lock, () => fs.existsSync(lock), { waitMs: AMPLE_MS }), { busy: false, value: true });
  assert.equal(fs.existsSync(lock), false);
});
