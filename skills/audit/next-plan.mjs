// next-plan.mjs — the next ordinary deep audit's plan, predicted from the ledger the run just wrote (audit-observability spec §4). Built-ins only.
//
// `previewNext` reuses the production planner: it reads the committed ledger back, checks it is the bytes the run meant to write, and calls `capturePlan` (the
// `computeScope` of an ordinary run, `full: false`, tier deep) against it. It never schedules, grades or charges a file itself; limits and costs come from
// budget.mjs through the planner. Nothing here starts an agent, writes the checkout or the state directory, or reuses a state directory's cached plan.
//
// `normalizePlan` turns a plan and its facts into one comparable shape for both phases (`actual` and `next`), keyed by path rather than file id so two
// independent computations compare equal; `comparePlans` lists every difference. A preview is a snapshot at audit completion: when the checkout, the ledger
// or a template is no longer what the audit saw, its rows are discarded and only its status and reasons remain.
// Library: import { previewNext, normalizePlan, comparePlans } from "./next-plan.mjs"
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { stableJson } from "./evidence-schema.mjs";
import { gitSafe } from "./git.mjs";
import { contentVersions, readLedger, serializeLedger, templateHash } from "./ledger.mjs";
import { capturePlan, gitTreeDigest } from "./plan-facts.mjs";
import { gitStateOf, scopePathOf } from "./scope.mjs";

const BUCKETS = ["changed", "dependents", "unread", "stale", "sample", "deferred", "skipped"];
const FILE_FIELDS = ["reason", "cause", "baseline", "grep_hit", "bucket", "units"];
const ROW_TABLES = ["dimensions", "decisions", "shards", "assignments"];
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// ---- normalized plans -----------------------------------------------------------------------------------------------------------------------------

/**
 * One plan in the shape both phases share. Per dimension: `mode`, `reason` (code), `census_only`, `template_hash`, the seven sorted `buckets`, the raw scheduler
 * `shards` (numbered by position, files in shard order; null when the dimension has no schedule), `charged` units, each file's decision under `files`, and the
 * `effective` plan: the raw one, empty for a census-only dimension (`suppressed`), or `unavailable` when only an unknown tests override could decide.
 * @param {object} scope the plan's Scope (scope.json or `capturePlan`'s)
 * @param {object} facts `capturePlan`'s facts for it
 */
export function normalizePlan(scope, facts) {
  const pathOf = new Map(facts.files.map((f) => [f.file_id, f.path]));
  const dims = {};
  for (const row of [...facts.dimensions].sort((a, b) => byText(a.dim, b.dim))) {
    const planned = scope.dims[row.dim] ?? {};
    const files = {};
    let charged = 0;
    const rows = facts.decisions.filter((d) => d.dim === row.dim).map((d) => [pathOf.get(d.file_id), d]).sort(([a], [b]) => byText(a, b));
    for (const [rel, d] of rows) {
      files[rel] = { reason: d.initial_reason, cause: d.cause, baseline: d.baseline_state, grep_hit: d.grep_hit, bucket: d.bucket, units: d.budget_units };
      charged += d.budget_units ?? 0;
    }
    const shards = Array.isArray(planned.shards) ? planned.shards.map((list) => [...list]) : null;
    const buckets = Object.fromEntries(BUCKETS.map((b) => [b, [...(planned[b] ?? [])].sort()]));
    const effective = row.census_only === true ? { status: "suppressed", shards: [], charged: 0 }
      : row.census_only === null ? { status: "unavailable", shards: null, charged: null }
      : { status: "active", shards: shards && structuredClone(shards), charged };
    dims[row.dim] = { mode: row.mode, reason: row.reason, census_only: row.census_only, template_hash: row.template_hash, buckets, shards, charged, files, effective };
  }
  return { dims };
}

/**
 * Every difference between two normalized plans: `{ dim, path, field, expected, computed }` (`path` null for a dimension-level field), sorted by dimension,
 * path, field. `equal` is true when there are none.
 */
export function comparePlans(expected, computed) {
  const differences = [];
  const add = (dim, rel, field, a, b) => {
    if (stableJson(a) !== stableJson(b)) differences.push({ dim, path: rel, field, expected: a, computed: b });
  };
  const names = [...new Set([...Object.keys(expected.dims), ...Object.keys(computed.dims)])].sort();
  for (const dim of names) {
    const a = expected.dims[dim];
    const b = computed.dims[dim];
    if (!a || !b) {
      add(dim, null, "dimension", a ? "planned" : null, b ? "planned" : null);
      continue;
    }
    for (const field of ["mode", "reason", "census_only", "buckets", "charged", "shards", "effective"]) add(dim, null, field, a[field], b[field]);
    for (const rel of [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].sort()) {
      if (!a.files[rel] || !b.files[rel]) add(dim, rel, "decision", a.files[rel] ?? null, b.files[rel] ?? null);
      else for (const field of FILE_FIELDS) add(dim, rel, field, a.files[rel][field], b.files[rel][field]);
    }
  }
  return { equal: differences.length === 0, differences };
}

