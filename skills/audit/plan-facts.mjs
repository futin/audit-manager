// plan-facts.mjs — what a run planned and what it dispatched, as database-shaped facts (audit-observability spec §3.1, §3.4, §4). Built-ins only.
//
// `capturePlan` is the production `computeScope` with its two observers attached: the scope it returns is the one an uninstrumented call returns, and the
// facts are only what the observers saw. Nothing here picks, orders or charges a file; limits and costs come from budget.mjs.
//
// Private state files: `plan.json` (the frozen plan, written before scope.json, which is the commit marker), `dispatch-facts.json` (what dispatch.mjs wrote,
// kept or could not write; dispatch-facts.mjs, re-exported here) and `evidence-id.txt` (the run's one identity, state-owner.mjs).
// Library: import { capturePlan, planningDigest, saveDispatch, … } from "./plan-facts.mjs"
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import {
  BACKFILL_RESERVE_LINES, CEILING_LINES, DOCS_BYTES_PER_LINE, MAX_SHARDS, SAMPLE_FRACTION, SHARD_TARGET_LINES,
} from "./budget.mjs";
import { DEPENDENTS_DIMENSIONS, GREP_DIMENSIONS, QUICK_TIER, isScriptDim } from "./dimensions.mjs";
import { stableJson } from "./evidence-schema.mjs";
import { gitSafe } from "./git.mjs";
import { serializeLedger } from "./ledger.mjs";
import { computeScope, scopePathOf } from "./scope-plan.mjs";
import { evidenceIdOf } from "./state-owner.mjs";

export { evidenceIdOf };
export { dispatchDigest, dispatchEntry, dispatchStates, listIdentity, loadDispatch, saveDispatch } from "./dispatch-facts.mjs";

export const PLAN_FILE = "plan.json";
const PLAN_VERSION = 1;

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The scheduler's limits as budget.mjs defines them, the only copy of the numbers a run's facts and planning digest carry, plus the dimensions that have a
 * `dependents` bucket and those with the grep rule: a next-run preview saved under other rules is then stale, not a mismatch.
 */
export function budgetPolicy() {
  return {
    shardTargetLines: SHARD_TARGET_LINES, maxShards: MAX_SHARDS, ceilingLines: CEILING_LINES, backfillReserveLines: BACKFILL_RESERVE_LINES,
    sampleFraction: SAMPLE_FRACTION, docsBytesPerLine: DOCS_BYTES_PER_LINE, dependentsDimensions: DEPENDENTS_DIMENSIONS, grepDimensions: GREP_DIMENSIONS,
  };
}

/**
 * Whether `dim` is filed without an auditor (SKILL.md step 2): a script dimension always, and the tests dimension with no runner, no test file and no user
 * override. true / false, or null when only the unknown override decides (a legacy manifest). Every other dimension is never census-only.
 * @param {object} census
 * @param {string} dim
 * @param {boolean | null | undefined} testsOverride true: the user named `tests`; false: it runs unnamed; null/undefined: unknown
 */
export function censusOnlyOf(census, dim, testsOverride) {
  if (isScriptDim(dim)) return true;
  if (dim !== "tests") return false;
  const tests = census?.tests;
  if (!tests || census.errors?.tests !== undefined) return false;
  const empty = (tests.runners ?? []).length === 0 && tests.testFileCount === 0;
  if (!empty) return false;
  return typeof testsOverride === "boolean" ? !testsOverride : null;
}

