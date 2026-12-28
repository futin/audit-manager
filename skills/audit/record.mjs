#!/usr/bin/env node
// Step 6's ledger write: turns this run's auditor read spans into coverage entries (spec D3) and folds them into audits/coverage.json.
// CLI: node record.mjs <repo> --state <dir> [--dry-run]  — reads scope.json and spans/*.json from <dir>, writes coverage-stats.json there and,
// unless --dry-run, audits/coverage.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { amHome } from "./am-home.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { DISPATCHED_BUCKETS, PLAN_BUCKETS, SHARD_TARGET_LINES } from "./budget.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { GREP_DIMENSIONS, QUICK_TIER, isFullRun, isScriptDim, tierOf } from "./dimensions.mjs";
import { evidenceIdIn, finalizeRun } from "./evidence.mjs";
import { SCHEMA, contentVersions, isValid, readLedger, serializeLedger, writeLedgerFile } from "./ledger.mjs";
import { previewNext } from "./next-plan.mjs";
import { READ_THRESHOLD, coveredFraction } from "./reads.mjs";
import { readInventory, readTestsOverride } from "./scope-plan.mjs";

/** Files the dimension's auditors were handed: rel → bucket, over the shards whose auditor reported (all shards when `reported` is undefined). */
function dispatchedFiles(d, reported) {
  const bucketOf = new Map();
  for (const bucket of DISPATCHED_BUCKETS) for (const rel of d[bucket] ?? []) bucketOf.set(rel, bucket);
  const out = new Map();
  (d.shards ?? []).forEach((shard, i) => {
    if (reported && !reported.has(i)) return;
    for (const rel of shard) if (bucketOf.has(rel)) out.set(rel, bucketOf.get(rel));
  });
  return out;
}

/**
 * The dimension's in-scope files as this run knows them: its seven buckets, or its `inScope` list where it has none (the quick tier, a script dimension). A
 * quick-tier scope.json written before `inScope` existed falls back to every captured file.
 */
export function dimUniverse(scope, dim) {
  const d = scope.dims[dim];
  if (isScriptDim(dim)) return new Set(d.inScope ?? []);
  if (d.reason === QUICK_TIER) return new Set(d.inScope ?? Object.keys(scope.versions));
  return new Set(PLAN_BUCKETS.flatMap((bucket) => d[bucket] ?? []));
}

/**
 * Keep deferred entries untouched even on incidental reads. Preserve the old date on changed or stale files below threshold, except grep
 * non-hits and files too large to reach the threshold in a shard. An unread or sampled file below threshold keeps a `read` that is still valid: nobody
 * reached it, which says nothing about the review it has. A dependent does not, because something it relies on changed. Only reporting shards can produce
 * listed entries.
 */
export function buildEntries({ scope, spansByDim, tier, currentVersions, reportedShards, ledger }) {
  const out = {};
  const put = (rel, dim, kind) => {
    out[rel] ??= {};
    out[rel][dim] = { v: scope.versions[rel], tier, date: scope.date, run: scope.runId, tpl: scope.tpl[dim], kind };
  };
  for (const [dim, d] of Object.entries(scope.dims)) {
    if (!d.ledger) continue;
    const spans = spansByDim.get(dim);
    if (!spans) continue;
    const dispatched = dispatchedFiles(d, reportedShards?.get(dim));
    const universe = dimUniverse(scope, dim);
    const deferred = new Set(d.deferred ?? []);
    const nonHitListed = GREP_DIMENSIONS.includes(dim) ? (rel) => !(d.hits ?? []).includes(rel) : () => false;
    for (const rel of [...new Set([...dispatched.keys(), ...spans.keys()])].sort()) {
      if (!universe.has(rel) || deferred.has(rel)) continue;
      const v = scope.versions[rel];
      if (v === undefined || currentVersions.get(rel) !== v) continue;
      const s = spans.get(rel);
      if (s && coveredFraction(s, scope.lines[rel] ?? 0) >= READ_THRESHOLD) put(rel, dim, "read");
      else if (dispatched.has(rel)) {
        const bucket = dispatched.get(rel);
        const huge = scope.lines[rel] > 2 * SHARD_TARGET_LINES;
        if ((bucket === "changed" || bucket === "stale") && !huge && !nonHitListed(rel)) continue;
        const prior = ledger?.entries?.[rel]?.[dim];
        if ((bucket === "unread" || bucket === "sample") && prior?.kind === "read" && isValid(prior, { v, tpl: scope.tpl[dim], tier })) continue;
        put(rel, dim, "listed");
      }
    }
  }
  return out;
}

/**
 * Folds `entries` into `ledger` (a fresh one when null): a quick entry never replaces a still-valid deep one; entries of ledger:true dimensions
 * outside `inScope.get(dim)` are pruned; runs no entry references are pruned; `lastFull` moves only on a `full` run.
 */
