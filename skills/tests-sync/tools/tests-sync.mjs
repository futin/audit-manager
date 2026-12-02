// tests-sync library: reads the committed coverage stamp `.tests-sync/snapshot.json` back, without running anything, and gives each in-scope source file a
// state. Content-addressed: a file is current when its git blob equals the blob the stamp recorded, whatever the history (squash merges and shallow
// clones keep that true). Zero dependencies. Blobs come from the index (`git ls-files -s`), so no history is needed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isTestSide } from "../../audit/test-paths.mjs";
import { inScopeSources, readPlan } from "./plan.mjs";

const SNAPSHOT_PATH = ".tests-sync/snapshot.json";
const PLAN_PATH = ".tests-sync/plan.json";
const INPUTS_SHOWN = 5;

/** The git runner: stdout trimmed on exit 0 (`""` for an empty success), `null` on any non-zero exit. Same contract as docs-sync's `provenance.mjs` git. */
export function git(repo, args) {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Whole-number percentage, floored; `null` when `found` is 0 (nothing executable has no percentage). */
export function pct(hit, found) {
  return found > 0 ? Math.floor((100 * hit) / found) : null;
}

/** `"79%"`, or `"n/a"` when there is nothing to measure. */
export function fmtPct(hit, found) {
  const p = pct(hit, found);
  return p === null ? "n/a" : `${p}%`;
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

function inputsFrom(blobs, plan) {
  const config = new Set(plan.config ?? []);
  const inputs = {};
  for (const p of Object.keys(blobs).sort()) {
    if (isTestSide(p) || config.has(p)) inputs[p] = blobs[p];
  }
  return inputs;
}

/**
 * The snapshot's `inputs` as the checked-out tree has them now: blob of every tracked test-side file plus every tracked `config` path, keys sorted, paths
 * relative to the work-tree root (`repo` may be any directory inside it). Throws when `repo` is not in a work tree or git fails: a stamp must never be
 * written from an empty-looking `{}`.
 */
export function currentInputs(repo, plan, { git: run = git } = {}) {
  const root = run(repo, ["rev-parse", "--show-toplevel"]);
  const blobs = root ? indexBlobs(root, run) : null;
  if (blobs === null) throw new Error(`cannot list tracked files in ${repo}`);
  return inputsFrom(blobs, plan);
}

const isPair = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n));

// Parses and validates the stamp; returns { snap } or { error }.
function readSnapshot(root) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, SNAPSHOT_PATH), "utf8");
  } catch (err) {
    return err.code === "ENOENT" ? { missing: true } : { error: `cannot read snapshot.json: ${err.message}` };
  }
  let snap;
  try {
    snap = JSON.parse(text);
  } catch (err) {
    return { error: `snapshot.json is not valid JSON: ${err.message.split("\n")[0]}` };
  }
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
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

/**
 * Reads the stamp and states every in-scope source file. `repo` may be any directory inside the work tree. Outside one, or with no plan:
 * `{ plan: null, stamp: null, files: [] }`. A malformed plan throws PlanError. States: covered | below | stale | unmeasured, each with a `why` except covered.
 */
export function snapshot(repo, { git: run = git } = {}) {
  const root = run(repo, ["rev-parse", "--show-toplevel"]);
  const empty = { plan: null, stamp: null, files: [] };
  if (!root) return empty;
  const plan = readPlan(root);
  if (!plan) return empty;
  const blobs = indexBlobs(root, run);
  if (blobs === null) return empty;

  const paths = inScopeSources(Object.keys(blobs), plan);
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
    const linePct = pct(...entry.lines);
    const branchPct = pct(...entry.branches);
    const below = !entry.loaded || (linePct !== null && linePct < plan.threshold.lines) || (branchPct !== null && branchPct < plan.threshold.branches);
    return { path: p, state: below ? "below" : "covered", ...last(entry) };
  });
  return { plan, stamp, files };
}