// ---- the preview ----------------------------------------------------------------------------------------------------------------------------------

/** True when HEAD moved from `old` to `now` in a path outside every `audits/` directory (or the move cannot be read): that is drift; the report commit is not. */
function movedOutsideAudits(repoRoot, old, now) {
  if (!old || !now) return true;
  try {
    const out = gitSafe(repoRoot, ["diff", "--name-only", "-z", "--relative", "--ignore-submodules=all", old, now, "--", "."], {
      encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean).some((rel) => !rel.split("/").slice(0, -1).includes("audits"));
  } catch {
    return true;
  }
}

const SKIPPED_DIRS = new Set([".git", "node_modules", "audits"]);

/** Sorted checkout paths outside any `audits/` directory: tracked, staged and untracked-unignored files in Git, a walk (minus .git and node_modules) outside it. */
function inventoryDigest(repoRoot, inGit) {
  let rels;
  if (inGit) {
    try {
      const out = gitSafe(repoRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], {
        encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
      });
      rels = out.split("\0").filter((rel) => rel && !rel.split("/").slice(0, -1).includes("audits"));
    } catch {
      return null;
    }
  } else {
    rels = [];
    const walk = (dir, prefix) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) {
          if (!SKIPPED_DIRS.has(e.name)) walk(path.join(dir, e.name), `${prefix}${e.name}/`);
        } else rels.push(`${prefix}${e.name}`);
      }
    };
    try {
      walk(repoRoot, "");
    } catch {
      return null;
    }
  }
  return sha256([...new Set(rels)].sort(byText).join("\n"));
}

/**
 * The checkout markers the preview re-reads around planning: Git state, the path inventory, scoped file versions, template hashes and the ledger's bytes.
 * `dimensionsMd` may be the text or a function returning it, which is then read again for each marker (a caller that re-reads the installed file).
 */
function markers(repoRoot, { census, dims, dimensionsMd, ledgerText, extraFiles = [] }) {
  const md = typeof dimensionsMd === "function" ? dimensionsMd() : dimensionsMd;
  const state = gitStateOf(repoRoot);
  const files = new Set(extraFiles);
  for (const dim of dims) for (const rel of census.scope?.[dim]?.files ?? []) files.add(rel);
  return {
    state, tree: state.inGit ? gitTreeDigest(repoRoot) : null, inventory: inventoryDigest(repoRoot, state.inGit), versions: Object.fromEntries(contentVersions(repoRoot, [...files], { git: state.inGit })),
    templates: Object.fromEntries(dims.map((dim) => [dim, templateHash(md, dim)])), ledger: ledgerText === null ? null : sha256(ledgerText),
  };
}

function readText(file) {
  try {
    return { text: fs.readFileSync(file, "utf8") };
  } catch (err) {
    return { error: err.code === "ENOENT" ? "ledger_missing" : "ledger_unreadable" };
  }
}

const unavailable = (dims, reasons) => ({
  status: "unavailable", reasons: reasons.map((r) => ({ dim: null, ...r })).sort(byReason), next_inputs: null,
  dims: Object.fromEntries(dims.map((dim) => [dim, { status: "unavailable", reason: reasons.find((r) => r.dim === dim)?.code ?? reasons.find((r) => !r.dim).code }])), files: [], plan: null,
  dimensions: [], decisions: [], shards: [], assignments: [], planned_dims: null, tests_override: null,
});
const byReason = (a, b) => byText(a.code, b.code) || byText(a.dim ?? "", b.dim ?? "");

/**
 * What the next ordinary deep audit of these dimensions would schedule, from the ledger the finished run wrote.
 * @param {object} args
 * @param {string} args.repoRoot the audited root
 * @param {object} args.scope the finished run's Scope (scope.json), the baseline for drift
 * @param {object} args.census the run's census
 * @param {{ paths: string[], status: string } | null} [args.inventory] the run's captured inventory
 * @param {object} args.after the ledger object the run meant to write
 * @param {string | (() => string)} args.dimensionsMd the installed dimensions.md, or a reader of it (re-read around planning)
 * @param {Date} args.now
 * @param {boolean | null} [args.testsOverride] the manifest's saved tests override; absent (a legacy manifest) leaves the effective tests forecast unavailable
 * @param {string[]} [args.dims] the run's selected dimensions (default: the scope's)
 * @returns {{ planned_dims: string[]|null, tests_override: boolean|null, status: "available" | "partial" | "unavailable", reasons: {code: string, dim: string|null}[], next_inputs: string|null, dims: object, files: object[],
 *   plan: object|null, dimensions: object[], decisions: object[], shards: object[], assignments: object[] }} rows are `next`-phase and use the run's file ids
 */
