#!/usr/bin/env node
// Script-filed docs findings (docs-sync). With a docs-sync plan the census attaches each planned doc's sync state; every planned doc that is not
// verified-current (state `current` and no dead link) is one keyed Minor finding that no model writes, dedupes or re-words.
//
//   file   step 3, before the fan-out, when docs runs: reads <state>/census.json and <state>/scope.json, writes <state>/census-findings.json —
//          { findings: [{ key, severity, file, line, claim, evidence }], notCovered: [string] }. Its entries never reach an auditor or a skeptic.
//   merge  step 4, after the orchestrator writes findings.json: the script owns every keyed object and every prior reconcile routed `census` or
//          `left-scope`. It drops those from the array, adds its own at their rank, and rewrites findings.json only when the array changed.
//
// CLI: node census-findings.mjs file --state <dir>
//      node census-findings.mjs merge --state <dir> [--prior <run.json>]
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";

const USAGE = "usage: census-findings.mjs file --state <dir>\n       census-findings.mjs merge --state <dir> [--prior <run.json>]\n";
const KEY_PREFIX = "docs-sync:";
const OWNED_ROUTES = new Set(["census", "left-scope"]);
const SEVERITY_ORDER = ["Critical", "Important", "Minor"];
const CHANGED_SHOWN = 5;
const DEAD_SHOWN = 3;
const LAYOUT_SHOWN = 10;
const LAYOUT_BULLET = "docs layout (info, not graded): ";

const byFile = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
const sha7 = (sync) => (sync.verified ?? "").slice(0, 7);

/** One row per non-current state (spec §6.3): claim and evidence for a doc whose sync state is `state`. */
const ROWS = {
  unstamped: (s) => ["never verified against the code it describes", `docs-sync: unstamped; sources: ${s.sources.join(", ")}`],
  untracked: () => ["planned but carries no docs-sync stamp", "docs-sync: untracked"],
  "baseline-missing": (s) => [`its verified baseline ${sha7(s)} is not an ancestor of HEAD`, "docs-sync: baseline-missing"],
  "no-sources": () => ["tracked but declares no sources", "docs-sync: no-sources"],
  stale: (s) => {
    const changed = s.changed ?? [];
    const more = changed.length > CHANGED_SHOWN ? ` (+${changed.length - CHANGED_SHOWN} more)` : "";
    return [`not verified since ${sha7(s)}; its sources changed`, `docs-sync: stale; changed: ${changed.slice(0, CHANGED_SHOWN).join(", ")}${more}`];
  },
};

const deadPart = (dead) =>
  `${dead.length} dead: ${dead
    .slice(0, DEAD_SHOWN)
    .map((d) => `${d.target} (${d.reason})`)
    .join("; ")}`;

/** The keyed finding for one census docs entry, or null when the doc is verified-current. */
function findingOf(entry) {
  const { sync } = entry;
  const dead = entry.syncDeadLinks ?? [];
  if (sync.state === "current") {
    if (dead.length === 0) return null;
    return { line: dead[0].line, claim: "has dead links or anchors", evidence: `docs-sync: ${deadPart(dead)}` };
  }
  // A state this script does not know is still not verified-current: it is filed, never dropped, so a newer checker cannot raise the score.
  const [claim, evidence] = ROWS[sync.state]?.(sync) ?? [`docs-sync reports it ${sync.state}`, `docs-sync: ${sync.state}`];
  return { line: 1, claim, evidence: dead.length ? `${evidence}; ${deadPart(dead)}` : evidence };
}

/**
 * The *file* step: keyed findings and the report's *Not covered* bullets from the census's docs section. Pure.
 * @param {{ census: object, scopePath?: string }} input  `scopePath` is scope.json's: the audited directory relative to the git root, "." at the top
 * @returns {{ findings: object[], notCovered: string[] }}
 */
