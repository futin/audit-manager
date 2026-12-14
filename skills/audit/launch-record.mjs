// The launch record: AM_HOME/launches/<launchId>.json, shared by the board server, the audit skill's trace and the /improve driver. Spec: board-run §5, §6, §7.5.
// Zero-dependency on purpose; isRepoBusy reads improve/*/loop.json itself and does not import skills/improve.
import fs from "node:fs";
import path from "node:path";

import { DIMENSIONS } from "./dimensions.mjs";

export const LAUNCH_SCHEMA = 1;

const MIN = 60_000;
const BEAT_WINDOW = 5 * MIN; // a loop or Measure beat older than this is "no word"; a loop is lost past it
const AUDIT_WINDOW = 30 * MIN; // a typed or pre-driver audit stays live this long between beats
const STARTING_WINDOW = 10 * MIN; // a Dashboard launch still `starting` after this is lost

const BOARD_FIELDS = new Set(["sessionId", "dismissedAt"]);
const SKILL_FIELDS = new Set(["phase", "loopId", "beat", "allowAutoMerge", "outcome", "reason", "scored"]);
const BOARD_STATUS = new Set(["failed"]);
const SKILL_STATUS = new Set(["refused", "started"]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const launchesDir = (home) => path.join(home, "launches");
export const launchFile = (home, launchId) => path.join(launchesDir(home), `${launchId}.json`);

/** `<YYYYMMDDTHHMMSS>-<6 hex>`, the time in UTC. */
export function newLaunchId(date, hex6) {
  return `${date.toISOString().slice(0, 19).replace(/[-:]/g, "")}-${hex6}`;
}

/** `{ record }`, or `{ error }` (one line) when the file is missing, unparsable, not an object or of another schema. Never throws. */
export function readLaunch(file) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { error: `${file}: ${String(e.message).split("\n")[0]}` };
  }
  if (!isObject(record)) return { error: `${file}: not an object` };
  if (record.schema !== LAUNCH_SCHEMA) return { error: `${file}: schema must be ${LAUNCH_SCHEMA}, got ${record.schema}` };
  return { record };
}

/** Writes `file` atomically (temp file in the same directory, then rename), creating the directory. */
export function writeLaunch(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * A read cache for `listLaunches`, `listLoops` and `isRepoBusy`, for a process that asks again and again (the board's 5 s poll): the parsed result of each
 * file by absolute path, reused while the file's identity on disk is unchanged. One cache serves every repo. Callers must not change what they are handed.
 */
export const newReadCache = () => ({ launches: new Map(), loops: new Map() });

/**
 * `read(file)`, or the result `map` holds for it when the file is still the one that was read. Every writer renames a temp file into place, so `ino` tells
 * apart two versions of one size and mtime; `ctimeMs` tells apart a file whose permissions were fixed. Undefined, and the entry dropped, when the file is gone.
 * The stat comes before the read: a write between the two leaves an older identity in the cache, and the next call reads again.
 */
function cachedRead(map, file, read) {
  if (!map) return read(file);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    map.delete(file);
    return undefined;
  }
  const held = map.get(file);
  if (held && held.ino === st.ino && held.size === st.size && held.mtimeMs === st.mtimeMs && held.ctimeMs === st.ctimeMs) return held.result;
  const result = read(file);
  map.set(file, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, result });
  return result;
}

/** Drops the entries of files the directory no longer lists, so a cache never outgrows it. */
function dropUnlisted(map, files) {
  if (!map) return;
  const listed = new Set(files);
  for (const file of map.keys()) if (!listed.has(file)) map.delete(file);
}

/**
 * Every readable schema-1 record under `<home>/launches` (of `repo` when given); unreadable or other-schema files are counted in `skipped` and named in
 * `skippedFiles`. With a `cache` (`newReadCache`), an unchanged file is not read again.
 */
