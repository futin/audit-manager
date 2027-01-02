// tests-sync library: reads the committed coverage stamp `.tests-sync/snapshot.json` back, without running anything, and gives each in-scope source file a
// state. Content-addressed: a file is current when its git blob equals the blob the stamp recorded, whatever the history (squash merges and shallow
// clones keep that true). Zero dependencies. Blobs come from the index (`git ls-files -s`), so no history is needed.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { writeAtomic, writeTarget, writeThrough } from "../../audit/atomic-write.mjs";
import { isMain, parseCli } from "../../audit/cli.mjs";
import { relativeInside } from "../../audit/path-inside.mjs";
import { fmtPct, pct } from "../../audit/pct.mjs";
import { endGroupsOnStop, processGroups } from "../../audit/process-group.mjs";
import { readRepoFile } from "../../audit/repo-file.mjs";
import { shellQuote } from "../../audit/shell-quote.mjs";
import { isTestSide } from "../../audit/test-paths.mjs";
import { parseLcov, reduceCoverage } from "./lcov.mjs";
import { PlanError, inScopeSources, isConfig, readPlan } from "./plan.mjs";

export { fmtPct, pct, shellQuote };

const SNAPSHOT_PATH = ".tests-sync/snapshot.json";
const PLAN_PATH = ".tests-sync/plan.json";
const INPUTS_SHOWN = 5;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The bound on one `git` call, the value audit/git.mjs gives its own. */
const GIT_TIMEOUT_MS = 120_000;

/**
 * The git runner: stdout trimmed on exit 0 (`""` for an empty success), `null` on any failure: a non-zero exit, a git that could not run, or one still running
 * at `timeoutMs`. It blocks the event loop, so a call that runs the repo's own hooks for as long as they like (the stamp's commit) goes through `runShell`.
 */
export function git(repo, args, { timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs });
  return r.status === 0 ? r.stdout.trim() : null;
}

// Index blobs: `{ path: blobSha }` for every tracked file, or null when git fails.
function indexBlobs(repo, run) {
  const out = run(repo, ["ls-files", "-s", "-z"]);
  if (out === null) return null;
  const blobs = {};
  for (const entry of out.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    blobs[entry.slice(tab + 1)] = entry.slice(0, tab).split(" ")[1];
  }
  return blobs;
}

// The snapshot's `inputs`: the blob of every tracked test-side file and every tracked file a `config` glob matches, keys sorted.
function inputsFrom(blobs, plan) {
  const inputs = {};
  for (const p of Object.keys(blobs).sort()) {
    if (isTestSide(p) || isConfig(p, plan.config)) inputs[p] = blobs[p];
  }
  return inputs;
}

const isPair = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n));

// Parses and validates the stamp; returns { snap } or { error }.
function readSnapshot(root) {
  let text;
  try {
    text = readRepoFile(root, SNAPSHOT_PATH);
  } catch (err) {
    return { error: err.message };
  }
  if (text === null) return { missing: true };
  let snap;
  try {
    snap = JSON.parse(text);
  } catch (err) {
    return { error: `snapshot.json is not valid JSON: ${err.message.split("\n")[0]}` };
  }
  if (!isObj(snap)) return { error: "snapshot.json must be a JSON object" };
  if (snap.schema !== 1) return { error: "snapshot.json schema must be 1" };
  for (const key of ["measured", "plan", "inputs", "files", "suites"]) {
    if (snap[key] === undefined) return { error: `snapshot.json is missing "${key}"` };
  }
  if (!isObj(snap.inputs) || !isObj(snap.files)) return { error: "snapshot.json inputs and files must be objects" };
  if (!Array.isArray(snap.suites) || snap.suites.some((s) => !isObj(s) || typeof s.name !== "string" || typeof s.ok !== "boolean")) {
    return { error: "snapshot.json suites must be [{ name, ok }]" };
  }
  for (const [file, e] of Object.entries(snap.files)) {
    const ok =
      isObj(e) && typeof e.blob === "string" && typeof e.loaded === "boolean" && isPair(e.lines) && isPair(e.branches) && typeof e.uncovered === "string";
    if (!ok) {
      return { error: `snapshot.json files["${file}"] needs blob, loaded, lines, branches and uncovered` };
    }
  }
  return { snap };
}

