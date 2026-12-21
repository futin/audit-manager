// evidence-batch.mjs — joins one finished deep run's private evidence into the Batch its `run-<evidenceId>` package carries (audit-observability spec
// §3.3 step 4, §3.4): the frozen plan (plan.json), what dispatch.mjs actually did (dispatch-facts.json), every captured agent attempt (attempts/), the
// ledger entries record.mjs credited and the ledger it meant to write, the finalization-time version check and, once known, the ledger outcome and the
// next-plan preview. Reads private state only; writes nothing. Paths stay relative, intervals 1-based inclusive; a missing fact is null plus an issue.
//
// Library: import { assembleBatch, baseBatch, withOutcome, versionCheck } from "./evidence-batch.mjs"

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { loadAttempts, missingEvidence } from "./attempt.mjs";
import { SHARD_TARGET_LINES } from "./budget.mjs";
import { GREP_DIMENSIONS } from "./dimensions.mjs";
import { dispatchStates, loadDispatch } from "./dispatch-facts.mjs";
import { stableJson } from "./evidence-schema.mjs";
import { isValid } from "./ledger.mjs";
import { readPlan } from "./plan-facts.mjs";
import { READ_THRESHOLD, coveredFraction } from "./reads.mjs";

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Finalization-time check of every file the plan measured: its raw bytes are hashed again and their length compared with scope time. `confirmed` when
 * both match; `uncertain` with `version_changed` (other bytes) or `version_missing` (gone or unreadable). Files the plan never measured are left out.
 * @param {string} repoRoot
 * @param {{ path: string, byte_sha256: string | null, version_state: string }[]} files the plan's file rows
 * @param {{ bytes?: Record<string, number> }} scope
 * @returns {Record<string, { state: "confirmed" | "uncertain", code: "version_changed" | "version_missing" | null }>}
 */
export function versionCheck(repoRoot, files, scope) {
  const out = {};
  for (const f of files) {
    if (f.version_state !== "measured" || !f.byte_sha256) continue;
    let buf;
    try {
      buf = fs.readFileSync(path.join(repoRoot, ...f.path.split("/")));
    } catch {
      out[f.path] = { state: "uncertain", code: "version_missing" };
      continue;
    }
    const length = scope.bytes?.[f.path];
    const same = sha256(buf) === f.byte_sha256 && (typeof length !== "number" || length === buf.length);
    out[f.path] = same ? { state: "confirmed", code: null } : { state: "uncertain", code: "version_changed" };
  }
  return out;
}

/** The plan's facts, or (older state without a plan) a minimal run and file set from scope.json with a `plan_missing` gap. */
function planFacts(state, scope) {
  const plan = readPlan(state);
  if (plan) return { facts: plan.facts, gap: null };
  const files = Object.keys(scope.versions ?? {}).sort(byText).map((rel, i) => ({
    file_id: i + 1, path: rel, version: scope.versions[rel] ?? null, byte_sha256: null, lines: scope.lines?.[rel] ?? null, inventory_state: "scoped",
    version_state: "unmeasured",
  }));
  const run = {
    scope: scope.scopePath ?? ".", run_id: scope.runId, commit_sha: scope.commit ?? null, dirty: typeof scope.dirty === "boolean" ? scope.dirty : null,
    git_mode: scope.git === false ? "snapshot" : scope.git === true ? "git" : null, captured_at: null, ledger_status: null, inventory_status: null,
    actual_inputs: null,
  };
  return { facts: { run, files, dimensions: [], decisions: [], shards: [], assignments: [] }, gap: "plan_missing" };
}

/** The dispatch key of shard k of `dim` among the dispatch records, or null. */
function dispatchOf(dispatch, dim, k) {
  for (const [name, d] of Object.entries(dispatch?.dispatches ?? {})) if (d.dim === dim && (d.k ?? 1) === k) return { key: name.replace(/^dispatch-/, "").replace(/\.md$/, ""), ...d };
  return null;
}