export function applyRun(ledger, entries, scope, { full, inScope }) {
  const out = ledger ?? { schema: SCHEMA, scope: scope.scopePath ?? ".", lastFull: null, runs: {}, entries: {} };
  out.runs ??= {};
  out.entries ??= {};
  for (const [rel, byDim] of Object.entries(entries)) {
    for (const [dim, e] of Object.entries(byDim)) {
      const prior = out.entries[rel]?.[dim];
      if (e.tier === "quick" && prior?.tier === "deep" && isValid(prior, { v: e.v, tpl: e.tpl, tier: "deep" })) continue;
      out.entries[rel] ??= {};
      out.entries[rel][dim] = e;
    }
  }
  out.runs[scope.runId] = { date: scope.date, commit: scope.commit, dirty: scope.dirty, ...(scope.commit ? {} : { snapshot: { ...scope.versions } }) };
  for (const [dim, d] of Object.entries(scope.dims)) {
    const keep = inScope.get(dim);
    if (!d.ledger || !keep) continue;
    for (const rel of Object.keys(out.entries)) if (out.entries[rel][dim] && !keep.has(rel)) delete out.entries[rel][dim];
  }
  for (const rel of Object.keys(out.entries)) if (Object.keys(out.entries[rel]).length === 0) delete out.entries[rel];
  const referenced = new Set(Object.values(out.entries).flatMap((byDim) => Object.values(byDim).map((e) => e.run)));
  for (const run of Object.keys(out.runs)) if (!referenced.has(run)) delete out.runs[run];
  if (full && !Object.values(scope.dims).some((d) => d.ledger && d.deferred?.length)) out.lastFull = scope.date;
  return out;
}

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Per-dimension Coverage numbers for run.json (spec D8); every field null for a dimension that ran without a ledger. A script dimension keeps none either, but
 * its script checked every file in scope, so all of them count as read: with no `readShare` its score would stay provisional for good.
 */
export function coverageStats(scope, entries, ledger) {
  const stats = {};
  for (const [dim, d] of Object.entries(scope.dims)) {
    if (isScriptDim(dim) && d.inScope) {
      stats[dim] = { dispatched: null, read: d.inScope.length, listed: 0, changedNotRead: 0, neverCovered: 0, oldestCoverage: null, readShare: 1 };
      continue;
    }
    if (!d.ledger) {
      stats[dim] = { dispatched: null, read: null, listed: null, changedNotRead: null, neverCovered: null, oldestCoverage: null, readShare: null };
      continue;
    }
    const fresh = Object.entries(entries).filter(([, byDim]) => byDim[dim]).map(([rel, byDim]) => [rel, byDim[dim]]);
    const universe = [...dimUniverse(scope, dim)];
    const held = universe.map((rel) => ledger.entries[rel]?.[dim]).filter(Boolean);
    stats[dim] = {
      dispatched: d.reason === QUICK_TIER ? null : DISPATCHED_BUCKETS.reduce((n, key) => n + (d[key]?.length ?? 0), 0),
      read: fresh.filter(([, e]) => e.kind === "read").length,
      listed: fresh.filter(([, e]) => e.kind === "listed").length,
      changedNotRead: d.changed.filter((rel) => {
        const freshEntry = entries[rel]?.[dim];
        return !freshEntry || (freshEntry.kind === "listed" && (!GREP_DIMENSIONS.includes(dim) || d.hits?.includes(rel)));
      }).length,
      neverCovered: universe.length - held.length,
      oldestCoverage: held.length === 0 ? null : held.map((e) => e.date).sort()[0],
      readShare: universe.length === 0 ? null : round3(held.filter((e) => e.kind === "read").length / universe.length),
    };
  }
  return stats;
}

/** Spans files under `<state>/spans`, merged per dimension; a `<dim>-<k>of<m>` name marks shard k, a bare dim covers every shard. */
function loadSpans(state) {
  const spansByDim = new Map();
  const reportedShards = new Map();
  const dir = path.join(state, "spans");
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort() : [];
  for (const name of names) {
    const { dim: label, files } = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    const m = /^(.+)-(\d+)of(\d+)$/.exec(label);
    const dim = m ? m[1] : label;
    if (!spansByDim.has(dim)) spansByDim.set(dim, new Map());
    if (m) {
      if (!reportedShards.has(dim)) reportedShards.set(dim, new Set());
      reportedShards.get(dim)?.add(Number(m[2]) - 1);
    } else reportedShards.set(dim, undefined);
    const merged = spansByDim.get(dim);
    for (const [rel, e] of Object.entries(files ?? {})) {
      const prior = merged.get(rel) ?? { spans: [], okReads: 0, errored: 0 };
      merged.set(rel, { spans: [...prior.spans, ...e.spans], okReads: prior.okReads + e.okReads, errored: prior.errored + e.errored });
    }
  }
  // A bare-dim spans file means one auditor saw every shard: drop the restriction.
  for (const [dim, set] of [...reportedShards]) if (set === undefined) reportedShards.delete(dim);
  return { spansByDim, reportedShards };
}