/** Digest of the HEAD tree of the repo's paths outside any `audits/` directory, as `computeScope` excludes them; null outside git or before a commit. */
export function gitTreeDigest(repoRoot) {
  try {
    const out = gitSafe(repoRoot, ["ls-tree", "-r", "-z", "HEAD"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const rows = out.split("\0").filter((row) => row && !row.slice(row.indexOf("\t") + 1).split("/").slice(0, -1).includes("audits"));
    return sha256(rows.join("\n"));
  } catch {
    return null;
  }
}

const LEDGER_CODES = { "merge-conflict markers": "merge_conflict", "invalid JSON": "invalid_json", "scope differs": "scope_differs" };
function ledgerStatusOf(result) {
  if (result.missing) return "missing";
  if (result.unusable) return LEDGER_CODES[result.unusable] ?? "unknown_schema";
  return "ok";
}

function reasonCode(reason) {
  if (reason === undefined || reason === null) return null;
  if (reason === "requested") return "full_requested";
  if (reason === "no coverage ledger") return "no_ledger";
  if (reason === "coverage ledger scope differs") return "ledger_scope_differs";
  if (reason.startsWith("coverage ledger unreadable")) return "ledger_unreadable";
  if (reason === QUICK_TIER) return "quick_tier";
  if (reason === "script-filed") return "script_filed";
  if (reason.startsWith("census unavailable")) return "census_unavailable";
  return "other";
}

/**
 * The planning inputs of spec §4, as plain data both phases build the same way: what `computeScope` read, minus volatile timestamps, the run label and
 * output names. `scopeLists` is `{ dim: { files, hits } | null }` (null: the dimension's census scope is unavailable), `docs` the planned docs' freshness.
 */
export function planningInputs({
  tier, full, dims, testsOverride, censusOnly, scopeLists, docs, versions, lines, templates, git, ledger, baseline, policy = budgetPolicy(),
}) {
  return {
    tier, full: Boolean(full), dims: [...dims], testsOverride: testsOverride ?? null, censusOnly, scopeLists, docs, versions, lines, templates, git, ledger,
    baseline, policy,
  };
}

/**
 * SHA-256 of the canonical projection of `planningInputs`. Arrays are sorted only where order cannot change a pick: the dimension set, each dimension's
 * file and hit lists and the docs. Object keys are sorted at every depth.
 */
export function planningDigest(inputs) {
  const sorted = (list) => [...(list ?? [])].sort();
  const scopeLists = {};
  for (const [dim, lists] of Object.entries(inputs.scopeLists ?? {})) scopeLists[dim] = lists ? { files: sorted(lists.files), hits: sorted(lists.hits) } : null;
  const docs = [...(inputs.docs ?? [])].sort((a, b) => byPath(a.path, b.path));
  return sha256(stableJson({ ...inputs, dims: sorted(inputs.dims), scopeLists, docs }));
}

/**
 * Production scope calculation with the observers attached.
 * @param {object} args computeScope's arguments plus `inventory` (`{ paths, status }` from census.mjs, or absent) and `testsOverride`
 * @returns {{ scope: object, facts: object }} scope is identical to `computeScope(args)`; facts hold the `actual`-phase rows
 */
export function capturePlan({ inventory = null, testsOverride, ...args }) {
  const decisions = [];
  const measured = new Map();
  const scope = computeScope({ ...args, onDecision: (row) => decisions.push(row), onFile: (row) => measured.set(row.path, row) });
  const { repoRoot, census, ledgerResult, tier, dims, full } = args;

  const decided = new Set(decisions.map((d) => d.path));
  const paths = new Set([...measured.keys(), ...decided]);
  const inventoryStatus = inventory?.status ?? "unavailable";
  for (const rel of inventory?.paths ?? []) paths.add(rel);
  const fileId = new Map([...paths].sort(byPath).map((rel, i) => [rel, i + 1]));
  const files = [...fileId].map(([rel, id]) => {
    const m = measured.get(rel);
    const scoped = m !== undefined;
    return {
      file_id: id, path: rel, version: scope.versions[rel] ?? null, byte_sha256: m?.sha256 ?? null, lines: m?.lines ?? null,
      inventory_state: m?.missing ? "missing" : scoped || decided.has(rel) ? "scoped" : "outside",
      version_state: m?.missing ? "missing" : scoped ? "measured" : "unmeasured",
    };
  });

  const dimensions = [];
  const shards = [];
  const assignments = [];
  const censusOnly = {};
  const scopeLists = {};
  for (const dim of dims) {
    const planned = scope.dims[dim];
    censusOnly[dim] = censusOnlyOf(census, dim, testsOverride);
    const listed = census.scope?.[dim];
    scopeLists[dim] = listed && !planned.reason?.startsWith("census unavailable") ? { files: listed.files, hits: listed.hits ?? [] } : null;
    const scheduled = Array.isArray(planned.shards);
    dimensions.push({
      phase: "actual", dim, mode: planned.mode, reason: reasonCode(planned.reason), template_hash: scope.tpl[dim] ?? null, dispatch_state: null,
      target_lines: scheduled ? SHARD_TARGET_LINES : null, max_shards: scheduled ? MAX_SHARDS : null, sample_fraction: scheduled ? SAMPLE_FRACTION : null,
      reserve_lines: scheduled ? BACKFILL_RESERVE_LINES : null, tests_override: dim === "tests" ? testsOverride ?? null : null, census_only: censusOnly[dim],
    });
    (planned.shards ?? []).forEach((list, i) => {
      shards.push({ phase: "actual", dim, k: i + 1, dispatch_hash: null, dispatch_bytes: null, status: "planned" });
      list.forEach((rel, j) => assignments.push({ phase: "actual", dim, k: i + 1, file_id: fileId.get(rel), position: j + 1 }));
    });
  }

  const decisionRows = decisions.map((d) => ({
    phase: "actual", dim: d.dim, file_id: fileId.get(d.path), initial_reason: d.reason, bucket: d.bucket, cause: d.cause, baseline_state: d.baseline,
    grep_hit: d.grepHit, budget_units: d.units, prior_kind: d.prior?.kind ?? null, prior_run: d.prior?.run ?? null, prior_version: d.prior?.version ?? null,
    prior_tier: d.prior?.tier ?? null, prior_tpl: d.prior?.tpl ?? null,
  }));
  const baseline = {};
  for (const d of decisions) if (d.baseline && d.prior?.run) baseline[d.prior.run] = d.baseline;

  const ledgerStatus = ledgerStatusOf(ledgerResult);
  const inputs = planningInputs({
    tier, full, dims, testsOverride, censusOnly, scopeLists, versions: scope.versions, lines: scope.lines, templates: scope.tpl, baseline,
    docs: (census.docs?.docs ?? []).map((d) => ({ path: d.path, sync: d.sync?.state ?? null, overBudget: d.overBudget === true })),
    git: { inGit: scope.git, dirty: scope.dirty, tree: scope.git ? gitTreeDigest(repoRoot) : null },
    ledger: { status: ledgerStatus, digest: ledgerResult.ledger ? sha256(serializeLedger(ledgerResult.ledger)) : null },
  });
  const actualInputs = planningDigest(inputs);

  return {
    scope,
    facts: {
      run: {
        scope: scopePathOf(repoRoot), run_id: scope.runId, commit_sha: scope.commit, dirty: scope.dirty, git_mode: scope.git ? "git" : "snapshot",
        captured_at: args.now.toISOString(), ledger_status: ledgerStatus, inventory_status: inventoryStatus, actual_inputs: actualInputs,
      },
      files, dimensions, decisions: decisionRows, shards, assignments, actual_inputs: actualInputs,
    },
  };
}

// ---- private state --------------------------------------------------------------------------------------------------------------------------------

/** Saves `$STATE/plan.json` for the run's evidence id, whole or not at all. Written before scope.json, so a crash between them leaves a plan to replace. */
export function writePlan(state, { scopePath, facts }) {
  writeAtomic(path.join(state, PLAN_FILE), `${JSON.stringify({ version: PLAN_VERSION, e: evidenceIdOf(state), scopePath, facts })}\n`, {
    mode: 0o600, dirMode: 0o700,
  });
}

/** The saved plan, or null when absent, unreadable, of another version or written for another evidence id (a stale file never joins this run). */
export function readPlan(state) {
  try {
    const plan = JSON.parse(fs.readFileSync(path.join(state, PLAN_FILE), "utf8"));
    const id = fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
    return plan?.version === PLAN_VERSION && plan.e === id ? plan : null;
  } catch {
    return null;
  }
}