export function fileFindings({ census, scopePath = "." }) {
  const docs = census?.docs;
  if (!docs) return { findings: [], notCovered: [] };
  if (!docs.plan) {
    return { findings: [], notCovered: docs.planError ? [`docs-sync plan unusable — docs audited without it: ${docs.planError}`] : [] };
  }

  const findings = [];
  // The checker's lines name git-root paths; a finding's file is relative to the audited directory. A planned-untracked line for a doc that has its
  // `untracked` finding is not repeated as a bullet.
  const rootPath = (file) => (scopePath === "." ? file : `${scopePath}/${file}`);
  const repeated = [];
  for (const entry of docs.docs ?? []) {
    if (!entry.sync) continue;
    const found = findingOf(entry);
    if (!found) continue;
    findings.push({ key: `docs-sync:${entry.path}`, severity: "Minor", file: entry.path, ...found });
    if (entry.sync.state === "untracked") repeated.push(`planned-untracked: ${rootPath(entry.path)} `);
  }
  findings.sort(byFile);
  const layout = (docs.plan.violations ?? []).filter((line) => !repeated.some((head) => line.startsWith(head)));

  const notCovered = [`docs scope follows docs/.docs-sync.yml: ${docs.plan.planned} planned, ${docs.plan.outOfScope} out-of-scope entries`];
  for (const line of layout.slice(0, LAYOUT_SHOWN)) notCovered.push(`${LAYOUT_BULLET}${line}`);
  if (layout.length > LAYOUT_SHOWN) notCovered.push(`${LAYOUT_BULLET}(+${layout.length - LAYOUT_SHOWN} more)`);
  return { findings, notCovered };
}

/** Step 4's rank: severity, then the first dimension's place in the fixed order. Lower sorts first. */
const rankOf = (f) => {
  const sev = SEVERITY_ORDER.indexOf(f.severity);
  const dim = DIMENSIONS.indexOf(f.dimensions?.[0]);
  return [sev < 0 ? SEVERITY_ORDER.length : sev, dim < 0 ? DIMENSIONS.length : dim];
};
const compareRank = (a, b) => {
  const [ra, rb] = [rankOf(a), rankOf(b)];
  return ra[0] - rb[0] || ra[1] - rb[1];
};
const compareText = (a = "", b = "") => (a < b ? -1 : a > b ? 1 : 0);

/** A prior's fields carried into its outcome (spec §6.4): versions dropped from `cited`, so the run stamps this run's. */
function priorFields(p) {
  const cited = p.cited?.length ? p.cited.map((c) => ({ path: c.path })) : [{ path: p.file }];
  return {
    dimensions: p.dimensions, severity: p.severity, file: p.file, line: p.line, claim: p.claim, evidence: p.evidence ?? "",
    failureScenario: p.failureScenario ?? "", cited, ...(p.key ? { key: p.key } : {}),
  };
}

/** A filed entry as a findings.json object; `priorId` when it is an open prior's sighting. */
const fromEntry = (e, priorId) => ({
  dimensions: ["docs"], severity: e.severity, file: e.file, line: e.line, claim: e.claim, evidence: e.evidence, failureScenario: "",
  verification: "census-verified", cited: [{ path: e.file }], status: priorId ? "still-open" : "new", key: e.key, ...(priorId ? { priorId } : {}),
});

/** A prior's outcome object: its carried fields, then `verification`, `status`, `reason?`, `key?` and `priorId`, in findings.json's field order. */
function outcome(p, { status, verification, reason }) {
  const { key, cited, ...fields } = priorFields(p);
  return { ...fields, verification, cited, status, ...(reason ? { reason } : {}), ...(key ? { key } : {}), priorId: p.id };
}

/**
 * The *merge* step: findings.json with the script's keyed findings and the outcomes of the priors routed to it. Pure.
 * @param {{ findings: object[], filed: { findings: object[] } | null, census: object | undefined, scope: object, routed: object[],
 *   priorRun: { findings: object[] } | null }} input  `filed` is census-findings.json, or null when the file is missing
 * @returns {object[]} the new findings.json array
 */