export function listLaunches(home, repo, cache) {
  const dir = launchesDir(home);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    /* no directory yet */
  }
  const launches = [];
  const skippedFiles = [];
  let skipped = 0;
  const files = names.sort().map((name) => path.join(dir, name));
  dropUnlisted(cache?.launches, files);
  for (const file of files) {
    const read = cachedRead(cache?.launches, file, readLaunch);
    if (read === undefined) continue;
    if (read.error) {
      skipped++;
      skippedFiles.push(file);
      continue;
    }
    if (repo === undefined || read.record.repo === repo) launches.push({ file, record: read.record });
  }
  return { launches, skipped, skippedFiles };
}

const LOCK_WAIT_MS = 2_000; // how long a writer waits for another one's lock before giving up
const LOCK_STALE_MS = 10_000; // a lock older than this was left by a writer that died holding it
const LOCK_RETRY_MS = 5; // the most a waiter sleeps between tries, jittered so two waiters do not retry in step

/** A synchronous sleep: every caller of updateLaunch is synchronous (the server, the trace CLI, the /improve driver). */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Takes `<file>.lock` (exclusive create, the pid and a timestamp inside). `"taken"`, `"busy"` once LOCK_WAIT_MS has passed with another writer holding it,
 * or `"absent"` when the launches directory does not exist (there is no record to protect, and the read that follows reports it). A lock older than
 * LOCK_STALE_MS is removed and the take retried.
 */
function takeLock(lock) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return "taken";
    } catch (e) {
      if (e.code === "ENOENT") return "absent";
      if (e.code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(lock, { force: true });
        continue;
      }
    } catch {
      continue; // released between the take and the stat: try again at once
    }
    if (Date.now() >= deadline) return "busy";
    sleep(1 + Math.floor(Math.random() * LOCK_RETRY_MS));
  }
}

/**
 * Re-reads `file`, applies only the fields `writer` owns (§7.5), moves `status` only forward, sets `updatedAt` and writes it back, all under `<file>.lock`
 * so the board, the trace and the /improve driver (separate processes) never interleave a read-patch-write and drop each other's fields.
 * Returns `{ record }`, or `{ error }` — `<file>: locked` when another writer held the lock for LOCK_WAIT_MS, and then nothing is written.
 */
export function updateLaunch(file, writer, patch, now) {
  const lock = `${file}.lock`;
  const held = takeLock(lock);
  if (held === "busy") return { error: `${file}: locked` };
  try {
    const read = readLaunch(file);
    if (read.error) return read;
    const record = { ...read.record };
    const fields = writer === "board" ? BOARD_FIELDS : SKILL_FIELDS;
    const statuses = writer === "board" ? BOARD_STATUS : SKILL_STATUS;
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (fields.has(key)) record[key] = value;
    }
    if (statuses.has(patch?.status) && record.status === "starting") {
      record.status = patch.status;
      // The board's own `failed` (the dashboard refused the spawn) carries the dashboard's reason; `reason` is otherwise the skill's field.
      if (writer === "board" && typeof patch.reason === "string") record.reason = patch.reason;
    }
    record.updatedAt = now.toISOString();
    writeLaunch(file, record);
    return { record };
  } finally {
    if (held === "taken") fs.rmSync(lock, { force: true });
  }
}

const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const quiet = (since, now) => Math.floor((now.getTime() - since) / MIN);

/** Ages a run from the first parsable of `stamps`; a run with none is as old as it can be. */
function aged(stamps, now, window) {
  const since = stamps.map(ms).find((t) => t !== null);
  if (since === undefined) return { state: "lost", quietMin: 0 };
  const age = now.getTime() - since;
  return age > window ? { state: "lost", quietMin: quiet(since, now) } : { state: "live", quietMin: quiet(since, now), since };
}

/**
 * The §6 rule: `{ state: 'live' | 'lost' | 'ended', quietMin?, noWord? }`. `loop` is the launch's loop.json (or a loop typed by hand), or null/undefined.
 * The board cannot see host pids, so a run is live only while its record or loop beats inside a window, judged against the caller's own clock.
 */