function diffInputs(now, then) {
  const changed = [];
  for (const key of new Set([...Object.keys(now), ...Object.keys(then)])) if (now[key] !== then[key]) changed.push(key);
  return changed.sort();
}

function last(entry) {
  return { loaded: entry.loaded, lines: entry.lines, branches: entry.branches, uncovered: entry.uncovered };
}

// The work-tree root, plan, index blobs and in-scope source paths `snapshot` and `freshSnapshot` both start from; null outside a work tree or with no plan.
// A malformed plan throws PlanError.
function readTree(repo, run) {
  const root = run(repo, ["rev-parse", "--show-toplevel"]);
  if (!root) return null;
  const plan = readPlan(root);
  if (!plan) return null;
  const blobs = indexBlobs(root, run);
  if (blobs === null) return null;
  return { root, plan, blobs, paths: inScopeSources(Object.keys(blobs), plan) };
}

/**
 * Reads the stamp and states every in-scope source file. `repo` may be any directory inside the work tree. Outside one, or with no plan:
 * `{ plan: null, stamp: null, files: [] }`. A malformed plan throws PlanError. States: covered | below | stale | unmeasured, each with a `why` except covered.
 */
export function snapshot(repo, { git: run = git } = {}) {
  const tree = readTree(repo, run);
  if (!tree) return { plan: null, stamp: null, files: [] };
  const { root, plan, blobs, paths } = tree;
  const unmeasured = (why) => paths.map((p) => ({ path: p, state: "unmeasured", why }));
  const read = readSnapshot(root);
  if (read.missing) return { plan, stamp: null, files: unmeasured("no-snapshot") };
  if (read.error) return { plan, stamp: { unreadable: read.error }, files: unmeasured("snapshot-unreadable") };

  const snap = read.snap;
  const inputsNow = inputsFrom(blobs, plan);
  const inputsChanged = diffInputs(inputsNow, snap.inputs);
  const planChanged = snap.plan !== blobs[PLAN_PATH];
  const stamp = {
    measured: snap.measured,
    planChanged,
    inputsChanged: inputsChanged.slice(0, INPUTS_SHOWN),
    inputsChangedCount: inputsChanged.length,
    suites: snap.suites.map(({ name, ok }) => ({ name, ok })),
  };
  if (snap.suites.some((s) => !s.ok)) return { plan, stamp, files: unmeasured("suites-failed") };
  if (planChanged) return { plan, stamp, files: unmeasured("plan-changed") };

  const files = paths.map((p) => {
    const entry = snap.files[p];
    if (!entry) return { path: p, state: "unmeasured", why: "new" };
    if (entry.blob !== blobs[p]) return { path: p, state: "stale", why: "source", ...last(entry) };
    if (inputsChanged.length > 0) return { path: p, state: "stale", why: "inputs", ...last(entry) };
    return { path: p, state: stateOf(entry, plan.threshold), ...last(entry) };
  });
  return { plan, stamp, files };
}

const SHORT = 7;
const validSuite = (s) => isObj(s) && typeof s.name === "string" && typeof s.ok === "boolean";
const validRow = (f) =>
  isObj(f) && typeof f.path === "string" && typeof f.loaded === "boolean" && isPair(f.lines) && isPair(f.branches) && typeof f.uncovered === "string";

/**
 * Like `snapshot`, but states the files from a `measure --json` coverage file instead of the committed stamp: every in-scope source of the current index gets
 * a row, its state recomputed from the file's numbers against the plan's threshold. Outside a work tree or with no plan:
 * `{ plan: null, stamp: null, files: [] }`; a malformed plan throws PlanError. A file that is missing, not JSON, not the measure shape, or measured at another
 * commit
 * than HEAD gives `{ plan, unusable: <reason> }`. Never yields stale, plan-changed or snapshot-unreadable.
 */
