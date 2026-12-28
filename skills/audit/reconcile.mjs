#!/usr/bin/env node
// Routes each open prior finding before any auditor or skeptic sees it (spec D5). The first two routes are decided before every other rule:
//   census             a keyed prior (a script-filed docs-sync or tests-sync finding): census-findings.mjs merges it, never a model — even under
//                      --full, on the quick tier, or when its dimension did not run;
//   left-scope         an unkeyed prior whose only dimension is docs, on a doc file the docs-sync plan does not list, while docs runs with a plan:
//                      the doc left the docs scope, so the prior is retired;
//   carried-deferred   no auditor will see a cited file and at least one ran dimension deferred one of them, including on full runs;
//   carried-unchanged  every cited file is in the *skipped* bucket of every one of its dimensions that ran, at the version the finding cited;
//   auditor            a cited file is in a dispatched bucket of a dimension that ran (or that dimension has no buckets: quick tier,
//                      census unavailable), or the prior stored no versions, or the run is --full;
//   recheck            otherwise — a cited file was deleted, left the dimension's scope, or changed under a coverage entry that is still valid;
//   carried-not-run    none of its dimensions ran in this invocation (excluded from the grade, as today).
//
// CLI: node reconcile.mjs --state <dir> [--prior <run.json>]   reads <dir>/scope.json (and <dir>/census.json when it exists), writes
//      <dir>/priors-routed.json. Exit 1: the prior has a finding id that is empty, no string, or holds whitespace or a control character. 2: a usage error.
import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { DISPATCHED_BUCKETS } from "./budget.mjs";
import { dimOfKey } from "./census-findings.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS, isFullRun, isScriptDim } from "./dimensions.mjs";
import { OPEN_STATUSES } from "./run-schema.mjs";
import { isDocPath, oneLine } from "./source-paths.mjs";

/** A prior is routed while it is an open defect; resolved and refuted priors are history. A record from before statuses has none, and counts as open. */
const isOpenPrior = (status) => status === undefined || OPEN_STATUSES.has(status);

const inBuckets = (d, rel) => DISPATCHED_BUCKETS.some((key) => d[key]?.includes(rel));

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

/**
 * @param {{ priorRun: object | null, scope: object, full: boolean, census?: object }} input  without `census`, neither docs-sync route applies
 * @returns {object[]} one `{ id, route, dim, shard?, firstSeen? }` per open prior
 */
export function routePriors({ priorRun, scope, full, census }) {
  if (!priorRun) return [];
  const plan = scope.dims.docs && census?.docs?.plan ? new Set((census.docs.docs ?? []).map((d) => d.path)) : null;
  const leftScope = (f) =>
    plan !== null && f.dimensions.length === 1 && f.dimensions[0] === "docs" && isDocPath(f.file) && !plan.has(f.file);
  const order = (dims) => DIMENSIONS.filter((d) => dims.includes(d)).concat(dims.filter((d) => !DIMENSIONS.includes(d)));
  const routed = [];
  for (const f of priorRun.findings ?? []) {
    if (!isOpenPrior(f.status)) continue;
    // run.json keeps the first sighting of a defect across runs; a prior with no firstSeen of its own was first seen in that prior run.
    const seen = f.firstSeen ?? priorRun.date;
    const push = (entry) => routed.push(seen ? { ...entry, firstSeen: seen } : entry);
    if (f.key) {
      push({ id: f.id, route: "census", dim: dimOfKey(f.key) });
      continue;
    }
    if (leftScope(f)) {
      push({ id: f.id, route: "left-scope", dim: "docs" });
      continue;
    }
    const ran = order(f.dimensions.filter((d) => scope.dims[d] && !isScriptDim(d))); // no auditor reads for a script dimension
    if (ran.length === 0) {
      push({ id: f.id, route: "carried-not-run", dim: f.dimensions[0] });
      continue;
    }
    const cited = f.cited?.length ? f.cited : [{ path: f.file }];
    const rels = cited.map((c) => c.path);
    const first = ran[0];

    // An auditor is told about a finding whose files it will read, so it never re-reports it as new.
    const target = ran.find((dim) => scope.dims[dim].shards === null || rels.some((rel) => inBuckets(scope.dims[dim], rel)));
    if (target) {
      push(auditor(f, target, scope.dims[target], rels));
      continue;
    }
    const deferred = ran.find((dim) => rels.some((rel) => scope.dims[dim].deferred?.includes(rel)));
    if (deferred) {
      push({ id: f.id, route: "carried-deferred", dim: deferred });
      continue;
    }
    if (full || cited.some((c) => c.v === undefined)) {
      push(auditor(f, first, scope.dims[first], rels));
      continue;
    }
    const carried = ran.every((dim) => cited.every((c) => scope.dims[dim].skipped.includes(c.path) && scope.versions[c.path] === c.v));
    push({ id: f.id, route: carried ? "carried-unchanged" : "recheck", dim: first });
  }
  return routed;
}

// A finding's id is printed for the session and typed back to settle.mjs and collect.mjs as a key, so it is refused, never escaped.
const ID_REFUSED = /[\s\p{Cc}]/u;
const badId = (id) => typeof id !== "string" || id === "" || ID_REFUSED.test(id);
const ID_SHOWN = 80;

/** A refused id as the message shows it: cut to ID_SHOWN characters, line breaks and every other control character written visibly. */
const shownId = (id) => oneLine((typeof id === "string" ? id : String(JSON.stringify(id))).slice(0, ID_SHOWN))
  .replace(/\p{Cc}/gu, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * Throws unless every entry, of priors-routed.json or of the prior's findings, has an id that may be printed and typed back. Every script that reads
 * them calls it: a state folder may have been written without the check, and `--prior` may name another record than reconcile.mjs got.
 * @param {...object[]} lists
 */
export function checkFindingIds(...lists) {
  for (const list of lists) {
    for (const entry of list) {
      if (badId(entry?.id)) throw new Error(`the prior report has a finding id with characters that are not allowed: ${shownId(entry?.id)}`);
    }
  }
}

export function recheckStatus(verdict) {
  if (verdict === "UPHELD") return "still-open";
  if (verdict === "REFUTED") return "resolved";
  throw new Error(`unknown re-check verdict: ${verdict}`);
}

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" }, prior: { type: "string" } });
  const state = args?.values.state;
  const prior = args?.values.prior;
  if (!state) {
    process.stderr.write("usage: reconcile.mjs --state <dir> [--prior <run.json>]\n");
    return 2;
  }
  const scope = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  const priorRun = prior ? JSON.parse(fs.readFileSync(prior, "utf8")) : null;
  try {
    checkFindingIds(priorRun?.findings ?? []);
  } catch (error) {
    process.stderr.write(`reconcile: ${error.message}\n`);
    return 1;
  }
  const censusFile = path.join(state, "census.json");
  const census = fs.existsSync(censusFile) ? JSON.parse(fs.readFileSync(censusFile, "utf8")) : undefined;
  const full = isFullRun(scope.dims);
  writeAtomic(path.join(state, "priors-routed.json"), `${JSON.stringify(routePriors({ priorRun, scope, full, census }), null, 2)}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