export function previewNext(args) {
  const saved = process.env.GIT_OPTIONAL_LOCKS;
  process.env.GIT_OPTIONAL_LOCKS = "0";
  try {
    return preview(args);
  } finally {
    if (saved === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = saved;
  }
}

function preview({ repoRoot, scope, census, inventory = null, after, dimensionsMd, now, testsOverride, dims }) {
  const wanted = [...(dims ?? Object.keys(scope.dims))];
  const readMd = () => (typeof dimensionsMd === "function" ? dimensionsMd() : dimensionsMd);
  const md = readMd();
  const scopePath = scope.scopePath ?? scopePathOf(repoRoot);
  const ledgerFile = path.join(repoRoot, "audits", "coverage.json");

  const written = readText(ledgerFile);
  if (written.error) return unavailable(wanted, [{ code: written.error }]);
  if (written.text !== serializeLedger(after)) {
    return unavailable(wanted, [{ code: readLedger(ledgerFile, { scope: scopePath }).unusable ? "ledger_unreadable" : "ledger_mismatch" }]);
  }

  // Per dimension: one the audit's own template no longer describes cannot be previewed, and one the run never planned has nothing to compare.
  const usable = [];
  const marked = new Map();
  for (const dim of wanted) {
    if (!scope.dims[dim] || scope.tpl?.[dim] === undefined) marked.set(dim, "dimension_missing");
    else if (templateHash(md, dim) !== scope.tpl[dim]) marked.set(dim, "template_mismatch");
    else usable.push(dim);
  }

  const before = markers(repoRoot, { census, dims: usable, dimensionsMd: readMd, ledgerText: written.text, extraFiles: Object.keys(scope.versions ?? {}) });
  const drift = [];
  if (before.state.inGit !== scope.git) drift.push("git_mode_changed");
  else if (before.state.inGit && before.state.head !== scope.commit && movedOutsideAudits(repoRoot, scope.commit, before.state.head)) drift.push("head_moved");
  if (before.state.dirty !== scope.dirty) drift.push("dirty_changed");
  if (Object.entries(scope.versions ?? {}).some(([rel, v]) => before.versions[rel] !== v)) drift.push("content_changed");
  if (drift.length > 0) return unavailable(wanted, drift.map((code) => ({ code })));
  if (usable.length === 0) return unavailable(wanted, [...marked].map(([dim, code]) => ({ code, dim })));

  const ledgerResult = readLedger(ledgerFile, { scope: scopePath });
  const captured = capturePlan({
    repoRoot, census, ledgerResult, tier: "deep", dims: usable, full: false, dimensionsMd: md, now, inventory, testsOverride,
  });
  const text = readText(ledgerFile).text ?? null;
  const post = markers(repoRoot, { census, dims: usable, dimensionsMd: readMd, ledgerText: text, extraFiles: Object.keys(scope.versions ?? {}) });
  if (stableJson(before) !== stableJson(post)) return unavailable(wanted, [{ code: "drift_during_planning" }]);

  const { facts } = captured;
  // A dimension the census cannot scope is unavailable on its own; its rows go, the others stay.
  for (const row of facts.dimensions) if (row.reason === "census_unavailable") marked.set(row.dim, "dimension_missing");
  const keep = (row) => !marked.has(row.dim);
  const rows = {
    dimensions: facts.dimensions.filter(keep), decisions: facts.decisions.filter(keep), shards: facts.shards.filter(keep), assignments: facts.assignments.filter(keep),
  };
  if (facts.dimensions.every((row) => marked.has(row.dim))) {
    return unavailable(wanted, wanted.filter((dim) => marked.has(dim)).map((dim) => ({ code: marked.get(dim), dim })));
  }
  const dimStatus = {};
  const reasons = [];
  for (const dim of wanted) {
    const code = marked.get(dim) ?? (facts.dimensions.find((r) => r.dim === dim)?.census_only === null ? "tests_override_unknown" : null);
    dimStatus[dim] = { status: !code ? "available" : marked.has(dim) ? "unavailable" : "partial", reason: code };
    if (code) reasons.push({ code, dim });
  }
  const planned = { ...facts, ...rows };
  const out = {
    status: Object.values(dimStatus).every((d) => d.status === "available") ? "available" : "partial", reasons: reasons.sort(byReason),
    next_inputs: facts.actual_inputs, dims: dimStatus, files: facts.files.map(({ file_id, path: rel }) => ({ file_id, path: rel })),
    plan: normalizePlan(captured.scope, planned),
    // The planning parameters the fingerprint covers, exactly as passed: the dimensions planned (census-unscoped ones included, never-planned ones not) and
    // the raw tests override (null: unknown). verify-preview.mjs replays these rather than inferring them from the rows.
    planned_dims: [...usable].sort(), tests_override: typeof testsOverride === "boolean" ? testsOverride : null,
  };
  for (const table of ROW_TABLES) out[table] = rows[table].map((row) => ({ ...row, phase: "next" }));
  return out;
}