export function freshSnapshot(repo, coverageFile, { git: run = git } = {}) {
  const tree = readTree(repo, run);
  if (!tree) return { plan: null, stamp: null, files: [] };
  const { root, plan, paths } = tree;

  let text;
  try {
    text = fs.readFileSync(coverageFile, "utf8");
  } catch {
    return { plan, unusable: `no such file: ${coverageFile}` };
  }
  let cov;
  try {
    cov = JSON.parse(text);
  } catch {
    return { plan, unusable: "not valid JSON" };
  }
  const shaped =
    isObj(cov) &&
    cov.schema === 1 &&
    typeof cov.commit === "string" &&
    Array.isArray(cov.suites) &&
    cov.suites.every(validSuite) &&
    Array.isArray(cov.files) &&
    cov.files.every(validRow);
  if (!shaped) return { plan, unusable: "not the measure --json shape ({ schema: 1, commit, suites, files })" };
  const head = run(root, ["rev-parse", "HEAD"]);
  if (cov.commit !== head) return { plan, unusable: `measured at ${cov.commit.slice(0, SHORT)}, the audited HEAD is ${(head ?? "none").slice(0, SHORT)}` };

  const stamp = {
    measured: cov.commit,
    source: "fresh",
    planChanged: false,
    inputsChanged: [],
    inputsChangedCount: 0,
    suites: cov.suites.map(({ name, ok }) => ({ name, ok })),
  };
  if (cov.suites.some((s) => !s.ok)) return { plan, stamp, files: paths.map((p) => ({ path: p, state: "unmeasured", why: "suites-failed" })) };
  const rows = new Map(cov.files.map((f) => [f.path, f]));
  const files = paths.map((p) => {
    const entry = rows.get(p);
    if (!entry) return { path: p, state: "unmeasured", why: "new" };
    return { path: p, state: stateOf(entry, plan.threshold), ...last(entry) };
  });
  return { plan, stamp, files };
}

const MEASURE_USAGE = [
  "usage: tests-sync.mjs measure [--stamp] [--setup] [--json <file>]",
  "       tests-sync.mjs check [--base <ref>] [--measure]",
  "       tests-sync.mjs worklist [--numbers <file>] [--audit <record>] [--findings <file>] [--limit <n>] [<path>...]",
  "       tests-sync.mjs run-tests <file>...",
  "       tests-sync.mjs gain --baseline <file> --fresh <file> <path>...",
  "       tests-sync.mjs guard [--base <ref>] [--round]",
].join("\n");

const usageError = (refused) => ({ exitCode: 2, files: [], suites: [], refused, report: "" });

/**
 * Resolves the work-tree root and reads the plan: `{ root, plan }`, or `{ error }` holding the one-line usage message (not a repo, no plan, a malformed
 * plan). Shared by every subcommand so they all refuse in the same words.
 */
export function loadPlan(repo, { git: run = git } = {}) {
  const root = run(repo, ["rev-parse", "--show-toplevel"]);
  if (!root) return { error: "not a git repository" };
  let plan;
  try {
    plan = readPlan(root);
  } catch (err) {
    if (err instanceof PlanError) return { error: `tests-sync: plan.json: ${err.message}` };
    throw err;
  }
  if (!plan) return { error: "no .tests-sync/plan.json — run /tests-sync to bootstrap one" };
  return { root, plan };
}

const STATE_RANK = { unmeasured: 0, stale: 1, below: 2, covered: 3 };

// Sort key for a row's line percentage: a file no suite loaded is 0 %, one with nothing executable has no percentage and sorts last.
function linePctKey(f) {
  if (f.loaded === false) return 0;
  return f.lines ? (pct(...f.lines) ?? 101) : 101;
}

// Same idea for branches: no percentage (nothing to branch on) sorts last, an unloaded file is 0 %.
function branchPctKey(f) {
  if (f.loaded === false) return 0;
  return f.branches ? (pct(...f.branches) ?? 101) : 101;
}

function cell(f, field) {
  if (f.loaded === false) return "0%";
  return f[field] ? fmtPct(...f[field]) : "n/a";
}

/**
 * The report table: one row per file, worst first (state, then line %, then branch %, then path), `path  state  lines% / branches%  uncovered`, then
 * `<covered>/<total> covered`, then one line per failed suite. Accepts FileState rows with or without `why` (shown after the state when present).
 */