export function liveness({ launch, loop, now }) {
  if (launch.outcome || launch.dismissedAt || loop?.outcome) return { state: "ended" };
  // A record still `starting` whose loop exists did start: the skill's own `started` write-back may simply not have landed. The loop decides.
  const status = launch.status === "starting" && loop ? "started" : launch.status;
  if (status === "starting") {
    // A Desktop launch waits for the owner's go in the app and writes nothing until then, so it is never lost.
    if (launch.surface === "desktop") return { state: "live" };
    const r = aged([launch.updatedAt, launch.startedAt], now, STARTING_WINDOW);
    return r.state === "live" ? { state: "live" } : { state: "lost", quietMin: r.quietMin };
  }
  if (status !== "started") return { state: "ended" };

  if (launch.loopId || loop) {
    const r = loop ? aged([loop.beat, loop.startedAt], now, BEAT_WINDOW) : aged([launch.beat, launch.updatedAt, launch.startedAt], now, BEAT_WINDOW);
    return r.state === "live" ? { state: "live", noWord: false } : { state: "lost", quietMin: r.quietMin };
  }

  const auditing = launch.phase === "audit" || launch.origin === "typed";
  const r = aged([launch.beat, launch.updatedAt, launch.startedAt], now, auditing ? AUDIT_WINDOW : BEAT_WINDOW);
  if (r.state === "lost") return { state: "lost", quietMin: r.quietMin };
  if (!auditing) return { state: "live", noWord: false };
  const noWord = now.getTime() - r.since > BEAT_WINDOW;
  return noWord ? { state: "live", noWord: true, quietMin: r.quietMin } : { state: "live", noWord: false };
}

function readLoop(file) {
  try {
    const loop = JSON.parse(fs.readFileSync(file, "utf8"));
    return isObject(loop) ? loop : null;
  } catch {
    return null;
  }
}

/**
 * The schema-1 `loop.json` files under `<home>/improve/*` (of `repo` when given), as `{ id, file, loop }` (`id` the directory name); a missing, unparsable
 * or other-schema file is skipped. With a `cache` (`newReadCache`), an unchanged file is not read again.
 */
export function listLoops(home, repo, cache) {
  const root = path.join(home, "improve");
  let ids = [];
  try {
    ids = fs.readdirSync(root).sort();
  } catch {
    /* no directory yet */
  }
  const loops = ids.filter((id) => !id.includes("\\") && !id.includes("..")).map((id) => ({ id, file: path.join(root, id, "loop.json") }));
  dropUnlisted(cache?.loops, loops.map((l) => l.file));
  const out = [];
  for (const { id, file } of loops) {
    const loop = cachedRead(cache?.loops, file, readLoop);
    if (loop && loop.schema === 1 && (repo === undefined || loop.repo === repo)) out.push({ id, file, loop });
  }
  return out;
}

const dimsWhat = (dims) => {
  if (Array.isArray(dims) && dims.length === 1) return dims[0];
  if (Array.isArray(dims) && dims.length > 1) return `An audit of ${dims.length} dimensions`;
  return "An audit of the whole repo";
};

function launchWhat(launch, loop) {
  if (launch.origin === "typed" && launch.kind === "audit") return "An audit typed in a terminal";
  if (launch.kind === "improve") return launch.dim ?? loop?.dimension ?? "An audit of the whole repo";
  return dimsWhat(Array.isArray(launch.dims) ? launch.dims : loop?.dims);
}

const loopWhat = (loop) => (typeof loop.dimension === "string" && loop.dimension !== "" ? loop.dimension : dimsWhat(loop.dims));

/**
 * The loop a launch record belongs to: the one its `loopId` names, else the one whose `launch` names the record (the driver writes `launch` into loop.json
 * before it writes `loopId` back into the record, and that write-back can fail), else null. `loops` carry their `loopId`. The one pairing rule: the gate
 * below and the board's run view (server/src/launches/run-view.ts, through the Skill bridge) both use it, so they cannot disagree about a run.
 */
export function pairLoop(record, loops) {
  const byId = typeof record.loopId === "string" && record.loopId !== "" ? loops.find((l) => l.loopId === record.loopId) : undefined;
  return byId ?? loops.find((l) => typeof l.launch === "string" && l.launch === record.launchId) ?? null;
}

