// verify-preview.mjs — the independent, no-agent check of a saved next-run preview (audit-observability spec §4). Built-ins only.
//
// CLI:  node "$AUDIT/verify-preview.mjs" <repo> --evidence <uuid> [--json]     run from the audited project's root
// Exit: 0 the fresh plan agrees with the preview, 1 it differs (mismatch), 2 the check cannot say: stale inputs, unavailable or missing snapshot, bad usage.
//
// The preview snapshot (`AM_HOME/coverage/previews/<evidenceId>.json`, written by evidence.mjs at publication) is a historical answer to "what would the next
// ordinary deep audit schedule?". This script asks the question again from scratch: a fresh census (optional runners off, no trusted mode, no measurements) and
// the production scope.mjs CLI, run as child processes against a disposable state directory outside the project, for the snapshot's own dimensions and saved
// tests override, never `--full`. It never calls the preview function, opens the database, calls the board, starts an agent or writes the audited project:
// both children inherit `GIT_OPTIONAL_LOCKS=0`, so no Git call refreshes the index, and `AM_HOME` for them is a folder inside the temporary directory, so
// nothing permanent can be captured. Only that temporary directory is removed.
//
// Planning inputs are compared first by fingerprint (the snapshot's `next_inputs` against the fresh `plan.json`'s): a difference there is `stale` (the checkout,
// ledger, template or census moved since the audit), never a scheduler bug. Only for equal fingerprints are the normalized plans compared, field by field.
// `comparePlans` of next-plan.mjs stays the inner comparison; `comparePreview` below adds the statuses and turns list differences into one row per path.
//
// Library: import { comparePreview, verifyPreview } from "./verify-preview.mjs"
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, parseCli } from "./cli.mjs";
import { isScriptDim } from "./dimensions.mjs";
import { UUID } from "./evidence-schema.mjs";
import { gitSafe } from "./git.mjs";
import { comparePlans, normalizePlan } from "./next-plan.mjs";
import { readPlan } from "./plan-facts.mjs";

const SKILL = path.dirname(fileURLToPath(import.meta.url));
const SHOWN = 20;
const USAGE = "usage: verify-preview.mjs <repo> --evidence <uuid> [--json]";
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

class Unusable extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The shard (1-based) and position of every file a dimension's shard list names, as `shard 2 #3` text keyed by path. */
function shardMap(shards) {
  const map = new Map();
  (shards ?? []).forEach((list, i) => list.forEach((rel, j) => map.set(rel, `shard ${i + 1} #${j + 1}`)));
  return map;
}

/** The bucket each file sits in, keyed by path. */
function bucketMap(buckets) {
  const map = new Map();
  for (const [name, list] of Object.entries(buckets ?? {})) for (const rel of list) map.set(rel, name);
  return map;
}

/** Per-path rows for a dimension's `shards` / `buckets` difference: every path whose placement differs, with both placements (null: absent). */
function expand(dim, field, expected, computed) {
  const [a, b] = field === "shards" ? [shardMap(expected), shardMap(computed)] : [bucketMap(expected), bucketMap(computed)];
  const out = [];
  for (const rel of [...new Set([...a.keys(), ...b.keys()])].sort(byText)) {
    if (a.get(rel) !== b.get(rel)) out.push({ dim, path: rel, field: field === "shards" ? "shard" : "bucket_membership", expected: a.get(rel) ?? null, computed: b.get(rel) ?? null });
  }
  return out;
}

/**
 * The four-status comparison of a saved preview's normalized plan with a freshly computed one. `fingerprints` is `[saved, fresh]`: unequal is `stale`, with
 * no differences listed (the inputs moved; the plans are not comparable). Otherwise `match` or `mismatch` with every difference, list fields (shards, buckets)
 * expanded to one row per path beside the dimension-level row.
 * @returns {{ status: "match" | "mismatch" | "stale", differences: object[] }}
 */