export function formatReport(files, suites = []) {
  const rows = [...files].sort(
    (a, b) =>
      (STATE_RANK[a.state] ?? 0) - (STATE_RANK[b.state] ?? 0) ||
      linePctKey(a) - linePctKey(b) ||
      branchPctKey(a) - branchPctKey(b) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const lines = rows.map((f) => {
    const state = f.why ? `${f.state} (${f.why})` : f.state;
    return [f.path, state, `${cell(f, "lines")} / ${cell(f, "branches")}`, f.uncovered ?? ""].join("  ").trimEnd();
  });
  lines.push(`${files.filter((f) => f.state === "covered").length}/${files.length} covered`);
  for (const s of suites) if (!s.ok) lines.push(`suite ${s.name} failed: ${s.reason}`);
  return lines.join("\n");
}

/** The bound on `setup`, on each suite and on the stamp's commit when the plan sets no `timeoutMinutes`. */
export const DEFAULT_TIMEOUT_MINUTES = 30;
const GRACE_MS = 5000;
const minutesOf = (ms) => `${ms / 60_000} min`;

/** The shell commands running now: the CLI kills them when it is itself told to stop, since they do not share its group. */
const groups = processGroups();
/** The stamp's commit, when it runs: told to stop, git is given the time to remove its `index.lock`, which a SIGKILL would leave for a person to delete. */
const commits = processGroups();

// Runs one command through the shell in `cwd`; its stdout and stderr both go to our stderr so a suite never pollutes the report on stdout. The shell
// leads its own process group (`detached`), so a timeout reaches the test runner and its workers too, not only the shell: SIGTERM to the group at
// `timeoutMs`, SIGKILL after a grace if the shell has not closed, and SIGKILL once it closes to whatever in the group outlived it. Resolves
// `{ status, signal, timedOut }` exactly once; status is null when the command could not start. `env` replaces the inherited environment, and `tracker` says
// how a stop of this process ends the command.
function runShell(command, cwd, timeoutMs, { env = process.env, tracker = groups } = {}) {
  return new Promise((resolve) => {
    let child;
    let timedOut = false;
    let settled = false;
    const done = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tracker.release(child?.pid);
      resolve({ status, signal, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      tracker.terminate(child?.pid, GRACE_MS);
    }, timeoutMs);
    try {
      child = spawn(command, { shell: true, cwd, env, stdio: ["ignore", 2, 2], detached: true });
    } catch {
      return done(null, null);
    }
    tracker.track(child.pid);
    child.once("error", () => done(null, null));
    child.once("close", (code, signal) => done(code, signal));
  });
}

/** The temp folders in use now: the CLI removes them when it is itself told to stop, since no `finally` runs then. */
const tempDirs = new Set();

/** A fresh folder in the temp folder, for `removeTempDir` to take away. */
export function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

/** Removes a `makeTempDir` folder. One that cannot be removed must not turn a green suite red; the retries cover a process still writing while it dies. */
export function removeTempDir(dir) {
  tempDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.error(`tests-sync: could not remove ${dir}: ${error.message}`);
  }
}

/**
 * `runShell` for a test suite: its `TMPDIR` is a fresh folder that is removed, with everything in it, once the suite has ended. Test suites leave their
 * fixtures in the temp folder, and on a tmpfs /tmp a few dozen runs used up every inode. A plan's `setup` is no suite and keeps the real temp folder.
 */
export async function runSuiteShell(command, cwd, timeoutMs) {
  const dir = makeTempDir("tests-sync-tmp-");
  try {
    return await runShell(command, cwd, timeoutMs, { env: { ...process.env, TMPDIR: dir } });
  } finally {
    removeTempDir(dir);
  }
}

// Why a shell command failed: the timeout, else its exit code or signal.
export const failureOf = (r, timeoutMs) => (r.timedOut ? `timed out after ${minutesOf(timeoutMs)}` : `exit ${r.status ?? r.signal ?? "error"}`);

