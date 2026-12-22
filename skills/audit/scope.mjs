#!/usr/bin/env node
// Splits each dimension's deep scope into seven buckets against the coverage ledger and the read budget.
// CLI: node scope.mjs <repo> --state <dir> --tier <quick|deep> --dims <a,b> [--full]  →  writes <dir>/scope.json once per run.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS, GREP_DIMENSIONS, isScriptDim } from "./dimensions.mjs";
import { gitSafe } from "./git.mjs";
import { contentVersions, isValid, makeRunId, readLedger, templateHash } from "./ledger.mjs";
import { countLines } from "./lines.mjs";
import { capturePlan, evidenceIdOf, writePlan } from "./plan-facts.mjs";
import { extractRelativeSpecifiers, isSourceFile, resolveRelativeImport, sourceStem, testStem } from "./source-paths.mjs";
import { isTestFile } from "./test-paths.mjs";
import { cleanTarget, linkTargets, resolveLinkTarget } from "../docs-sync/tools/md-links.mjs";

import { fileCost, pickReadSet } from "./budget.mjs";
export { buildShards, MAX_SHARDS, SAMPLE_FRACTION } from "./budget.mjs";

// Census error key → the dimensions whose scope it makes unavailable (spec D4). `walk` and `inventory` take everything.
const ERROR_DIMS = {
  walk: DIMENSIONS, inventory: DIMENSIONS, boundary: ["fe-be"], db: ["db", "runtime"], meta: ["runtime"], tests: ["tests"], docs: ["docs"],
  security: ["security"], deadCode: [],
};
const MARKDOWN_RE = /\.(md|markdown)$/i;
const BACKTICK_RE = /`([^`\n]+)`/g;

// status and diff check each submodule for a dirty work tree by running a child git inside it, which reads the submodule's own config
// (.git/modules/<name>/config): a filter driver defined only there is one gitSafe never saw, so that child would run it. `dirty` skips the work-tree
// check but still reports a moved submodule pointer, and as a command-line flag it beats any `submodule.<name>.ignore` or `diff.ignoreSubmodules` the
// checkout sets. The census never lists a submodule's files, so its uncommitted edits were never the audit's to see.
const SUBMODULES_DIRTY = "--ignore-submodules=dirty";

function git(repoRoot, args, opts = {}) {
  return gitSafe(repoRoot, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], ...opts });
}
function gitOrNull(repoRoot, args) {
  try {
    return git(repoRoot, args);
  } catch {
    return null;
  }
}

/** Ledger-order for the sample: grep non-hits with listed coverage first, then oldest coverage date, then path. `entryOf(rel)` gives the file's entry. */
export function sampleOrder(rels, entryOf) {
  const rank = (rel) => (entryOf(rel)?.kind === "listed" ? 0 : 1);
  return [...rels].sort((a, b) => rank(a) - rank(b) || String(entryOf(a)?.date ?? "").localeCompare(String(entryOf(b)?.date ?? "")) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Dimension → the census error that makes its scope unavailable, or null. */
function unavailableDims(census) {
  const out = new Set();
  if (!census || !census.scope) return new Set(DIMENSIONS);
  for (const key of Object.keys(census.errors ?? {})) for (const dim of ERROR_DIMS[key] ?? []) out.add(dim);
  for (const dim of DIMENSIONS) if (!census.scope[dim]) out.add(dim);
  return out;
}

function emptyDim(mode, reason, ledger, hits) {
  return { mode, reason, ledger, hits, changed: [], dependents: [], sample: [], skipped: [], shards: null, sampleOldest: null };
}

/**
 * Candidate repo-relative paths a markdown doc at `docRel` names: link targets (`linkTargets`, shared with the census) and path-shaped backtick spans,
 * cleaned by the same rules (`cleanTarget`).
 * A leading `/` names the repo root; any other target is read both repo-relative and doc-relative.
 */
function docReferences(docRel, content) {
  const targets = linkTargets(content);
  for (const m of content.matchAll(BACKTICK_RE)) {
    const target = cleanTarget(m[1]);
    if (target !== null) targets.push(target);
  }
  const out = new Set();
  for (const target of targets) {
    if (!/[./]/.test(target)) continue;
    const resolved = resolveLinkTarget(docRel, target);
    const candidates = target.startsWith("/") ? [resolved] : [path.posix.normalize(target), resolved];
    for (const norm of candidates) {
      if (norm && !norm.startsWith("../") && norm !== "." && norm !== "..") out.add(norm);
    }
  }
  return out;
}

/** Per-file dependency edges, read once: relative import specifiers, the test/source pairing stem, and a doc's named paths. */
function makeEdgeReader(repoRoot) {
  const cache = new Map();
  return (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    let content = "";
    try {
      content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    } catch {
      // unreadable: no edges
    }
    const isDoc = MARKDOWN_RE.test(rel);
    const edges = {
      specifiers: isDoc ? [] : extractRelativeSpecifiers(content),
      testOf: testStem(rel),
      sourceOf: isSourceFile(rel) ? sourceStem(rel) : null,
      docRefs: isDoc ? docReferences(rel, content) : new Set(),
    };
    cache.set(rel, edges);
    return edges;
  };
}

/**
 * A target set indexed for `pointsInto`, built once per set: `set` the paths; `bySourceStem` source stem → the non-test targets with it; `byTestStem`
 * test stem → the targets with it.
 */
function targetIndex(targets) {
  const bySourceStem = new Map();
  const byTestStem = new Map();
  const push = (map, key, rel) => {
    if (key === null) return;
    const list = map.get(key);
    if (list) list.push(rel);
    else map.set(key, [rel]);
  };
  for (const rel of targets) {
    if (!isTestFile(rel)) push(bySourceStem, sourceStem(rel), rel);
    push(byTestStem, testStem(rel), rel);
  }
  return { set: targets, bySourceStem, byTestStem };
}

/** True when any of `rel`'s edges points at a path in `index` (`targetIndex`); imports resolve against `fileSet` (which includes the targets). */
function pointsInto(rel, edges, index, fileSet) {
  for (const spec of edges.specifiers) {
    const resolved = resolveRelativeImport(rel, spec, fileSet);
    if (resolved !== null && index.set.has(resolved)) return true;
  }
  const other = (list) => list !== undefined && list.some((target) => target !== rel);
  if (edges.testOf !== null && other(index.bySourceStem.get(edges.testOf))) return true;
  if (edges.sourceOf !== null && other(index.byTestStem.get(edges.sourceOf))) return true;
  for (const ref of edges.docRefs) if (index.set.has(ref)) return true;
  return false;
}

/** Paths changed between `commit` and the working tree (`--relative` to repoRoot): both sides of renames, deletions, and untracked files. */
function makeGitDiffer(repoRoot) {
  const cache = new Map();
  let untracked = null;
  return (commit) => {
    if (cache.has(commit)) return cache.get(commit);
    let result = null;
    if (gitOrNull(repoRoot, ["cat-file", "-e", `${commit}^{commit}`]) !== null) {
      // --ignore-submodules=dirty: see SUBMODULES_DIRTY above.
      const out = gitOrNull(repoRoot, ["diff", "--name-status", "-M", "-z", "--relative", SUBMODULES_DIRTY, commit]);
      if (out !== null) {
        const parts = out.split("\0").filter((p) => p.length > 0);
        result = new Set();
        for (let i = 0; i < parts.length;) {
          const status = parts[i++];
          const n = /^[RC]/.test(status) ? 2 : 1;
          for (let k = 0; k < n; k++) result.add(parts[i++]);
        }
        if (untracked === null) untracked = (gitOrNull(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]) ?? "").split("\0").filter(Boolean);
        for (const rel of untracked) result.add(rel);
      }
    }
    cache.set(commit, result);
    return result;
  };
}

/** Paths whose version differs between a non-git run's snapshot and now (added, edited, deleted). */
function snapshotDiff(snapshot, current) {
  const out = new Set();
  for (const [rel, v] of Object.entries(snapshot)) if (current.get(rel) !== v) out.add(rel);
  for (const rel of current.keys()) if (!(rel in snapshot)) out.add(rel);
  return out;
}

const sortedArray = (iterable) => [...iterable].sort();
const sortedObject = (map) => Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const FULL_REASON_CODES = {
  requested: "full_requested", "no coverage ledger": "no_ledger", "coverage ledger scope differs": "ledger_scope_differs",
};

/**
 * Whether `repoRoot` is inside a git work tree, its HEAD commit and its dirty flag: tracked edits inside the audited directory, not counting any audits/
 * dir. /audit rewrites its own ledger and reports there, so counting them would make every run after an uncommitted one baseline-unknown (near-full cost),
 * and WIP in a sibling package says nothing about this one.
 */
export function gitStateOf(repoRoot) {
  const inGit = gitOrNull(repoRoot, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
  const head = inGit ? gitOrNull(repoRoot, ["rev-parse", "HEAD"])?.trim() || null : null;
  const status = ["status", "--porcelain", "--untracked-files=no", SUBMODULES_DIRTY, "--", ".", ":(exclude,glob)**/audits/**"];
  const dirty = inGit ? (gitOrNull(repoRoot, status) ?? "").trim().length > 0 : false;
  return { inGit, head, dirty };
}

/**
 * The run's Scope: header (runId, commit, git, date, dirty), the captured content maps, the per-dimension template hashes, and per dimension its mode,
 * reason and seven buckets. Pure in its inputs plus the repo's git state; `now` fixes the date.
 *
 * Two optional observers change nothing in the result. `onFile({ path, bytes, lines, sha256 })` sees each captured file's raw bytes once (`{ path, missing: true }`
 * for one gone since the census). `onDecision(row)` gets one row per classified file after budgeting: `{ dim, path, reason, cause, baseline, grepHit, units,
 * bucket, prior }`, `reason` the classification that put it in the pool before the budget, `bucket` where `pickReadSet` finally left it, `units` its charge.
 */
export function computeScope({ repoRoot, census, ledgerResult, tier, dims, full, dimensionsMd, now, onDecision, onFile }) {
  const { inGit, head, dirty } = gitStateOf(repoRoot);
  const unavailable = unavailableDims(census);
  const ledger = ledgerResult.ledger ?? null;

  // Every in-scope file of every available dimension: the edge universe, and (for the requested ones) the captured maps. A script dimension's files stay out
  // of the universe: no auditor reads them, and an import of a package.json would make its importer a dependent in the other dimensions.
  const allFiles = new Set();
  for (const dim of DIMENSIONS) if (!unavailable.has(dim) && !isScriptDim(dim)) for (const rel of census.scope[dim].files) allFiles.add(rel);
  const captured = new Set();
  for (const dim of dims) if (!unavailable.has(dim)) for (const rel of census.scope[dim].files) captured.add(rel);

  const snapshotKeys = new Set();
  if (!inGit && ledger) for (const row of Object.values(ledger.runs ?? {})) for (const rel of Object.keys(row.snapshot ?? {})) snapshotKeys.add(rel);
  const versions = contentVersions(repoRoot, [...captured, ...snapshotKeys], { git: inGit });
  const bytes = new Map();
  const lines = new Map();
  for (const rel of captured) {
    try {
      const buf = fs.readFileSync(path.join(repoRoot, rel));
      bytes.set(rel, buf.length);
      lines.set(rel, countLines(buf.toString("utf8")));
      if (onFile) onFile({ path: rel, bytes: buf.length, lines: lines.get(rel), sha256: crypto.createHash("sha256").update(buf).digest("hex") });
    } catch {
      // gone between census and now: no maps, and a missing version cannot validate a read
      if (onFile) onFile({ path: rel, missing: true });
    }
  }
  const tpl = new Map(dims.map((dim) => [dim, templateHash(dimensionsMd, dim)]));
  const linesObj = Object.fromEntries(lines);

  const fullReason = full ? "requested"
    : ledgerResult.missing ? "no coverage ledger"
    : ledgerResult.unusable === "scope differs" ? "coverage ledger scope differs"
    : ledgerResult.unusable ? `coverage ledger unreadable: ${ledgerResult.unusable}`
    : null;

  const readEdges = makeEdgeReader(repoRoot);
  const gitDiff = inGit ? makeGitDiffer(repoRoot) : null;
  const currentVersions = inGit ? null : versions;
  /** Paths changed since `run` was recorded, or null when that cannot be known (no such run, dirty, unreachable, no snapshot). */
  const changedSince = (run) => {
    const row = ledger.runs?.[run];
    if (!row || row.dirty) return null;
    if (inGit) return row.commit ? gitDiff(row.commit) : null;
    return row.snapshot ? snapshotDiff(row.snapshot, currentVersions) : null;
  };
  const allIndex = targetIndex(allFiles);
  /** Per run id, across all dimensions: `{ index, fileSet }` over the paths changed since that run (fileSet = allFiles ∪ them), or null when unknown. */
  const baselineCache = new Map();
  const baselineOf = (run) => {
    if (!baselineCache.has(run)) {
      const since = changedSince(run);
      if (since === null) baselineCache.set(run, null);
      else {
        const fileSet = new Set(allFiles);
        for (const rel of since) fileSet.add(rel);
        baselineCache.set(run, { index: targetIndex(since), fileSet });
      }
    }
    return baselineCache.get(run);
  };

  const out = {};
  for (const dim of dims) {
    const hits = unavailable.has(dim) ? [] : sortedArray(census.scope[dim].hits ?? []);
    if (unavailable.has(dim)) {
      out[dim] = emptyDim("full", `census unavailable for ${dim}`, false, []);
      continue;
    }
    if (isScriptDim(dim)) {
      // Measured whole by a script on either tier. The quick tier's reason stays: record.mjs and evidence-batch.mjs read the run's tier from it.
      out[dim] = { ...emptyDim("full", tier === "quick" ? "quick tier" : "script-filed", false, []), inScope: sortedArray(census.scope[dim].files) };
      continue;
    }
    if (tier === "quick") {
      // No buckets on the quick tier, so record the dimension's own census scope: record.mjs counts its coverage over this, not every captured file.
      out[dim] = { ...emptyDim("full", "quick tier", true, hits), inScope: sortedArray(census.scope[dim].files) };
      continue;
    }
    const files = census.scope[dim].files;
    const grep = GREP_DIMENSIONS.includes(dim);
    const hitSet = new Set(hits);
    const budget = { lines: linesObj, hits: hitSet, grep };
    // Why each file entered the pool, kept only for an observer: path → { reason, cause, baseline, prior }.
    const initial = onDecision ? new Map() : null;
    const emit = (picked) => {
      if (!initial) return;
      const final = new Map();
      for (const bucket of ["changed", "dependents", "unread", "stale", "sample", "deferred", "skipped"]) for (const rel of picked[bucket]) final.set(rel, bucket);
      for (const rel of sortedArray(initial.keys())) {
        const note = initial.get(rel);
        const bucket = final.get(rel);
        const reason = note.reason ?? (bucket === "sample" ? "sample" : "valid_skip");
        const selected = bucket !== "deferred" && bucket !== "skipped";
        onDecision({
          dim, path: rel, reason, cause: note.cause ?? null, baseline: note.baseline ?? null, grepHit: grep ? hitSet.has(rel) : null,
          units: selected ? fileCost(rel, budget) : 0, bucket, prior: note.prior ?? null,
        });
      }
    };
    if (fullReason !== null) {
      const picked = pickReadSet({ ...budget, changed: [], dependents: [], unread: sortedArray(files), stale: [], samplePool: [] });
      out[dim] = { ...emptyDim("full", fullReason, true, hits), ...picked };
      if (initial) {
        const code = FULL_REASON_CODES[fullReason] ?? "ledger_unreadable";
        for (const rel of files) initial.set(rel, { reason: code, cause: code });
        emit(picked);
      }
      continue;
    }

    const entryOf = (rel) => ledger.entries?.[rel]?.[dim];
    // A docs-sync planned doc that is not `current`, or is over its prose-line budget, is re-read whatever the ledger holds for its content: its sources
    // moved, it was never verified, or it must be trimmed, though the file itself did not change. Only a census made with a plan carries `sync`.
    const unsynced = new Set(
      dim === "docs" ? (census.docs?.docs ?? []).filter((d) => d.sync && (d.sync.state !== "current" || d.overBudget === true)).map((d) => d.path) : [],
    );
    const buckets = { changed: [], dependents: [], unread: [], stale: [] };
    const pool = [];
    const docOf = initial && dim === "docs" ? new Map((census.docs?.docs ?? []).map((d) => [d.path, d])) : null;
    for (const rel of files) {
      const entry = entryOf(rel);
      const v = versions.get(rel);
      const prior = entry ? { kind: entry.kind ?? null, run: entry.run ?? null, version: entry.v ?? null, tier: entry.tier ?? null, tpl: entry.tpl ?? null } : null;
      if (unsynced.has(rel)) {
        buckets.changed.push(rel);
        if (initial) initial.set(rel, { reason: "docs_freshness", cause: docOf.get(rel)?.sync?.state !== "current" ? "not_current" : "over_budget", prior });
      } else if (!entry || (entry.kind === "listed" && (!grep || hitSet.has(rel)))) {
        buckets.unread.push(rel);
        if (initial) initial.set(rel, entry ? { reason: "listed", cause: "listed_entry", prior } : { reason: "first_review", cause: "no_entry", prior });
      } else if (v === undefined || entry.v !== v) {
        buckets.changed.push(rel);
        if (initial) initial.set(rel, { reason: "content_change", cause: v === undefined ? "version_missing" : "content_changed", prior });
      } else if (!isValid(entry, { v, tpl: tpl.get(dim), tier })) {
        buckets.stale.push(rel);
        if (initial) initial.set(rel, { reason: "rubric_or_tier", cause: entry.tpl !== tpl.get(dim) ? "rubric" : "tier", prior });
      } else {
        // With no baseline, any edge into the repo could have changed since this review.
        const baseline = baselineOf(entry.run);
        const state = baseline ? "known" : "unknown";
        if (pointsInto(rel, readEdges(rel), baseline?.index ?? allIndex, baseline?.fileSet ?? allFiles)) {
          buckets.dependents.push(rel);
          if (initial) initial.set(rel, { reason: baseline ? "changed_dependency" : "unknown_baseline_edge", cause: baseline ? "edge_into_change" : "no_baseline", baseline: state, prior });
        } else {
          pool.push(rel);
          if (initial) initial.set(rel, { reason: null, cause: null, baseline: state, prior });
        }
      }
    }

    const dateOf = (rel) => entryOf(rel)?.date ?? "";
    for (const list of Object.values(buckets)) {
      list.sort((a, b) => dateOf(a).localeCompare(dateOf(b)) || (a < b ? -1 : a > b ? 1 : 0));
    }
    const picked = pickReadSet({ ...budget, ...buckets, samplePool: sampleOrder(pool, entryOf) });
    const sampleOldest = picked.sample.map(dateOf).sort()[0] ?? null;
    emit(picked);
    out[dim] = { mode: "delta", ledger: true, hits, ...picked, sampleOldest };
  }

  return {
    // `git` names the version hash scheme (blob shas in any work tree, commits or not); record.mjs hashes with it, not with `commit !== null`.
    runId: makeRunId(now, head), commit: head, git: inGit, date: now.toISOString().slice(0, 10), dirty,
    versions: sortedObject(new Map([...versions].filter(([rel]) => captured.has(rel)))), bytes: sortedObject(bytes), lines: sortedObject(lines),
    tpl: Object.fromEntries(tpl), dims: out,
  };
}

/** The ledger's scope label for `repoRoot`: its path inside the git work tree (no trailing slash), or "." at the top or outside git. */
export function scopePathOf(repoRoot) {
  const prefix = gitOrNull(repoRoot, ["rev-parse", "--show-prefix"]);
  if (prefix === null) return ".";
  const trimmed = prefix.trim().replace(/\/$/, "");
  return trimmed === "" ? "." : trimmed;
}

/** `$STATE/inventory.json` (census.mjs --inventory-out) as `{ paths, status }`, or null when absent or unreadable: the plan then records no inventory. */
export function readInventory(state) {
  try {
    const found = JSON.parse(fs.readFileSync(path.join(state, "inventory.json"), "utf8"));
    return Array.isArray(found.paths) && typeof found.status === "string" ? found : null;
  } catch {
    return null;
  }
}

/** The manifest's `testsOverride` (true | false), or undefined when the key or the manifest is absent: unknown to the plan. */
export function readTestsOverride(state) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(state, "manifest.json"), "utf8")).testsOverride;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Why the script dimension `dim` has no measurement in this run's state (`<dim>.json`), or null when it has one. */
function unmeasured(stateDir, dim) {
  try {
    const result = JSON.parse(fs.readFileSync(path.join(stateDir, `${dim}.json`), "utf8"));
    return result.status === "ran" ? null : `not checked: ${result.reason}`;
  } catch {
    return `no ${dim}.json`;
  }
}

async function main(argv) {
  const parsed = parseCli(argv, { state: { type: "string" }, tier: { type: "string" }, dims: { type: "string" }, full: { type: "boolean" } });
  const args = parsed && { positional: parsed.positionals, flags: parsed.values };
  const usage = "usage: scope.mjs <repo> --state <dir> --tier <quick|deep> --dims <a,b> [--full]";
  if (!args || args.positional.length !== 1 || !args.flags.state || !["quick", "deep"].includes(args.flags.tier)) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const repoRoot = path.resolve(args.positional[0]);
  const outFile = path.join(args.flags.state, "scope.json");
  if (fs.existsSync(outFile)) {
    // Captured once per run (Review Focus 5): a rerun mid-run must not see a ledger or tree that changed since.
    process.stdout.write(`${outFile}\n`);
    return 0;
  }
  const dims = args.flags.dims ? args.flags.dims.split(",").map((d) => d.trim()).filter(Boolean) : DIMENSIONS;
  const bad = dims.filter((d) => !DIMENSIONS.includes(d));
  if (bad.length > 0) {
    process.stderr.write(`unknown dimension(s): ${bad.join(", ")}\n${usage}\n`);
    return 2;
  }
  // No auditor reads for these, so one that was never measured would go on to be graded from zero findings: a perfect score for a check that did not run.
  for (const dim of dims.filter(isScriptDim)) {
    const cause = unmeasured(args.flags.state, dim);
    if (cause === null) continue;
    process.stderr.write(`${dim} was not measured (${cause}): run its check first, or leave it out of --dims and name the dimensions that remain\n`);
    return 2;
  }
  const censusFile = path.join(args.flags.state, "census.json");
  let census;
  try {
    census = JSON.parse(fs.readFileSync(censusFile, "utf8"));
  } catch {
    // Loaded only here: every module that imports this one would otherwise break with a census that fails to load.
    const { runCensus } = await import("./census.mjs");
    census = runCensus(repoRoot);
  }
  const scopePath = scopePathOf(repoRoot);
  const ledgerResult = readLedger(path.join(repoRoot, "audits", "coverage.json"), { scope: scopePath });
  const dimensionsMd = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "references", "dimensions.md"), "utf8");
  const { scope, facts } = capturePlan({
    repoRoot, census, ledgerResult, tier: args.flags.tier, dims, full: Boolean(args.flags.full), dimensionsMd, now: new Date(),
    inventory: readInventory(args.flags.state), testsOverride: readTestsOverride(args.flags.state),
  });
  fs.mkdirSync(args.flags.state, { recursive: true });
  evidenceIdOf(args.flags.state);
  // The plan lands first and scope.json, the marker that this run is planned, last and whole: an interrupted run re-plans, a finished one never does.
  writePlan(args.flags.state, { scopePath, facts });
  const temp = `${outFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ ...scope, scopePath }, null, 2)}\n`);
  fs.renameSync(temp, outFile);
  process.stdout.write(`${outFile}\n`);
  return 0;
}

// No top-level await: plan-facts.mjs imports this file back, and a cycle with one can deadlock.
if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(`${err?.stack ?? err}\n`);
      process.exitCode = 1;
    },
  );
}
