// The launch record: AM_HOME/launches/<launchId>.json, shared by the board server, the audit skill's trace and the /improve driver. Spec: board-run §5, §6, §7.5.
// Zero-dependency on purpose; isRepoBusy reads improve/*/loop.json itself and does not import skills/improve.
import fs from "node:fs";
import path from "node:path";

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

/** Every readable schema-1 record under `<home>/launches` (of `repo` when given); unreadable or other-schema files are counted in `skipped` and named in `skippedFiles`. */
export function listLaunches(home, repo) {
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
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    const read = readLaunch(file);
    if (read.error) {
      skipped++;
      skippedFiles.push(file);
      continue;
    }
    if (repo === undefined || read.record.repo === repo) launches.push({ file, record: read.record });
  }
  return { launches, skipped, skippedFiles };
}

/**
 * Re-reads `file`, applies only the fields `writer` owns (§7.5), moves `status` only forward, sets `updatedAt` and writes it back.
 * Returns `{ record }` or `{ error }`.
 */
export function updateLaunch(file, writer, patch, now) {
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

/** The §6 rule: `{ state: 'live' | 'lost' | 'ended', quietMin?, noWord? }`. `loop` is the launch's loop.json (or a loop typed by hand), or null/undefined. */
export function liveness({ launch, loop, now }) {
  if (launch.outcome || launch.dismissedAt || loop?.outcome) return { state: "ended" };
  if (launch.status === "starting") {
    if (launch.surface === "desktop") return { state: "live" };
    const r = aged([launch.updatedAt, launch.startedAt], now, STARTING_WINDOW);
    return r.state === "live" ? { state: "live" } : { state: "lost", quietMin: r.quietMin };
  }
  if (launch.status !== "started") return { state: "ended" };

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

function readLoop(home, loopId) {
  if (typeof loopId !== "string" || loopId === "" || loopId.includes("/") || loopId.includes("\\") || loopId.includes("..")) return null;
  try {
    const loop = JSON.parse(fs.readFileSync(path.join(home, "improve", loopId, "loop.json"), "utf8"));
    return isObject(loop) ? loop : null;
  } catch {
    return null;
  }
}

/** The schema-1 `loop.json` files of `repo` under `<home>/improve/*`, as `{ id, file, loop }` (`id` the directory name); a missing, unparsable or other-schema file is skipped. */
export function listLoops(home, repo) {
  let ids = [];
  try {
    ids = fs.readdirSync(path.join(home, "improve")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const id of ids) {
    const loop = readLoop(home, id);
    if (loop && loop.schema === 1 && loop.repo === repo) out.push({ id, file: path.join(home, "improve", id, "loop.json"), loop });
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

/** Whether `repo` has a live run: a live launch record, or a live loop.json however it was started. `exceptLaunchId` skips that record and its loop. */
export function isRepoBusy(home, repo, now, { exceptLaunchId } = {}) {
  const claimed = new Set();
  for (const { record } of listLaunches(home, repo).launches) {
    if (record.loopId) claimed.add(record.loopId);
    if (record.launchId === exceptLaunchId) continue;
    const loop = readLoop(home, record.loopId);
    if (liveness({ launch: record, loop, now }).state === "live") {
      return { busy: true, what: launchWhat(record, loop), launchId: record.launchId, ...(record.loopId ? { loopId: record.loopId } : {}) };
    }
  }
  for (const { id: loopId, loop } of listLoops(home, repo)) {
    if (claimed.has(loopId) || (exceptLaunchId && loop.launch === exceptLaunchId)) continue;
    if (liveness({ launch: { status: "started", loopId }, loop, now }).state === "live") return { busy: true, what: loopWhat(loop), loopId };
  }
  return { busy: false };
}