// Runs one suite into a fresh temp dir and reads its lcov back; the dir is always removed.
async function runSuite(suite, root, timeoutMs) {
  const dir = makeTempDir("tests-sync-");
  try {
    const file = path.join(dir, "lcov.info");
    const r = await runSuiteShell(suite.command.split("{lcov}").join(shellQuote(file)), root, timeoutMs);
    if (r.status !== 0 || r.timedOut) return { result: { name: suite.name, ok: false, reason: failureOf(r, timeoutMs) } };
    if (!fs.existsSync(file)) return { result: { name: suite.name, ok: false, reason: "no lcov written" } };
    const text = fs.readFileSync(file, "utf8");
    if (text.length === 0) return { result: { name: suite.name, ok: false, reason: "empty lcov" } };
    if (!/^SF:/m.test(text)) return { result: { name: suite.name, ok: false, reason: "unparsable lcov" } };
    return { result: { name: suite.name, ok: true }, parsed: parseLcov(text, root) };
  } finally {
    removeTempDir(dir);
  }
}

// True when `target` lies inside `root`; the nearest existing ancestor is realpath'd so /var vs /private/var cannot hide a path inside the repo.
function isInside(root, target) {
  let probe = path.resolve(target);
  const tail = [];
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) {
    tail.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  return relativeInside(fs.realpathSync(root), path.join(fs.realpathSync(probe), ...tail)) !== null;
}

/**
 * Lines or branches still to hit for a file to read `covered` at threshold `t` percent: 0 when nothing is executable. The one rule for a threshold: `pct` is
 * floored, so it would call a file at 80.9% below a threshold of 80.5. Six decimals, because 0.07 * 10000 / 100 is a little over 7 in floating point.
 */
export function need(hit, found, t) {
  return Math.max(0, Math.ceil(Math.round(((t * found) / 100) * 1e6) / 1e6) - hit);
}

function stateOf(entry, threshold) {
  const below = !entry.loaded || need(...entry.lines, threshold.lines) > 0 || need(...entry.branches, threshold.branches) > 0;
  return below ? "below" : "covered";
}

// Why a stamp may not be written from the tree as it stands, or null when it may.
function stampRefusal(root, run, suites) {
  const status = run(root, ["status", "--porcelain", "-uall"]);
  if (status === null) return "cannot read git status";
  const dirt = status.split("\n").filter((l) => l !== "" && !l.endsWith(` ${SNAPSHOT_PATH}`));
  if (dirt.some((l) => l.endsWith(` ${PLAN_PATH}`))) return "stamp refused: plan.json is uncommitted or untracked — commit the plan first";
  if (dirt.length > 0) return `stamp refused: working tree is not clean (${dirt.length} change${dirt.length === 1 ? "" : "s"}, first: ${dirt[0]})`;
  const failed = suites.filter((s) => !s.ok);
  if (failed.length > 0) return `stamp refused: ${failed.map((s) => `${s.name} (${s.reason})`).join(", ")} failed`;
  return null;
}

/**
 * Runs every suite of the plan, unions their lcov per in-scope source file and reports. Exit code 0 ran, 1 a suite failed or the stamp was refused, 2 usage.
 * With `stamp` also writes `.tests-sync/snapshot.json` and commits only that file. `json` is a path outside the repo to write `{ schema: 1, commit, suites,
 * files }` to: `commit` is HEAD at the measure (null with no commit), `suites` is `[{ name, ok, error? }]` (`error` is the suite's failure reason, only when
 * `ok` is false) and `files` the per-file rows. `report` is the table for stdout; `refused` the single reason line for stderr. `setup`, each suite and the
 * stamp's commit, which runs the repo's hooks, are bounded by the plan's `timeoutMinutes` (default 30); `timeoutMs` overrides it and is a test seam the CLI
 * never passes.
 */