export function comparePreview(expected, computed, fingerprints) {
  if (fingerprints[0] !== fingerprints[1]) return { status: "stale", differences: [] };
  const { equal, differences } = comparePlans(expected, computed);
  if (equal) return { status: "match", differences: [] };
  const rows = [];
  for (const d of differences) {
    // A shard or bucket list difference is reported once per path; the whole-list row would only repeat every path on one line.
    const paths = d.path === null && (d.field === "shards" || d.field === "buckets") ? expand(d.dim, d.field, d.expected, d.computed) : [];
    if (paths.length > 0) rows.push(...paths);
    else rows.push(d);
  }
  return { status: "mismatch", differences: rows };
}

// ---- resolution -----------------------------------------------------------------------------------------------------------------------------------

/** The `audits/` run json of this checkout that carries `evidenceId`, as its repo-relative name, or null. */
function findReport(repoRoot, e) {
  const dir = path.join(repoRoot, "audits");
  let names;
  try {
    names = fs.readdirSync(dir).sort(byText);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || name === "coverage.json") continue;
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))?.evidenceId === e) return `audits/${name}`;
    } catch {
      // not a run json
    }
  }
  return null;
}

function readSnapshot(home, e) {
  const file = path.join(home, "coverage", "previews", `${e}.json`);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Unusable("unavailable", `no preview snapshot for ${e} under the audit-manager home (coverage/previews/${e}.json)`);
  }
  let snap;
  try {
    snap = JSON.parse(text);
  } catch {
    throw new Unusable("invalid", `the preview snapshot for ${e} is not valid JSON`);
  }
  if (snap?.version !== 1 || snap.e !== e) throw new Unusable("invalid", `the preview snapshot for ${e} is of another version or evidence id`);
  return snap;
}

// ---- the fresh planning pass ----------------------------------------------------------------------------------------------------------------------