/**
 * Why a decision's file earned no `read` credit, or null when it did (or the dimension keeps no ledger). Mirrors buildEntries' rules, so the reason is
 * the ledger's own: deferred, the version changed mid-run, the shard never reported, no spans for the dimension, a kept prior read, a grep non-hit or a
 * file too large to reach the threshold listed instead, or below threshold.
 */
function exceptionOf({ d, rel, kind, spans, uncertain, reported, shardOf, prior, scope, tier }) {
  if (kind === "read") return null;
  if ((d.deferred ?? []).includes(rel)) return "deferred";
  if (uncertain) return "version_changed";
  if (!spans) return "no_spans";
  const k = shardOf(rel);
  if (reported && k !== null && !reported.has(k - 1)) return "shard_unreported";
  if (kind === "listed") {
    if (GREP_DIMENSIONS.includes(d.dim) && !(d.hits ?? []).includes(rel)) return "grep_non_hit";
    if ((scope.lines?.[rel] ?? 0) > 2 * SHARD_TARGET_LINES) return "huge_file";
    return "below_threshold";
  }
  if (prior?.kind === "read" && isValid(prior, { v: scope.versions?.[rel], tpl: scope.tpl?.[d.dim], tier })) return "prior_read_kept";
  return "below_threshold";
}

/**
 * The run's Batch without its ledger outcome and preview: every fact frozen at finalization, before the ledger is replaced. `withOutcome` completes it.
 * @param {object} a
 * @param {string} a.state the run's private state directory
 * @param {string} a.repoRoot the audited root
 * @param {object} a.scope scope.json
 * @param {object | null} a.prior the ledger before this run
 * @param {object} a.entries buildEntries' credited entries
 * @param {object} a.after the ledger the run means to write
 * @param {object} a.stats coverage stats of the real finalization
 * @param {Map<string, Map<string, object>>} [a.spansByDim] the accepted spans behind the ledger (record.mjs loadSpans)
 * @param {Map<string, Set<number>>} [a.reportedShards] reporting shards (0-based) per dimension, as buildEntries sees them
 * @param {object | null} [a.dryRunStats] coverage-stats.json as `record.mjs --dry-run` left it, or null when absent
 * @param {Record<string, object>} [a.versions] versionCheck's result; computed now when absent
 * @param {string | null} [a.attemptDigest]
 * @returns {object} a Batch (validateBatch's input), runs[0] carrying `ledger_status: null`
 */