export async function measure(repo, { stamp = false, setup = false, json = null, git: run = git, timeoutMs } = {}) {
  const loaded = loadPlan(repo, { git: run });
  if (loaded.error) return usageError(loaded.error);
  const { root, plan } = loaded;
  const limitMs = timeoutMs ?? (plan.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000;
  if (json !== null) {
    let target;
    try {
      target = writeTarget(json); // where the write will really end, so neither a link nor a `..` behind one hides a path inside the repo
    } catch (err) {
      return usageError(`tests-sync: --json: cannot write ${json} (${err.message})`);
    }
    if (isInside(root, target)) return usageError("--json must name a path outside the repository");
  }

  if (setup && plan.setup) {
    const r = await runShell(plan.setup, root, limitMs);
    if (r.status !== 0 || r.timedOut) return { exitCode: 1, files: [], suites: [], refused: `setup failed (${failureOf(r, limitMs)})`, report: "" };
  }

  const suites = [];
  const parsed = [];
  for (const suite of plan.suites) {
    const out = await runSuite(suite, root, limitMs);
    suites.push(out.result);
    if (out.parsed) parsed.push(out.parsed);
  }

  const blobs = indexBlobs(root, run);
  // A failed listing ends the run here: a stamp must never be written from an empty-looking `{}`.
  if (blobs === null) return usageError(`cannot list tracked files in ${root}`);
  const sources = inScopeSources(Object.keys(blobs), plan);
  const reduced = reduceCoverage(parsed, sources);
  const files = sources.map((p) => ({ path: p, state: stateOf(reduced[p], plan.threshold), ...reduced[p] }));
  const report = formatReport(files, suites);
  if (json !== null) {
    const commit = run(root, ["rev-parse", "HEAD"]) || null;
    const written = suites.map((s) => (s.ok ? { name: s.name, ok: true } : { name: s.name, ok: false, error: s.reason }));
    writeThrough(json, `${JSON.stringify({ schema: 1, commit, suites: written, files }, null, 2)}\n`);
  }

  const result = { exitCode: suites.every((s) => s.ok) ? 0 : 1, files, suites, report };
  if (!stamp) return result;

  const refusal = stampRefusal(root, run, suites);
  if (refusal) return { ...result, exitCode: 1, refused: refusal };
  const head = run(root, ["rev-parse", "HEAD"]);
  if (!head) return { ...result, exitCode: 1, refused: "stamp refused: no commit to stamp" };
  const snap = {
    schema: 1,
    measured: head,
    plan: blobs[PLAN_PATH],
    inputs: inputsFrom(blobs, plan),
    files: Object.fromEntries(
      sources.map((p) => {
        const { loaded, lines, branches, uncovered } = reduced[p];
        return [p, { blob: blobs[p], loaded, lines, branches, uncovered }];
      }),
    ),
    suites: suites.map(({ name, ok }) => ({ name, ok })),
  };
  writeAtomic(path.join(root, SNAPSHOT_PATH), `${JSON.stringify(snap, null, 2)}\n`);
  const uncommitted = "stamp refused: could not commit the snapshot";
  if (run(root, ["add", "--", SNAPSHOT_PATH]) === null) return { ...result, exitCode: 1, refused: uncommitted };
  // Through the shell and not `run`: a hook or a signing prompt may never return, and only here does the limit, or a stop of this process, end all of it.
  const commit = ["git", "commit", "-q", "-m", `test(tests-sync): stamp coverage at ${head.slice(0, 7)}`, "--", SNAPSHOT_PATH];
  // `exec`, so git leads the group and not a shell: a shell dies of SIGTERM at once, and its release would SIGKILL a git still removing its `index.lock`.
  const r = await runShell(`exec ${commit.map(shellQuote).join(" ")}`, root, limitMs, { tracker: commits });
  if (r.status === 0 && !r.timedOut) return result;
  // HEAD moves before git runs `post-commit`, so a hook ended there leaves a commit that landed. The snapshot names the HEAD it was measured at, so it always
  // differs from the last one: no change left in it means this one is committed.
  if (run(root, ["status", "--porcelain", "--", SNAPSHOT_PATH]) === "") {
    console.error(`tests-sync: the snapshot is committed, but a hook that runs after the commit was ended (${failureOf(r, limitMs)})`);
    return result;
  }
  return { ...result, exitCode: 1, refused: r.timedOut ? `${uncommitted} (${failureOf(r, limitMs)})` : uncommitted };
}

const CHECK_USAGE = "usage: tests-sync.mjs check [--base <ref>] [--measure]";
const UNCOVERED_SHOWN = 5;

// `path  state  lines% / branches%  first uncovered ranges`: one line per file, the gate's failure row and its `info:` row.
function gateRow(f) {
  const ranges = (f.uncovered ?? "").split(",").filter(Boolean).slice(0, UNCOVERED_SHOWN).join(",");
  return [f.path, f.state, `${cell(f, "lines")} / ${cell(f, "branches")}`, ranges].join("  ").trimEnd();
}

// True when the stamp's recorded plan, inputs or any recorded source blob differs from the checked-out index (a recorded path now absent counts).
function stampMismatch(root, blobs, plan) {
  const read = readSnapshot(root);
  if (!read.snap) return false;
  const { snap } = read;
  if (snap.plan !== blobs[PLAN_PATH] || diffInputs(inputsFrom(blobs, plan), snap.inputs).length > 0) return true;
  return Object.entries(snap.files).some(([p, e]) => e.blob !== blobs[p]);
}

/**
 * The PR gate: fails when a source changed since `base` (merge-base diff) is not `covered`, when tests, config or the plan changed under an old stamp,
 * or when a changed snapshot does not describe the checked-out tree. `measure` runs the suites instead of reading the stamp (rules 1, 3, 4 off). Returns
 * `{ exitCode, lines }`: 0 pass, 1 fail with the failure lines (or the pass line plus `info:` lines), 2 usage with the one message in `lines`.
 */
export async function gate(repo, { base, measure: fresh = false, git: run = git } = {}) {
  const loaded = loadPlan(repo, { git: run });
  if (loaded.error) return { exitCode: 2, lines: [loaded.error] };
  const { root, plan } = loaded;
  if (base.startsWith("-") || run(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]) === null) {
    return { exitCode: 2, lines: [`cannot resolve ${base}`] };
  }
  if (!run(root, ["merge-base", base, "HEAD"])) return { exitCode: 2, lines: [`no merge base with ${base}`] };
  const diffOut = run(root, ["diff", "--no-renames", "--name-only", "-z", `${base}...HEAD`]);
  const blobs = indexBlobs(root, run);
  if (diffOut === null || blobs === null) return { exitCode: 2, lines: [`cannot diff against ${base}`] };
  const diff = diffOut.split("\0").filter(Boolean);

  // Measure mode only: a diff with no in-scope source (deleted ones included), test-side file, config file or the plan itself cannot change any gated
  // number, so the suites are not run — a docs- or audits-only PR would otherwise pay the whole suite for a pass it cannot lose. The stamp form keeps
  // reading the snapshot, which costs nothing and still has rule 4 to apply.
  if (fresh) {
    const sources = new Set(inScopeSources(diff, plan));
    if (!diff.some((p) => sources.has(p) || isTestSide(p) || isConfig(p, plan.config) || p === PLAN_PATH)) {
      return { exitCode: 0, lines: ["tests-sync: no source, test, config or plan file changed — suites not run"] };
    }
  }

  let files;
  let stamp = null;
  const fail = [];
  if (fresh) {
    const m = await measure(root, { git: run });
    if (m.exitCode === 2) return { exitCode: 2, lines: [m.refused] };
    files = m.files;
    for (const s of m.suites) if (!s.ok) fail.push(`tests-sync: suite ${s.name} failed: ${s.reason}`);
  } else {
    const snap = snapshot(root, { git: run });
    files = snap.files;
    stamp = snap.stamp;
    if (stamp?.unreadable) fail.push(`tests-sync: snapshot unreadable — ${stamp.unreadable}`);
  }

  const touched = new Set(diff);
  const changed = new Set(diff.filter((p) => p in blobs));
  for (const f of files) if (changed.has(f.path) && f.state !== "covered") fail.push(gateRow(f));
  const stampForm = stamp !== null && !stamp.unreadable;
  if (stampForm && diff.some((p) => isTestSide(p) || isConfig(p, plan.config) || p === PLAN_PATH) && (stamp.planChanged || stamp.inputsChangedCount > 0)) {
    fail.push("tests-sync: tests, config or plan changed without a re-stamp");
  }
  if (stampForm && touched.has(SNAPSHOT_PATH) && stampMismatch(root, blobs, plan)) {
    fail.push("tests-sync: stamp does not match this tree — take the base and re-stamp");
  }
  if (fail.length > 0) return { exitCode: 1, lines: fail };

  const n = files.filter((f) => changed.has(f.path)).length;
  const info = files.filter((f) => !changed.has(f.path) && f.state !== "covered").map((f) => `info: ${gateRow(f)}`);
  return { exitCode: 0, lines: [`tests-sync: ${n} changed source(s) covered`, ...info] };
}