function child(args, { env, out }) {
  const r = spawnSync(process.execPath, args, { env, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", out ?? "pipe", "pipe"] });
  if (r.error || r.status !== 0) {
    const why = (r.error?.message ?? r.stderr ?? "").trim().split("\n").slice(-1)[0];
    throw new Unusable("invalid", `${path.basename(args[0])} failed${r.status === null ? "" : ` (exit ${r.status})`}: ${why}`);
  }
  return r.stdout;
}

/**
 * Points the children at a private copy of the checkout's Git index. `GIT_OPTIONAL_LOCKS=0` stops `git status` from refreshing the index, but `git diff`
 * (scope.mjs's baseline reads) still rewrites it when a tracked file's stat data went stale (a touched mtime), which would change the user's `.git/index`.
 * With `GIT_INDEX_FILE` on a copy every refresh lands in the temporary directory. `core.splitIndex=false` (through the environment) makes that write a whole
 * index, so Git never adds a `sharedindex.*` file to the real `.git/`.
 * @returns {"private" | "none" | "missing"} "none": not a Git checkout, nothing set; "missing": Git but no index file to copy (nothing set; the caller refuses)
 */
export function privateIndex(repoRoot, tmp, env) {
  let source;
  try {
    source = path.resolve(repoRoot, gitSafe(repoRoot, ["rev-parse", "--git-path", "index"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env }).trim());
  } catch {
    return "none";
  }
  if (!fs.existsSync(source)) return "missing";
  const copy = path.join(tmp, "git-index");
  fs.copyFileSync(source, copy);
  env.GIT_INDEX_FILE = copy;
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  env[`GIT_CONFIG_KEY_${n}`] = "core.splitIndex";
  env[`GIT_CONFIG_VALUE_${n}`] = "false";
  env.GIT_CONFIG_COUNT = String(n + 1);
  return "private";
}

/** The fresh plan for `dims`: scope.mjs run as a child on a copy of the shared temporary inputs, then its `scope.json` and `plan.json`. */
function freshPlan({ repoRoot, tmp, dims, testsOverride, env, label }) {
  const state = path.join(tmp, `state-${label}`);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const name of ["census.json", "inventory.json"]) if (fs.existsSync(path.join(tmp, name))) fs.copyFileSync(path.join(tmp, name), path.join(state, name));
  // scope.mjs reads the manifest's testsOverride to tell a census-filed `tests` dimension from an unknown one: seed the saved one (absent when unknown).
  if (typeof testsOverride === "boolean") fs.writeFileSync(path.join(state, "manifest.json"), `${JSON.stringify({ testsOverride })}\n`);
  // scope.mjs refuses a script dimension with no measurement. The audit's own scope.mjs planned these, so theirs ran; the plan depends on nothing else in it,
  // and measuring again would ask the registry.
  for (const dim of dims.filter(isScriptDim)) fs.writeFileSync(path.join(state, `${dim}.json`), `${JSON.stringify({ status: "ran" })}\n`);
  child([path.join(SKILL, "scope.mjs"), repoRoot, "--state", state, "--tier", "deep", "--dims", dims.join(",")], { env });
  const scope = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  const plan = readPlan(state);
  if (!plan) throw new Unusable("invalid", "scope.mjs left no plan record");
  return { scope, facts: plan.facts };
}

/**
 * Re-plans the next deep run for the snapshot's dimensions and compares it with the snapshot.
 * @param {{ repoRoot: string, evidenceId: string, home: string }} a
 * @returns {{ status: "match" | "mismatch" | "stale" | "unavailable" | "invalid", exit: 0 | 1 | 2, evidenceId: string, report: string | null, dims: string[],
 *   reasons: string[], differences: object[], counts: object, message?: string }}
 */
export function verifyPreview({ repoRoot, evidenceId, home }) {
  const result = (status, extra = {}) => ({
    status, exit: status === "match" ? 0 : status === "mismatch" ? 1 : 2, evidenceId, report: null, dims: [], reasons: [], differences: [], counts: countsOf([]), ...extra,
  });
  let report = null;
  let snap;
  try {
    snap = readSnapshot(home, evidenceId);
    report = findReport(repoRoot, evidenceId);
    if (!report) throw new Unusable("unavailable", `no report in ${path.join("audits", "")} of this checkout carries evidence id ${evidenceId}; run the check from the audited project's root`);
  } catch (err) {
    if (err instanceof Unusable) return result(err.status, { message: err.message, report });
    throw err;
  }
  const reasons = (snap.reasons ?? []).map((r) => (r.dim ? `${r.code}:${r.dim}` : r.code));
  if (snap.status === "unavailable" || !snap.plan || !snap.next_inputs) {
    return result("unavailable", { report, reasons, message: "the saved preview was unavailable when it was taken, so there is nothing to compare" });
  }

  // The planning parameters the preview's fingerprint covers, saved as they were passed: the dimensions planned and the raw tests override.
  const dims = snap.planned_dims;
  const testsOverride = snap.tests_override;
  if (!Array.isArray(dims) || dims.length === 0 || !(testsOverride === null || typeof testsOverride === "boolean")) {
    return result("invalid", { report, reasons, message: "the preview snapshot does not record the dimensions and tests override it planned with" });
  }
  // An empty dims object would filter the fresh plan to nothing and compare zero dimensions as a match.
  if (typeof snap.plan.dims !== "object" || snap.plan.dims === null || Object.keys(snap.plan.dims).length === 0) {
    return result("invalid", { report, reasons, message: "the preview snapshot's plan lists no dimensions" });
  }
  const kept = Object.keys(snap.plan.dims);

  // The temporary directory lives outside the project; refusing one inside it is cheaper than writing there.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-verify-preview-")));
  try {
    const rel = path.relative(repoRoot, tmp);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) return result("invalid", { report, message: "the temporary directory would lie inside the project; set TMPDIR elsewhere" });
    const env = {
      ...process.env, GIT_OPTIONAL_LOCKS: "0", AUDIT_KNIP_BIN: "", AUDIT_JSCPD_BIN: "", AM_HOME: path.join(tmp, "am-home"),
    };
    if (privateIndex(repoRoot, tmp, env) === "missing") return result("invalid", { report, message: "the checkout has no Git index to work from; run `git status` once in it" });
    const censusFd = fs.openSync(path.join(tmp, "census.json"), "w", 0o600);
    try {
      child([path.join(SKILL, "census.mjs"), repoRoot, "--inventory-out", path.join(tmp, "inventory.json")], { env, out: censusFd });
    } finally {
      fs.closeSync(censusFd);
    }

    const fresh = freshPlan({ repoRoot, tmp, dims, testsOverride, env, label: "0" });
    const keepDim = (row) => kept.includes(row.dim);
    const computed = normalizePlan(fresh.scope, { ...fresh.facts, dimensions: fresh.facts.dimensions.filter(keepDim), decisions: fresh.facts.decisions.filter(keepDim) });
    const { status, differences } = comparePreview(snap.plan, computed, [snap.next_inputs, fresh.facts.actual_inputs]);
    return result(status, {
      report, dims, reasons, differences, counts: countsOf(differences),
      ...(status === "stale" ? { message: "the planning inputs changed since the audit (source, templates, docs, ledger, Git state or census), so the plans are not comparable" } : {}),
    });
  } catch (err) {
    if (err instanceof Unusable) return result(err.status, { report, message: err.message });
    // Exit 1 means "mismatch": a damaged input or a failed read is "cannot say" (2), never a crash.
    return result("invalid", { report, message: `the check could not complete: ${err?.message ?? err}` });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function countsOf(differences) {
  const paths = new Set(differences.filter((d) => d.path !== null).map((d) => `${d.dim}\0${d.path}`));
  return { differences: differences.length, files: paths.size, dimensions: new Set(differences.map((d) => d.dim)).size };
}

// ---- CLI ------------------------------------------------------------------------------------------------------------------------------------------

const show = (value) => (value !== null && typeof value === "object" ? JSON.stringify(value) : String(value));

function render(r) {
  const lines = [`verify-preview: ${r.status}`, `evidence: ${r.evidenceId}${r.report ? ` (${r.report})` : ""}`];
  if (r.dims.length > 0) lines.push(`dimensions: ${r.dims.join(", ")}`);
  if (r.message) lines.push(r.message);
  if (r.status === "match") lines.push("the fresh ordinary deep plan agrees with the saved preview");
  if (r.status === "mismatch") {
    lines.push(`${r.counts.differences} differences in ${r.counts.files} files across ${r.counts.dimensions} dimensions`);
    const shownPaths = new Set();
    const rows = [];
    for (const d of r.differences) {
      if (d.path === null) {
        rows.push(`  ${d.dim}: ${d.field}: expected ${show(d.expected)}, computed ${show(d.computed)}`);
        continue;
      }
      const key = `${d.dim}\0${d.path}`;
      if (!shownPaths.has(key) && shownPaths.size >= SHOWN) continue;
      shownPaths.add(key);
      rows.push(`  ${d.dim} ${d.path}: ${d.field}: expected ${show(d.expected)}, computed ${show(d.computed)}`);
    }
    lines.push(...rows);
    if (r.counts.files > shownPaths.size) lines.push(`  ... ${r.counts.files - shownPaths.size} more files (use --json for every difference)`);
  }
  return `${lines.join("\n")}\n`;
}

/** The CLI body; returns the exit code. */
export function main(argv, { out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  // Before the first Git call of any child or of this process: status-like reads must not refresh (rewrite) the checkout's index.
  process.env.GIT_OPTIONAL_LOCKS = "0";
  const args = parseCli(argv, { evidence: { type: "string" }, json: { type: "boolean" } });
  if (!args || args.positionals.length !== 1 || !args.values.evidence || !UUID.test(args.values.evidence)) {
    err(`${USAGE}\n`);
    return 2;
  }
  const repoRoot = path.resolve(args.positionals[0]);
  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    err(`verify-preview.mjs: not a directory: ${args.positionals[0]}\n`);
    return 2;
  }
  const home = process.env.AM_HOME || path.join(os.homedir(), ".audit-manager");
  const r = verifyPreview({ repoRoot: fs.realpathSync(repoRoot), evidenceId: args.values.evidence, home });
  if (args.values.json) out(`${JSON.stringify(r, null, 2)}\n`);
  else if (r.exit === 2 && r.status !== "stale") err(`verify-preview.mjs: ${r.message ?? r.status}\n`);
  if (!args.values.json) out(render(r));
  return r.exit;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