const nonEmpty = (a) => (Array.isArray(a) && a.length > 0 ? a : null);
const inOrder = (dims) => [...dims].sort((a, b) => ((DIMENSIONS.indexOf(a) + 1) || 99) - ((DIMENSIONS.indexOf(b) + 1) || 99));

/**
 * The dimensions a run claims (spec parallel-runs §8 "Reading a claim"), in `DIMENSIONS` order: an improve launch its `dim`, else its loop's `dimension`; any
 * other launch its `dims`, else its loop's `dims`; a loop with no launch its `dimension` when that is a non-empty string, else its `dims`. A run that names
 * nothing (a whole-repo audit, a record before its loop exists) claims every dimension.
 * @param {object | null} launch the launch record, or null for a loop no record names
 * @param {object | null} loop the paired loop.json, or null
 * @returns {string[]}
 */
export function claimOf(launch, loop) {
  const dimension = (l) => (typeof l?.dimension === "string" && l.dimension !== "" ? [l.dimension] : null);
  let claim;
  if (launch?.kind === "improve") claim = (typeof launch.dim === "string" && launch.dim !== "" ? [launch.dim] : null) ?? dimension(loop);
  else if (launch) claim = nonEmpty(launch.dims) ?? nonEmpty(loop?.dims);
  else claim = dimension(loop) ?? nonEmpty(loop?.dims);
  return inOrder(claim ?? DIMENSIONS);
}

/**
 * The refusal for a busy repo that has `holders`: `<what> is running on this repo: one run per dimension (<shared>)`, several holders joined by `, ` and
 * "are"; `<shared>` is the requested `dims` any holder claims, in `DIMENSIONS` order.
 */
export function oneRunPerDimension(busy, dims) {
  const shared = inOrder(dims.filter((d) => busy.holders.some((h) => h.dims.includes(d))));
  const whats = busy.holders.map((h) => h.what);
  return `${whats.join(", ")} ${whats.length === 1 ? "is" : "are"} running on this repo: one run per dimension (${shared.join(", ")})`;
}

/**
 * Whether `repo` has a live run: a live launch record, or a live loop.json however it was started. `exceptLaunchId` skips that record and its loop. With
 * `dims`, only runs whose claim (`claimOf`) intersects them count. Busy answers with every such run as `holders` (launch records first, then unpaired
 * loops); `what`, `launchId` and `loopId` are the first holder's. `cache` goes to both listings and never changes the answer.
 */
export function isRepoBusy(home, repo, now, { exceptLaunchId, dims, cache } = {}) {
  const loops = listLoops(home, repo, cache).map(({ id, loop }) => ({ ...loop, loopId: id }));
  const claimed = new Set();
  const holders = [];
  const hold = (what, claim, ids) => {
    if (Array.isArray(dims) && dims.length > 0 && !claim.some((d) => dims.includes(d))) return;
    holders.push({ what, dims: claim, ...ids });
  };
  for (const { record } of listLaunches(home, repo, cache).launches) {
    const loop = pairLoop(record, loops);
    if (record.loopId) claimed.add(record.loopId);
    if (loop) claimed.add(loop.loopId);
    if (record.launchId === exceptLaunchId) continue;
    if (liveness({ launch: record, loop, now }).state === "live") {
      const loopId = loop?.loopId ?? record.loopId;
      hold(launchWhat(record, loop), claimOf(record, loop), { launchId: record.launchId, ...(loopId ? { loopId } : {}) });
    }
  }
  for (const loop of loops) {
    if (claimed.has(loop.loopId) || (exceptLaunchId && loop.launch === exceptLaunchId)) continue;
    if (liveness({ launch: { status: "started", loopId: loop.loopId }, loop, now }).state === "live") hold(loopWhat(loop), claimOf(null, loop), { loopId: loop.loopId });
  }
  if (holders.length === 0) return { busy: false };
  const { what, launchId, loopId } = holders[0];
  return { busy: true, what, ...(launchId ? { launchId } : {}), ...(loopId ? { loopId } : {}), holders };
}