async function checkMain(rest) {
  const parsed = parseCli(rest, { base: { type: "string" }, measure: { type: "boolean" } });
  if (!parsed || parsed.positionals.length > 0 || (parsed.values.measure && parsed.values.base === undefined)) {
    console.error(CHECK_USAGE);
    return 2;
  }
  const { base, measure: fresh } = parsed.values;
  if (base !== undefined) {
    const r = await gate(process.cwd(), { base, measure: Boolean(fresh) });
    for (const line of r.lines) (r.exitCode === 2 ? console.error : console.log)(line);
    return r.exitCode;
  }
  const loaded = loadPlan(process.cwd());
  if (loaded.error) {
    console.error(loaded.error);
    return 2;
  }
  const { stamp, files } = snapshot(loaded.root);
  const suites = (stamp?.suites ?? []).map((s) => ({ ...s, reason: "per the stamp" }));
  console.log(formatReport(files, suites));
  return 0;
}

/**
 * CLI entry: `tests-sync.mjs measure [--stamp] [--setup] [--json <file>]`, `check [--base <ref>] [--measure]`, `worklist`, `run-tests`, `gain` or
 * `guard`. Resolves the exit code.
 */
export async function main(argv) {
  // A plan can load and still be refused later, once matching its globs passes the step budget: said as `loadPlan` says it, for every subcommand.
  try {
    return await dispatch(argv);
  } catch (err) {
    if (!(err instanceof PlanError)) throw err;
    console.error(`tests-sync: plan.json: ${err.message}`);
    return 2;
  }
}