export function baseBatch({ state, repoRoot, scope, prior, entries, after, stats, spansByDim, reportedShards, dryRunStats = null, versions, attemptDigest = null }) {
  const e = fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
  const { facts, gap } = planFacts(state, scope);
  const tier = Object.values(scope.dims).some((d) => d.reason === "quick tier") ? "quick" : "deep";
  const checked = versions ?? versionCheck(repoRoot, facts.files, scope);
  const issues = [];
  const issue = (row) => issues.push({ phase: null, dim: null, k: null, file_id: null, agent_id: null, count: null, ...row });
  if (gap) issue({ code: gap });

  const files = facts.files.map((f) => {
    const c = checked[f.path];
    if (!c) return { ...f };
    if (c.code) issue({ code: c.code, file_id: f.file_id });
    return { ...f, version_state: c.state };
  });
  const pathOf = new Map(files.map((f) => [f.file_id, f.path]));

  const dispatch = loadDispatch(state);
  const attempts = loadAttempts(state).sort((x, y) => byText(x.agent.agent_id, y.agent.agent_id));
  const states = dispatch ? dispatchStates(dispatch) : {};
  for (const i of dispatch?.issues ?? []) issue({ code: i.code, phase: "actual", dim: i.dim ?? null, k: i.k ?? null });
  for (const g of missingEvidence(state)) issue({ code: g.code, phase: g.dim ? "actual" : null, dim: g.dim, k: g.k });

  const dimensions = facts.dimensions.map((row) => ({ ...row, dispatch_state: dispatch ? states[row.dim] ?? null : null }));
  const accepted = new Set(attempts.filter((a) => a.agent.role === "auditor" && a.agent.accepted && a.agent.status === "captured").map((a) => a.dispatchKey));
  const shards = facts.shards.map((row) => {
    const d = dispatchOf(dispatch, row.dim, row.k);
    if (!d) return { ...row };
    return { ...row, dispatch_hash: d.dispatch_hash ?? null, dispatch_bytes: d.dispatch_bytes ?? null, status: accepted.has(d.key) ? "reported" : "dispatched" };
  });

  // The ledger join: what the accepted spans earn, what buildEntries credited, what the ledger the run writes holds.
  const shardIndex = new Map();
  for (const a of facts.assignments) shardIndex.set(`${a.dim}\0${pathOf.get(a.file_id)}`, a.k);
  const decisions = facts.decisions.map((row) => {
    const rel = pathOf.get(row.file_id);
    const d = { ...scope.dims[row.dim], dim: row.dim };
    if (!scope.dims[row.dim]?.ledger) return { ...row, resulting_kind: null, resulting_run: null, ledger_lines: null, expected_disposition: null, exception_code: "ledger_off" };
    const spans = spansByDim?.get(row.dim);
    const entry = spans?.get(rel);
    const lines = scope.lines?.[rel] ?? 0;
    const ledgerLines = entry ? Math.round(coveredFraction(entry, lines) * lines) : 0;
    const credited = entries?.[rel]?.[row.dim] ?? null;
    const written = after?.entries?.[rel]?.[row.dim] ?? null;
    const priorEntry = prior?.entries?.[rel]?.[row.dim] ?? null;
    const expected = credited ? credited.kind : written ? "retained" : "absent";
    const mismatch = credited
      ? !written || written.kind !== credited.kind || written.run !== scope.runId
      : written !== null && (written.run === scope.runId || stableJson(written) !== stableJson(priorEntry));
    if (mismatch) issue({ code: "ledger_outcome_mismatch", phase: "actual", dim: row.dim, file_id: row.file_id });
    const exception = exceptionOf({
      d, rel, kind: credited?.kind ?? null, spans, uncertain: checked[rel]?.state === "uncertain", reported: reportedShards?.get(row.dim),
      shardOf: (p) => shardIndex.get(`${row.dim}\0${p}`) ?? null, prior: priorEntry, scope, tier,
    });
    return { ...row, resulting_kind: written?.kind ?? null, resulting_run: written?.run ?? null, ledger_lines: ledgerLines, expected_disposition: expected, exception_code: exception };
  });
  // A decision credited as read must have earned it from its spans; the reverse (enough lines, no read credit) is fine only with an exception.
  for (const row of decisions) {
    if (row.expected_disposition !== "read") continue;
    const entry = spansByDim?.get(row.dim)?.get(pathOf.get(row.file_id));
    if (!entry || coveredFraction(entry, scope.lines?.[pathOf.get(row.file_id)] ?? 0) < READ_THRESHOLD) {
      issue({ code: "ledger_credit_unsupported", phase: "actual", dim: row.dim, file_id: row.file_id });
    }
  }

  // Dry-run statistics against the real finalization's, per dimension.
  if (dryRunStats === null) issue({ code: "dry_run_stats_missing" });
  else {
    for (const dim of [...new Set([...Object.keys(stats), ...Object.keys(dryRunStats)])].sort(byText)) {
      if (stableJson(stats[dim] ?? null) !== stableJson(dryRunStats[dim] ?? null)) issue({ code: "dry_run_stats_changed", dim });
    }
  }

  const agents = [];
  const events = [];
  const eventFiles = [];
  const spanRows = [];
  for (const a of attempts) {
    agents.push({ ...a.agent });
    events.push(...a.events);
    eventFiles.push(...a.event_files);
    spanRows.push(...a.spans);
    for (const i of a.issues) issue({ ...i, phase: i.dim ? "actual" : null });
  }

  const run = {
    ...facts.run, e, scope: scope.scopePath ?? facts.run.scope ?? ".", run_id: scope.runId ?? facts.run.run_id, ledger_status: null, ledger_digest: null,
    preview_status: null, next_inputs: null, attempt_digest: attemptDigest,
    input_digest: sha256(stableJson({ prior: prior ?? null, entries: entries ?? {}, stats: stats ?? {}, versions: checked })),
    policy_version: null, parent_session: null, surface: null,
  };
  return {
    runs: [run], files, dimensions, decisions, shards, assignments: facts.assignments.map((r) => ({ ...r })), agents, events, event_files: eventFiles, spans: spanRows,
    issues: issues.map((r, i) => ({ ...r, ordinal: i + 1 })),
  };
}

