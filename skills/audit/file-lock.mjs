// One cross-process file lock for the AM_HOME files several processes write: launch records (launch-record.mjs) and the registry (register.mjs). The
// board, the trace CLI, the /improve driver and register.mjs run as separate processes — the board inside a container with its own pid namespace — so the
// lock is a file taken with an exclusive create, and its age is the only staleness signal every one of them can read.
// Zero-dependency on purpose.
import { randomBytes } from "node:crypto";
import fs from "node:fs";

export const LOCK_WAIT_MS = 2_000; // how long a writer waits for another one's lock before giving up
export const LOCK_STALE_MS = 10_000; // a lock (or `.break`) older than this was left by a writer that died holding it
const LOCK_RETRY_MS = 5; // the most a waiter sleeps between tries, jittered so two waiters do not retry in step

/** A synchronous sleep, for the CLIs: they have no event loop worth keeping free. */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pause = () => 1 + Math.floor(Math.random() * LOCK_RETRY_MS);

const ageOf = (file) => {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return null; // gone
  }
};

/**
 * Removes `lock` when it is older than LOCK_STALE_MS, but only while holding `<lock>.break` (exclusive create too), and only after checking its age again
 * under it: a waiter that saw a stale lock and then lost the race to another waiter, which already replaced it with a fresh one, finds the fresh one here
 * and leaves it. `"retry"` when the lock is gone (removed here or released meanwhile), `"held"` when it stays — fresh, or another waiter is breaking it.
 *
 * A `<lock>.break` older than LOCK_STALE_MS was left by a writer that crashed inside this short section, and is removed directly. That removal is the one
 * remaining window: it needs a crash inside the section, then two waiters racing over the abandoned `.break`. The other one is the release below racing a
 * breaker, which needs a holder that stalled past LOCK_STALE_MS to wake inside the breaker's few-microsecond section.
 */
function breakStale(lock, onStale) {
  const age = ageOf(lock);
  if (age === null) return "retry";
  if (age <= LOCK_STALE_MS) return "held";
  onStale?.(lock);
  const brk = `${lock}.break`;
  try {
    fs.closeSync(fs.openSync(brk, "wx"));
  } catch (e) {
    if (e.code === "ENOENT") return "retry";
    if (e.code !== "EEXIST") throw e;
    const brkAge = ageOf(brk);
    if (brkAge !== null && brkAge > LOCK_STALE_MS) fs.rmSync(brk, { force: true });
    return "held";
  }
  try {
    const again = ageOf(lock);
    if (again === null) return "retry";
    if (again <= LOCK_STALE_MS) return "held";
    fs.rmSync(lock, { force: true });
    return "retry";
  } finally {
    fs.rmSync(brk, { force: true });
  }
}

/**
 * One try at `lock`, never waiting: `"taken"`, `"absent"` when its directory does not exist (nothing to protect; the caller runs unlocked), or `"held"`.
 * The lock carries the pid, the time and `token`, so the release can tell its own lock from a successor's.
 */
function tryTake(lock, token, onStale) {
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeSync(fd, `${process.pid} ${new Date().toISOString()} ${token}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return "taken";
    } catch (e) {
      if (e.code === "ENOENT") return "absent";
      if (e.code !== "EEXIST") throw e;
    }
    if (breakStale(lock, onStale) === "held") return "held";
  }
}

/** Removes `lock` only while it still carries `token`: a holder that stalled past LOCK_STALE_MS and lost its lock never deletes the successor's. */
function release(lock, token) {
  let body;
  try {
    body = fs.readFileSync(lock, "utf8");
  } catch {
    return;
  }
  if (body.trim().split(" ").at(-1) === token) fs.rmSync(lock, { force: true });
}

function run(lock, state, token, fn) {
  try {
    return { busy: false, value: fn() };
  } finally {
    if (state === "taken") release(lock, token);
  }
}

/**
 * Runs `fn` (synchronous) holding `lock`, waiting for it synchronously up to `waitMs`: for the CLIs. `{ busy: true }` when another writer held it all that
 * time, and `fn` never ran; else `{ busy: false, value }`. `fn` runs unlocked when the lock's directory does not exist. A throw from `fn` releases the
 * lock and propagates. `onStale` is a test seam, called after a stale lock is seen and before it is broken.
 * @template T
 * @param {string} lock
 * @param {() => T} fn
 * @param {{ waitMs?: number, onStale?: (lock: string) => void }} [opts]
 * @returns {{ busy: true } | { busy: false, value: T }}
 */
export function withFileLock(lock, fn, { waitMs = LOCK_WAIT_MS, onStale } = {}) {
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = tryTake(lock, token, onStale);
    if (state !== "held") return run(lock, state, token, fn);
    if (Date.now() >= deadline) return { busy: true };
    sleepSync(pause());
  }
}

/**
 * `withFileLock` for the board: it awaits a timer between tries, so its event loop keeps serving while another process holds the lock. `fn` is still
 * synchronous, so the lock is never held across an await.
 * @template T
 * @param {string} lock
 * @param {() => T} fn
 * @param {{ waitMs?: number, onStale?: (lock: string) => void }} [opts]
 * @returns {Promise<{ busy: true } | { busy: false, value: T }>}
 */
export async function withFileLockAsync(lock, fn, { waitMs = LOCK_WAIT_MS, onStale } = {}) {
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = tryTake(lock, token, onStale);
    if (state !== "held") return run(lock, state, token, fn);
    if (Date.now() >= deadline) return { busy: true };
    await sleepAsync(pause());
  }
}
