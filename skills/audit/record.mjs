#!/usr/bin/env node
// Step 6's ledger write: turns this run's auditor read spans into coverage entries (spec D3) and folds them into audits/coverage.json.
// CLI: node record.mjs <repo> --state <dir> [--dry-run]  — reads scope.json and spans/*.json from <dir>, writes coverage-stats.json there and,
// unless --dry-run, audits/coverage.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GREP_DIMENSIONS } from "./census.mjs";
import { SCHEMA, contentVersions, isValid, readLedger, serializeLedger } from "./ledger.mjs";
import { READ_THRESHOLD, coveredFraction } from "./reads.mjs";

const BUCKETS = ["changed", "dependents", "sample"];

/** Files the dimension's auditors were handed: rel → bucket, over the shards whose auditor reported (all shards when `reported` is undefined). */
function dispatchedFiles(d, reported) {
  const bucketOf = new Map();
  for (const bucket of BUCKETS) for (const rel of d[bucket] ?? []) bucketOf.set(rel, bucket);
  const out = new Map();
  (d.shards ?? []).forEach((shard, i) => {
    if (reported && !reported.has(i)) return;
    for (const rel of shard) if (bucketOf.has(rel)) out.set(rel, bucketOf.get(rel));
  });
  return out;
}

/** The dimension's in-scope files as this run knows them: its four buckets, or (quick tier, no buckets) every captured file. */
export function dimUniverse(scope, dim) {
  const d = scope.dims[dim];
  if (d.reason === "quick tier") return new Set(Object.keys(scope.versions));
  return new Set([...d.changed, ...d.dependents, ...d.sample, ...d.skipped]);
}

/**
 * This run's new entries, `{ rel: { dim: entry } }`. A file read to READ_THRESHOLD of its captured lines is `read` wherever it sits in scope; a
 * dispatched file not read to it is `listed`, except one from *changed* (outside a grep dimension's non-hits), which gets nothing. Dimensions with
 * `ledger: false`, dimensions with no spans at all, and files edited since scope.json was captured get nothing.
 */
export function buildEntries({ scope, spansByDim, tier, currentVersions, reportedShards }) {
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
    const nonHitListed = GREP_DIMENSIONS.includes(dim) ? (rel) => !(d.hits ?? []).includes(rel) : () => false;
    for (const rel of [...new Set([...dispatched.keys(), ...spans.keys()])].sort()) {
      if (!universe.has(rel)) continue;
      const v = scope.versions[rel];
      if (v === undefined || currentVersions.get(rel) !== v) continue;
      const s = spans.get(rel);
      if (s && coveredFraction(s, scope.lines[rel] ?? 0) >= READ_THRESHOLD) put(rel, dim, "read");
      else if (dispatched.has(rel) && (dispatched.get(rel) !== "changed" || nonHitListed(rel))) put(rel, dim, "listed");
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
  if (full) out.lastFull = scope.date;
  return out;
}

const round3 = (x) => Math.round(x * 1000) / 1000;

/** Per-dimension Coverage numbers for run.json (spec D8); every field null for a dimension that ran without a ledger. */
export function coverageStats(scope, entries, ledger) {
  const stats = {};
  for (const [dim, d] of Object.entries(scope.dims)) {
    if (!d.ledger) {
      stats[dim] = { dispatched: null, read: null, listed: null, changedNotRead: null, neverCovered: null, oldestCoverage: null, readShare: null };
      continue;
    }
    const fresh = Object.entries(entries).filter(([, byDim]) => byDim[dim]).map(([rel, byDim]) => [rel, byDim[dim]]);
    const universe = [...dimUniverse(scope, dim)];
    const held = universe.map((rel) => ledger.entries[rel]?.[dim]).filter(Boolean);
    stats[dim] = {
      dispatched: d.reason === "quick tier" ? null : d.changed.length + d.dependents.length + d.sample.length,
      read: fresh.filter(([, e]) => e.kind === "read").length,
      listed: fresh.filter(([, e]) => e.kind === "listed").length,
      changedNotRead: d.changed.filter((rel) => !entries[rel]?.[dim]).length,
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

function main(argv) {
  const positional = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--state");
  const stateIdx = argv.indexOf("--state");
  const state = stateIdx >= 0 ? argv[stateIdx + 1] : undefined;
  const dryRun = argv.includes("--dry-run");
  if (positional.length !== 1 || !state) {
    process.stderr.write("usage: record.mjs <repo> --state <dir> [--dry-run]\n");
    return 2;
  }
  const repoRoot = path.resolve(positional[0]);
  const scope = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  const tier = Object.values(scope.dims).some((d) => d.reason === "quick tier") ? "quick" : "deep";
  const { spansByDim, reportedShards } = loadSpans(state);
  // Hash with the scheme scope.mjs used (its `git` key); a scope.json written before that key existed falls back to the old commit test.
  const currentVersions = contentVersions(repoRoot, Object.keys(scope.versions), { git: scope.git ?? scope.commit !== null });
  const entries = buildEntries({ scope, spansByDim, tier, currentVersions, reportedShards });

  const ledgerFile = path.join(repoRoot, "audits", "coverage.json");
  const prior = readLedger(ledgerFile, { scope: scope.scopePath ?? "." }).ledger ?? null;
  const full = Object.values(scope.dims).length > 0 && Object.values(scope.dims).every((d) => d.reason === "requested");
  const inScope = new Map(Object.keys(scope.dims).map((dim) => [dim, dimUniverse(scope, dim)]));
  const after = applyRun(prior ? structuredClone(prior) : null, entries, scope, { full, inScope });
  const stats = coverageStats(scope, entries, after);
  fs.writeFileSync(path.join(state, "coverage-stats.json"), `${JSON.stringify(stats, null, 2)}\n`);

  if (!dryRun && Object.values(scope.dims).some((d) => d.ledger)) {
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(ledgerFile, serializeLedger(after));
  }
  const sum = (key) => Object.values(stats).reduce((n, s) => n + (s[key] ?? 0), 0);
  process.stdout.write(`ledger: ${sum("read")} read, ${sum("listed")} listed, ${sum("changedNotRead")} changed-not-read\n`);
  return 0;
}

function resolvedArgv1() {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
}

if (process.argv[1] && resolvedArgv1() === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