/**
 * The finished Batch: `base` with the ledger outcome and the frozen preview. A preview's `next` rows are re-keyed onto the run's file ids by path (a path
 * the run never captured gets a new id); an unavailable preview adds its reasons as `next`-phase issues. With no preview, `run.preview_status` is the given `previewStatus` (default
 * `withheld`: the ledger failed or conflicts; `skipped`: no ledger kept; `stale`: the checkout changed) and every one of them but `failed` (which adds
 * `preview_failed`) adds the same `preview_withheld` issue; only `run.preview_status` tells them apart.
 * @param {object} base baseBatch's result
 * @param {{ ledgerStatus: string, ledgerDigest: string | null, preview: object | null, previewStatus?: string }} outcome
 */
export function withOutcome(base, { ledgerStatus, ledgerDigest, preview, previewStatus }) {
  const batch = structuredClone(base);
  const run = batch.runs[0];
  run.ledger_status = ledgerStatus;
  run.ledger_digest = ledgerDigest ?? null;
  const issues = batch.issues;
  const add = (row) => issues.push({ phase: null, dim: null, k: null, file_id: null, agent_id: null, count: null, ...row, ordinal: issues.length + 1 });
  if (!preview) {
    run.preview_status = previewStatus ?? "withheld";
    add({ code: run.preview_status === "failed" ? "preview_failed" : "preview_withheld", phase: "next" });
    return batch;
  }
  run.preview_status = preview.status;
  run.next_inputs = preview.next_inputs ?? null;
  for (const r of preview.reasons ?? []) add({ code: r.code, phase: "next", dim: r.dim ?? null });
  const idOf = new Map(batch.files.map((f) => [f.path, f.file_id]));
  let next = batch.files.reduce((n, f) => Math.max(n, f.file_id), 0);
  const remap = new Map();
  for (const f of preview.files ?? []) {
    if (!idOf.has(f.path)) {
      idOf.set(f.path, ++next);
      batch.files.push({ file_id: next, path: f.path, version: null, byte_sha256: null, lines: null, inventory_state: "outside", version_state: "unmeasured" });
    }
    remap.set(f.file_id, idOf.get(f.path));
  }
  // A preview row naming a file the preview does not list cannot be placed: its id may belong to another path among this run's files, so it is dropped
  // with an issue rather than attached by number.
  const keyed = (rows) => {
    const out = [];
    for (const row of rows ?? []) {
      if (row.file_id === undefined || row.file_id === null) out.push({ ...row, phase: "next" });
      else if (remap.has(row.file_id)) out.push({ ...row, phase: "next", file_id: remap.get(row.file_id) });
      else add({ code: "preview_row_unmapped", phase: "next", dim: row.dim ?? null });
    }
    return out;
  };
  batch.dimensions.push(...keyed(preview.dimensions));
  batch.decisions.push(...keyed(preview.decisions));
  batch.shards.push(...keyed(preview.shards));
  batch.assignments.push(...keyed(preview.assignments));
  return batch;
}

/**
 * The complete Batch of one finished deep run in one call: `baseBatch` then `withOutcome`. `ledgerStatus` is the ledger outcome (`written`, `skipped`,
 * `failed` or `conflict`); `preview` the frozen next-plan preview, or null.
 */
export function assembleBatch({ ledgerStatus, ledgerDigest = null, preview = null, previewStatus, ...args }) {
  return withOutcome(baseBatch(args), { ledgerStatus, ledgerDigest, preview, previewStatus });
}