async function dispatch(argv) {
  const [command, ...rest] = argv;
  if (command === "check") return checkMain(rest);
  // Dynamic: worklist.mjs imports this file, so a static import would be a cycle.
  if (command === "worklist") return (await import("./worklist.mjs")).worklistMain(rest);
  // Same for fix.mjs, which imports this file too.
  if (command === "run-tests") return (await import("./fix.mjs")).runTestsMain(rest);
  if (command === "gain") return (await import("./fix.mjs")).gainMain(rest);
  if (command === "guard") return (await import("./fix.mjs")).guardMain(rest);
  if (command !== "measure") {
    console.error(MEASURE_USAGE);
    return 2;
  }
  const parsed = parseCli(rest, { stamp: { type: "boolean" }, setup: { type: "boolean" }, json: { type: "string" } });
  if (!parsed || parsed.positionals.length > 0) {
    console.error(MEASURE_USAGE);
    return 2;
  }
  const { values } = parsed;
  const r = await measure(process.cwd(), { stamp: Boolean(values.stamp), setup: Boolean(values.setup), json: values.json ?? null });
  if (r.report) console.log(r.report);
  if (r.refused) console.error(r.refused);
  return r.exitCode;
}

if (isMain(import.meta.url)) {
  const cleanup = () => {
    for (const dir of tempDirs) removeTempDir(dir);
  };
  endGroupsOnStop(groups, cleanup, { finishing: commits, graceMs: GRACE_MS });
  // A listener runs only when the event loop polls, and `check` and `worklist` do all their work without waiting once: a signal that arrived meanwhile would
  // be lost with the exit. Two turns, because the work can end inside a poll, after which the first turn comes before the next poll.
  const heard = async () => {
    await nextTurn();
    await nextTurn();
  };
  main(process.argv.slice(2)).finally(heard).then((code) => (process.exitCode = code));
}