export function mergeFindings({ findings, filed, census, scope, routed, priorRun }) {
  const owned = new Set(routed.filter((r) => OWNED_ROUTES.has(r.route)).map((r) => r.id));
  const kept = findings.filter((f) => !f.key && !(f.priorId !== undefined && owned.has(f.priorId)));
  const docsRan = Boolean(scope.dims?.docs);
  const scopePath = scope.scopePath ?? ".";

  // A skipped *file* step must not read as "every doc verified": with docs run and no census-findings.json, the entries are computed here.
  const entries = filed ? filed.findings ?? [] : docsRan ? fileFindings({ census, scopePath }).findings : [];
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const unavailable = !census?.docs || census.errors?.docs !== undefined || !census.scope || census.docs.planError !== undefined;
  const plan = census?.docs?.plan;
  const plannedPaths = new Set((census?.docs?.docs ?? []).map((d) => d.path));
  const rootPath = (file) => (scopePath === "." ? file : `${scopePath}/${file}`);

  const priors = new Map((priorRun?.findings ?? []).map((p) => [p.id, p]));
  const claimed = new Map(); // key → the first prior's id that took the key's entry (row 3)
  const added = [];
  for (const r of routed) {
    const p = priors.get(r.id);
    if (!p || !OWNED_ROUTES.has(r.route)) continue;
    if (r.route === "left-scope") {
      added.push(outcome(p, { status: "resolved", verification: "left docs scope (docs-sync plan)" }));
      continue;
    }
    if (!docsRan) {
      added.push(outcome(p, { status: "carried-not-run", verification: "not re-checked", reason: "dimension not run" }));
    } else if (unavailable) {
      added.push(outcome(p, { status: "carried-unchanged", verification: "not re-checked — docs-sync unavailable" }));
    } else if (claimed.has(p.key)) {
      added.push(outcome(p, { status: "resolved", verification: `docs-sync: duplicate of ${claimed.get(p.key)}` }));
    } else if (byKey.has(p.key)) {
      claimed.set(p.key, p.id);
    } else if (plan) {
      const docPath = p.key?.startsWith(KEY_PREFIX) ? p.key.slice(KEY_PREFIX.length) : p.file;
      const missing = `planned-missing: ${rootPath(docPath)} `;
      const verification = plannedPaths.has(docPath) ? "docs-sync: verified current"
        : (plan.violations ?? []).some((line) => line.startsWith(missing)) ? "docs-sync: doc missing"
        : "docs-sync: no longer planned";
      added.push(outcome(p, { status: "resolved", verification }));
    } else {
      added.push(outcome(p, { status: "resolved", verification: "docs-sync plan removed" }));
    }
  }
  for (const e of entries) added.push(fromEntry(e, claimed.get(e.key)));

  // Each added object goes after the last passed-through object that does not rank after it; equal ranks by file, then priorId.
  added.sort((a, b) => compareRank(a, b) || compareText(a.file, b.file) || compareText(a.priorId, b.priorId));
  const after = (a) => {
    let at = -1;
    kept.forEach((f, i) => {
      if (compareRank(f, a) <= 0) at = i;
    });
    return at;
  };
  const slots = new Map();
  for (const a of added) {
    const at = after(a);
    slots.set(at, [...(slots.get(at) ?? []), a]);
  }
  const out = [...(slots.get(-1) ?? [])];
  kept.forEach((f, i) => out.push(f, ...(slots.get(i) ?? [])));
  return out;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const readIfThere = (file, fallback) => (fs.existsSync(file) ? readJson(file) : fallback);
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" }, prior: { type: "string" } });
  const [command, ...extra] = args?.positionals ?? [];
  const state = args?.values.state;
  const prior = args?.values.prior;
  const known = command === "file" ? prior === undefined : command === "merge";
  if (!args || !known || extra.length > 0 || !state) {
    process.stderr.write(USAGE);
    return 2;
  }
  const scope = readJson(path.join(state, "scope.json"));
  if (command === "file") {
    const census = readJson(path.join(state, "census.json"));
    writeJson(path.join(state, "census-findings.json"), fileFindings({ census, scopePath: scope.scopePath ?? "." }));
    return 0;
  }
  const findingsFile = path.join(state, "findings.json");
  const findings = readJson(findingsFile);
  const merged = mergeFindings({
    findings,
    filed: readIfThere(path.join(state, "census-findings.json"), null),
    census: readIfThere(path.join(state, "census.json"), undefined),
    scope,
    routed: readIfThere(path.join(state, "priors-routed.json"), []),
    priorRun: prior ? readJson(prior) : null,
  });
  // The one write rule: an unchanged array leaves the orchestrator's bytes alone, so a second run is a no-op.
  if (!isDeepStrictEqual(merged, findings)) writeJson(findingsFile, merged);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
