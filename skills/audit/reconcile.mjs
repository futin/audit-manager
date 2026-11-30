#!/usr/bin/env node
// Routes each open prior finding before any auditor or skeptic sees it (spec D5):
//   carried-unchanged  every cited file is in the *skipped* bucket of every one of its dimensions that ran, at the version the finding cited;
//   auditor            a cited file is in *changed*, *dependents* or *sample* of a dimension that ran (or that dimension has no buckets: quick tier,
//                      census unavailable), or the prior stored no versions, or the run is --full;
//   recheck            otherwise — a cited file was deleted, left the dimension's scope, or changed under a coverage entry that is still valid;
//   carried-not-run    none of its dimensions ran in this invocation (excluded from the grade, as today).
//
// CLI: node reconcile.mjs --state <dir> [--prior <run.json>]   reads <dir>/scope.json, writes <dir>/priors-routed.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DIMENSIONS } from "./census.mjs";

/** Prior statuses that are still open defects; resolved and refuted priors are history, not routed. */
const OPEN = new Set([undefined, "new", "still-open", "carried-unchanged", "carried-not-run"]);

const inBuckets = (d, rel) => d.changed.includes(rel) || d.dependents.includes(rel) || d.sample.includes(rel);

function shardOf(d, rels) {
  if (!d.shards) return undefined;
  for (const rel of rels) {
    const i = d.shards.findIndex((shard) => shard.includes(rel));
    if (i >= 0) return i + 1;
  }
  return 1;
}

function auditor(f, dim, d, rels) {
  const shard = shardOf(d, [f.file, ...rels]);
  return { id: f.id, route: "auditor", dim, ...(shard !== undefined ? { shard } : {}) };
}

export function routePriors({ priorRun, scope, full }) {
  if (!priorRun) return [];
  const order = (dims) => DIMENSIONS.filter((d) => dims.includes(d)).concat(dims.filter((d) => !DIMENSIONS.includes(d)));
  const routed = [];
  for (const f of priorRun.findings ?? []) {
    if (!OPEN.has(f.status)) continue;
    // run.json keeps the first sighting of a defect across runs; a prior with no firstSeen of its own was first seen in that prior run.
    const seen = f.firstSeen ?? priorRun.date;
    const push = (entry) => routed.push(seen ? { ...entry, firstSeen: seen } : entry);
    const ran = order(f.dimensions.filter((d) => scope.dims[d]));
    if (ran.length === 0) {
      push({ id: f.id, route: "carried-not-run", dim: f.dimensions[0] });
      continue;
    }
    const cited = f.cited?.length ? f.cited : [{ path: f.file }];
    const rels = cited.map((c) => c.path);
    const first = ran[0];

    // An auditor is told about a finding whose files it will read, so it never re-reports it as new.
    const target = ran.find((dim) => scope.dims[dim].shards === null || rels.some((rel) => inBuckets(scope.dims[dim], rel)));
    if (full || cited.some((c) => c.v === undefined)) {
      const dim = target ?? first;
      push(auditor(f, dim, scope.dims[dim], rels));
      continue;
    }
    if (target) {
      push(auditor(f, target, scope.dims[target], rels));
      continue;
    }
    const carried = ran.every((dim) => cited.every((c) => scope.dims[dim].skipped.includes(c.path) && scope.versions[c.path] === c.v));
    push({ id: f.id, route: carried ? "carried-unchanged" : "recheck", dim: first });
  }
  return routed;
}

export function recheckStatus(verdict) {
  if (verdict === "UPHELD") return "still-open";
  if (verdict === "REFUTED") return "resolved";
  throw new Error(`unknown re-check verdict: ${verdict}`);
}

function main(argv) {
  const arg = (name) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : undefined);
  const state = arg("--state");
  const prior = arg("--prior");
  if (!state) {
    process.stderr.write("usage: reconcile.mjs --state <dir> [--prior <run.json>]\n");
    return 2;
  }
  const scope = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  const priorRun = prior ? JSON.parse(fs.readFileSync(prior, "utf8")) : null;
  const dims = Object.values(scope.dims);
  const full = dims.length > 0 && dims.every((d) => d.reason === "requested");
  fs.writeFileSync(path.join(state, "priors-routed.json"), `${JSON.stringify(routePriors({ priorRun, scope, full }), null, 2)}\n`);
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