/**
 * Everything the finalization computes from `$STATE` and the checkout: the scope, the prior ledger, the credited entries, the ledger to write and its
 * statistics, plus the accepted spans behind them.
 */
export function computeRecord(repoRoot, state) {
  const scope = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  const tier = tierOf(scope);
  const { spansByDim, reportedShards } = loadSpans(state);
  // Hash with the scheme scope.mjs used (its `git` key); a scope.json written before that key existed falls back to the old commit test.
  const currentVersions = contentVersions(repoRoot, Object.keys(scope.versions), { git: scope.git ?? scope.commit !== null });

  const ledgerFile = path.join(repoRoot, "audits", "coverage.json");
  const prior = readLedger(ledgerFile, { scope: scope.scopePath ?? "." }).ledger ?? null;
  const entries = buildEntries({ scope, spansByDim, tier, currentVersions, reportedShards, ledger: prior });
  const full = isFullRun(scope.dims);
  const inScope = new Map(Object.keys(scope.dims).map((dim) => [dim, dimUniverse(scope, dim)]));
  const after = applyRun(prior ? structuredClone(prior) : null, entries, scope, { full, inScope });
  const stats = coverageStats(scope, entries, after);
  return { scope, tier, spansByDim, reportedShards, prior, entries, after, stats, ledgerNeeded: Object.values(scope.dims).some((d) => d.ledger) };
}

const DIMENSIONS_MD = path.join(path.dirname(fileURLToPath(import.meta.url)), "references", "dimensions.md");
const readJsonOr = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

/**
 * The next-plan preview (next-plan.mjs) of this state's scope against `after`, the ledger the run wrote. finalizeRun passes the journal's frozen intended
 * ledger, so a resumed finalization plans from the same ledger a crash-free one did. Throws on an unreadable census.json (finalizeRun marks the preview failed).
 */
export function previewFor({ repoRoot, state, scope, after, now }) {
  return previewNext({
    repoRoot, scope, census: JSON.parse(fs.readFileSync(path.join(state, "census.json"), "utf8")), inventory: readInventory(state), after,
    dimensionsMd: () => fs.readFileSync(DIMENSIONS_MD, "utf8"), now, testsOverride: readTestsOverride(state), dims: Object.keys(scope.dims),
  });
}

/**
 * The CLI body; returns the exit code. A real finalization of a deep run with an evidence id whose report is bound to it goes through evidence.mjs's
 * finalizeRun (journal, ledger, preview, publication); every other run writes the ledger as before. Exit status and stdout are the same either way.
 * @param {string[]} argv
 * @param {{ hooks?: object, home?: string, now?: () => Date, out?: (s: string) => void, err?: (s: string) => void }} [env] test seams
 */
export function main(argv, { hooks, home = amHome(), now = () => new Date(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const args = parseCli(argv, { state: { type: "string" }, "dry-run": { type: "boolean" } });
  const positional = args?.positionals ?? [];
  const state = args?.values.state;
  const dryRun = Boolean(args?.values["dry-run"]);
  if (positional.length !== 1 || !state) {
    err("usage: record.mjs <repo> --state <dir> [--dry-run]\n");
    return 2;
  }
  const repoRoot = path.resolve(positional[0]);
  const computed = computeRecord(repoRoot, state);
  const { scope, tier, after, ledgerNeeded } = computed;
  let { stats } = computed;
  const statsFile = path.join(state, "coverage-stats.json");
  const printLedger = () => {
    const sum = (key) => Object.values(stats).reduce((n, s) => n + (s[key] ?? 0), 0);
    out(`ledger: ${sum("read")} read, ${sum("listed")} listed, ${sum("changedNotRead")} changed-not-read\n`);
  };

  // Quick and imported runs stay aggregate-only, and --dry-run never publishes.
  if (!dryRun && tier === "deep" && evidenceIdIn(state)) {
    const r = finalizeRun({
      ...computed, state, repoRoot, home, hooks, dryRunStats: readJsonOr(statsFile, null),
      preview: (ledger) => previewFor({ repoRoot, state, scope, after: ledger, now: now() }),
    });
    for (const w of r.warnings) err(`${w}\n`);
    if (r.published) {
      stats = r.stats;
      writeAtomic(statsFile, `${JSON.stringify(stats, null, 2)}\n`);
      if (r.exit !== 0) {
        if (r.verify) out(`${r.verify}\n`);
        err(`${r.error}\n`);
        return r.exit;
      }
      printLedger();
      if (r.verify) out(`${r.verify}\n`);
      return 0;
    }
  }

  writeAtomic(statsFile, `${JSON.stringify(stats, null, 2)}\n`);
  if (!dryRun && ledgerNeeded) {
    try {
      writeLedgerFile(repoRoot, serializeLedger(after));
    } catch (failure) {
      err(`${failure.message}\n`);
      return 1;
    }
  }
  printLedger();
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
