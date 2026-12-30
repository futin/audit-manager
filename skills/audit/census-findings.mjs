#!/usr/bin/env node
// Script-filed docs findings (docs-sync). With a docs-sync plan the census attaches each planned doc's sync state; every planned doc that is not
// verified-current (state `current` and no dead link) is one keyed Minor finding that no model writes, dedupes or re-words.
// Script-filed tests findings (tests-sync), the second keyed source: with a tests-sync plan the census attaches each source file's coverage row. A `below`
// row is one keyed Minor finding the same way (`tests-sync:<path>`). Every row that is neither `covered` nor `below` (stale, unmeasured, or a state this
// script does not know) is counted into one Minor, `tests-stamp`, that stands for those files and weighs that many in the score. A key's prefix names its
// source and so its dimension (`dimOfKey`).
// Script-filed dependency findings, the third keyed source: dependencies.mjs has already built them in <state>/dependencies.json, with their severities;
// this script files that list as it is. No file, or one whose status is not `ran`, means the source is unavailable.
//
//   file   step 3, before the fan-out, for each source whose dimension runs, and for a census that left files out (`unrecordable`, `skippedDirs`):
//          reads <state>/census.json, scope.json and dependencies.json, writes <state>/census-findings.json —
//          { findings: [{ key, severity, file, line, claim, evidence }], notCovered: [string] }; `tests-stamp` also has `fix`, `standsFor` and
//          `cited`, the files it stands for. Its entries never reach an auditor or a skeptic.
//   merge  step 4, after the orchestrator writes findings.json: the script owns every keyed object and every prior reconcile routed `census` or
//          `left-scope`. It drops those from the array, adds its own at their rank, and rewrites findings.json only when the array changed. Only here are the
//          priors known, so only here is `tests-stamp` rebuilt without the files whose open gap finding is carried.
//
// CLI: node census-findings.mjs file --state <dir>
//      node census-findings.mjs merge --state <dir> [--prior <run.json>]
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { fmtPct } from "./pct.mjs";
import { pathSpan } from "./source-paths.mjs";

const USAGE = "usage: census-findings.mjs file --state <dir>\n       census-findings.mjs merge --state <dir> [--prior <run.json>]\n";
const KEY_PREFIX = "docs-sync:";
const BUDGET_PREFIX = "docs-budget:";
const TESTS_PREFIX = "tests-sync:";
const STAMP_KEY = "tests-stamp";
const TESTS_PLAN_FILE = ".tests-sync/plan.json"; // relative to the git root
const STAMP_FIX = "Run /tests-sync to measure and stamp again.";
const DEPS_PREFIX = "deps:";
const BEHIND_KEY = "deps-behind";
const OWNED_ROUTES = new Set(["census", "left-scope"]);
const SEVERITY_ORDER = ["Critical", "Important", "Minor"];
const CHANGED_SHOWN = 5;
const DEAD_SHOWN = 3;
const LAYOUT_SHOWN = 10;
const LEFT_OUT_SHOWN = 10;
const LAYOUT_BULLET = "docs layout (info, not graded): ";

const byFile = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
const sha7 = (sync) => (sync.verified ?? "").slice(0, 7);

/** One row per non-current state (spec §6.3): claim and evidence for a doc whose sync state is `state`. */
const ROWS = {
  unstamped: (s) => ["never verified against the code it describes", `docs-sync: unstamped; sources: ${s.sources.join(", ")}`],
  untracked: () => ["planned but carries no docs-sync stamp", "docs-sync: untracked"],
  "baseline-missing": (s) => [`its verified baseline ${sha7(s)} is not an ancestor of HEAD`, "docs-sync: baseline-missing"],
  "no-sources": () => ["tracked but declares no sources", "docs-sync: no-sources"],
  "bad-sources": (s) => [
    s.bad?.length ? `its stamp lists sources git cannot read: ${s.bad.join(", ")}` : "git could not diff its sources", "docs-sync: bad-sources",
  ],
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

/** Claim and evidence for a doc over its prose-line budget; the kind is the one the checker applied, absent for a kindless exempt doc. */
function budgetOf({ lines, budget }) {
  const claim = `over its ${budget.kind ? `${budget.kind} ` : ""}budget: ${lines}/${budget.max} prose lines`;
  const evidence = `docs-sync: over-budget; keep contracts, decisions and ops facts${budget.reason !== undefined ? `; exempt: ${budget.reason}` : ""}`;
  return { line: 1, claim, evidence };
}

/**
 * The *file* step: keyed findings and the report's *Not covered* bullets from the census's docs section. Pure.
 * @param {{ census: object, scopePath?: string }} input  `scopePath` is scope.json's: the audited directory relative to the git root, "." at the top
 * @returns {{ findings: object[], notCovered: string[] }}
 */
function docsFile(census, scopePath) {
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
    // A doc over its budget is its own finding, whatever its sync state: a stale and over-budget doc has two keys, each settled on its own.
    if (entry.overBudget === true && entry.budget) findings.push({ key: `${BUDGET_PREFIX}${entry.path}`, severity: "Minor", file: entry.path, ...budgetOf(entry) });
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

/** A keyed finding's dimension, by its key: `tests-sync:` and `tests-stamp` are tests, `deps:` and `deps-behind` are dependencies; every other key
 * (docs-sync's, and any older one) is docs. */
export function dimOfKey(key) {
  if (typeof key !== "string") return "docs";
  if (key.startsWith(TESTS_PREFIX) || key === STAMP_KEY) return "tests";
  return key.startsWith(DEPS_PREFIX) || key === BEHIND_KEY ? "dependencies" : "docs";
}

const RANGES_SHOWN = 5;
const INPUTS_SHOWN = 5;

/** Claim and evidence for one `below` coverage row, a real gap in one file (tests-sync spec §6.2, fresh forms from the tests spec §6). `isGap` reads the
 * evidence written here back from a prior: change the two together. */
function belowRowOf(row, plan) {
  const sha = (plan.measured ?? "").slice(0, 7);
  const head = plan.source === "fresh" ? `tests-sync: fresh ${sha}` : `tests-sync: ${sha}`;
  if (row.loaded === false) return { line: 1, claim: "never loaded by any suite", evidence: `${head}; never loaded` };
  const ranges = (row.uncovered ?? "").split(",").filter(Boolean);
  const more = ranges.length > RANGES_SHOWN ? ` (+${ranges.length - RANGES_SHOWN} more)` : "";
  const first = Number.parseInt(ranges[0], 10);
  return {
    line: Number.isInteger(first) && first > 0 ? first : 1,
    claim: `coverage below threshold: lines ${fmtPct(...(row.lines ?? [0, 0]))}, branches ${fmtPct(...(row.branches ?? [0, 0]))}`,
    evidence: `${head}; uncovered ${ranges.slice(0, RANGES_SHOWN).join(",")}${more}`,
  };
}

/** Whether a prior is the finding of a measured gap: its evidence is one `belowRowOf` writes. A per-file finding on stale or unmeasured coverage is not. */
const GAP_EVIDENCE = /^tests-sync: (?:fresh )?[0-9a-f]+; (?:uncovered |never loaded$)/;
const isGap = (prior) => GAP_EVIDENCE.test(prior.evidence ?? "");

/** A row whose coverage is not current: anything but a measurement this script knows, so a newer checker's states are counted, never dropped. */
const isNotCurrent = (row) => row.state !== "covered" && row.state !== "below";

/** Why a row is not current, in the order that breaks a tie between equal counts: `[state, why, phrase]`; `since` is the measured commit, or says so. */
const STAMP_REASONS = [
  ["stale", "inputs", (since) => `tests or runner config changed since ${since}`],
  ["stale", "source", () => "changed since it was measured"],
  ["unmeasured", "plan-changed", (since) => `tests plan changed since ${since}`],
  ["unmeasured", "new", (since, fresh) => (fresh ? "not in the fresh measure" : "added since")],
  ["unmeasured", "suites-failed", () => "a suite failed when it was measured"],
  ["unmeasured", "no-snapshot", () => "never measured"],
  ["unmeasured", "snapshot-unreadable", () => "the snapshot cannot be read"],
];

/** `<phrase> (<count>)` for each reason among `rows`, largest first. */
function stampReasons(rows, plan) {
  const since = (plan.measured ?? "").slice(0, 7) || "the last measure";
  const tally = new Map(); // phrase → { count, rank }
  for (const row of rows) {
    let rank = STAMP_REASONS.findIndex(([state, why]) => state === row.state && why === row.why);
    const phrase = rank < 0 ? `reported ${row.state} by tests-sync` : STAMP_REASONS[rank][2](since, plan.source === "fresh");
    if (rank < 0) rank = STAMP_REASONS.length;
    tally.set(phrase, { rank, count: (tally.get(phrase)?.count ?? 0) + 1 });
  }
  return [...tally]
    .sort(([a, x], [b, y]) => y.count - x.count || x.rank - y.rank || compareText(a, b))
    .map(([phrase, { count }]) => `${phrase} (${count})`);
}

/** What the stamp says about the measure behind it: each part that applies. */
function stampEvidence(plan) {
  const sha = (plan.measured ?? "").slice(0, 7);
  const parts = [];
  if (sha) parts.push(plan.source === "fresh" ? `fresh measure at ${sha}` : `stamp ${sha}`);
  else if (plan.snapshotError === undefined) parts.push("no snapshot");
  const shown = (plan.inputsChanged ?? []).slice(0, INPUTS_SHOWN);
  if (shown.length) {
    const rest = (plan.inputsChangedCount ?? plan.inputsChanged.length) - shown.length;
    parts.push(`inputs changed: ${shown.join(", ")}${rest > 0 ? ` (+${rest} more)` : ""}`);
  }
  if (plan.suitesFailed?.length) parts.push(`suites failed: ${plan.suitesFailed.join(", ")}`);
  if (plan.snapshotError !== undefined) parts.push(`snapshot unreadable — ${plan.snapshotError}`);
  return `tests-sync: ${parts.join("; ")}`;
}

/** The one finding for the `rows` that are not current, or null for none. Its file is the tests plan, which is there whether or not a snapshot is. */
function stampOf(rows, plan, scopePath) {
  if (rows.length === 0) return null;
  const count = rows.length === 1 ? "1 source file has" : `${rows.length} source files have`;
  return {
    key: STAMP_KEY, severity: "Minor", file: path.posix.relative(scopePath === "." ? "" : scopePath, TESTS_PLAN_FILE), line: 1,
    claim: `${count} no current coverage: ${stampReasons(rows, plan).join(", ")}`,
    evidence: stampEvidence(plan), fix: STAMP_FIX, standsFor: rows.length,
    cited: rows.map((row) => row.path).sort(compareText).map((rel) => ({ path: rel })),
  };
}

/** The tests source's *file* step: keyed findings and bullets from the census's tests section. Its paths are already relative to the audited dir. */
function testsFile(census, scopePath) {
  const tests = census?.tests;
  if (!tests) return { findings: [], notCovered: [] };
  if (tests.planError !== undefined) return { findings: [], notCovered: [`tests-sync plan unusable — tests audited without it: ${tests.planError}`] };
  const { plan } = tests;
  if (!plan) return { findings: [], notCovered: [] };

  const coverage = tests.coverage ?? [];
  const findings = coverage
    .filter((row) => row.state === "below")
    .map((row) => ({ key: `${TESTS_PREFIX}${row.path}`, severity: "Minor", file: row.path, ...belowRowOf(row, plan) }));
  const stamp = stampOf(coverage.filter(isNotCurrent), plan, scopePath);
  if (stamp) findings.push(stamp);
  findings.sort(byFile);

  const fresh = plan.source === "fresh";
  const sha = typeof plan.measured === "string" && plan.measured ? plan.measured.slice(0, 7) : null;
  const notCovered = [];
  if (sha) {
    const tally = `${plan.counts?.covered ?? 0}/${coverage.length} covered`;
    notCovered.push(fresh ? `tests coverage measured fresh at ${sha}: ${tally}` : `tests coverage from .tests-sync/snapshot.json measured at ${sha}: ${tally}`);
    const failed = plan.suitesFailed ?? [];
    if (failed.length) {
      const names = failed.join(", ");
      notCovered.push(fresh
        ? `tests-sync: fresh measure at ${sha} records failed suites: ${names} — coverage treated as unmeasured`
        : `tests-sync: snapshot ${sha} records failed suites: ${names} — coverage treated as unmeasured`);
    }
  } else if (!fresh && plan.snapshotError === undefined) {
    notCovered.push("tests-sync: no snapshot yet");
  }
  return { findings, notCovered };
}

// The settle texts below (and `<source>: duplicate of …` / `left docs scope (…)` in the reconcile loop) are read back by prefix: the board's `verdictOf`
// (client/src/lib/findings.ts) tiles any text starting `docs-sync`, `left docs scope`, `tests-sync` or `deps:`. Keep a new text under its source's prefix, or
// add the prefix there; the contract is the `verification` row of docs/subsystems/run-json.md. A carried outcome's text starts `not re-checked` instead:
// `— <source> unavailable`, or `— coverage is not current` for a measured gap whose file has no current coverage (`stampPriors`).

/** The tests source's settle step for a prior whose key this run did not file: its path's row now, or the plan's absence. */
function testsSettle(p, census) {
  const { plan, coverage = [] } = census.tests;
  if (!plan) return "tests-sync plan removed";
  // Not filed: no row is left that is not current, or the merge found each of them carried by its own gap finding.
  if (p.key === STAMP_KEY) {
    return coverage.some(isNotCurrent) ? "tests-sync: remaining files have their own findings" : "tests-sync: every source file measured";
  }
  const file = p.key?.startsWith(TESTS_PREFIX) ? p.key.slice(TESTS_PREFIX.length) : p.file;
  const row = coverage.find((r) => r.path === file);
  return row?.state === "covered" ? "tests-sync: verified covered" : "tests-sync: no longer in scope";
}

/** The docs source's settle step: verified current (or within budget, for a `docs-budget:` key), missing on disk, left out by its path (`unrecordable`), out
 * of the plan, or the plan gone. */
function docsSettle(p, census, scopePath) {
  const plan = census?.docs?.plan;
  if (!plan) return "docs-sync plan removed";
  const plannedPaths = new Set((census.docs.docs ?? []).map((d) => d.path));
  const rootPath = (file) => (scopePath === "." ? file : `${scopePath}/${file}`);
  const prefix = [KEY_PREFIX, BUDGET_PREFIX].find((x) => p.key?.startsWith(x));
  const docPath = prefix ? p.key.slice(prefix.length) : p.file;
  const missing = `planned-missing: ${rootPath(docPath)} `;
  return plannedPaths.has(docPath) ? (prefix === BUDGET_PREFIX ? "docs-sync: within budget" : "docs-sync: verified current")
    : (plan.violations ?? []).some((line) => line.startsWith(missing)) ? "docs-sync: doc missing"
    : (census.unrecordable ?? []).includes(docPath) ? "docs-sync: path left out of the audit"
    : "docs-sync: no longer planned";
}

/** The keyed sources, in filing order. A census source is unavailable when its section is missing, errored or unusable, or the census is step 0's; the
 * dependencies source when its check did not run. */
const SOURCES = [
  {
    name: "docs-sync", dim: "docs", file: docsFile, settle: docsSettle,
    unavailable: (c) => !c?.docs || c.errors?.docs !== undefined || !c.scope || c.docs.planError !== undefined,
  },
  {
    name: "tests-sync", dim: "tests", file: testsFile, settle: testsSettle,
    unavailable: (c) => !c?.tests || c.errors?.tests !== undefined || !c.scope || c.tests.planError !== undefined,
  },
  {
    name: "deps", dim: "dependencies",
    file: (census, scopePath, deps) => (deps?.status === "ran" ? { findings: deps.findings, notCovered: deps.notCovered } : { findings: [], notCovered: [] }),
    settle: (p) => (p.key === BEHIND_KEY ? "deps: no direct dependency behind" : "deps: no longer vulnerable or deprecated"),
    unavailable: (census, deps) => deps?.status !== "ran",
  },
];
const sourceOf = (key) => SOURCES.find((s) => s.dim === dimOfKey(key));

/** One *Not covered* bullet for paths the census left out: the count, `one` or `many` as what they are and why, and the first ten; none for no path. */
function leftOutBullet(paths = [], one, many) {
  if (paths.length === 0) return [];
  const more = paths.length > LEFT_OUT_SHOWN ? ` (+${paths.length - LEFT_OUT_SHOWN} more)` : "";
  return [`${paths.length} ${paths.length === 1 ? one : many}: ${paths.slice(0, LEFT_OUT_SHOWN).map(pathSpan).join(", ")}${more}`];
}

/** The bullets for the files whose paths the run cannot record (`census.unrecordable`) and the folders left out by name (`census.skippedDirs`). */
function leftOutBullets(census) {
  return [
    ...leftOutBullet(
      census?.unrecordable,
      "file not audited: its path cannot be recorded by the run",
      "files not audited: their paths cannot be recorded by the run",
    ),
    ...leftOutBullet(
      census?.skippedDirs,
      "folder not audited, taken for build output or vendored code by its name",
      "folders not audited, taken for build output or vendored code by their names",
    ),
  ];
}

/**
 * The *file* step: keyed findings and the report's *Not covered* bullets from each source whose dimension runs — docs, tests, dependencies — after the
 * census's own bullets for the files and folders it left out, whatever runs. Pure.
 * @param {{ census: object, scopePath?: string, dims?: object, deps?: object | null }} input  `scopePath` is scope.json's: the audited directory relative
 *   to the git root, "." at the top; `dims` is scope.json's `dims`, and when omitted every source runs; `deps` is dependencies.json, when there is one
 * @returns {{ findings: object[], notCovered: string[] }}
 */
export function fileFindings({ census, scopePath = ".", dims, deps }) {
  const findings = [];
  const notCovered = leftOutBullets(census);
  for (const source of SOURCES) {
    if (dims && !dims[source.dim]) continue;
    const out = source.file(census, scopePath, deps);
    findings.push(...out.findings);
    notCovered.push(...out.notCovered);
  }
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

/** A prior's fields carried into its outcome (spec §6.4): versions dropped from `cited`, so the run stamps this run's. `standsFor` goes with `cited`, or a
 * carried grouped finding would weigh as one file; a skill version from before `standsFor` carries a stamp without it, and its cited files are the count. */
function priorFields(p) {
  const cited = p.cited?.length ? p.cited.map((c) => ({ path: c.path })) : [{ path: p.file }];
  const standsFor = p.standsFor ?? (p.key === STAMP_KEY ? cited.length : undefined);
  return {
    dimensions: p.dimensions, severity: p.severity, file: p.file, line: p.line, claim: p.claim, evidence: p.evidence ?? "",
    failureScenario: p.failureScenario ?? "", cited, ...(p.fix !== undefined ? { fix: p.fix } : {}), ...(p.key ? { key: p.key } : {}),
    ...(standsFor !== undefined ? { standsFor } : {}),
  };
}

/** A filed entry as a findings.json object; `priorId` when it is an open prior's sighting. */
const fromEntry = (e, priorId) => ({
  dimensions: [dimOfKey(e.key)], severity: e.severity, file: e.file, line: e.line, claim: e.claim, evidence: e.evidence, failureScenario: "",
  verification: "census-verified", cited: e.cited ?? [{ path: e.file }], status: priorId ? "still-open" : "new", key: e.key,
  ...(e.fix !== undefined ? { fix: e.fix } : {}), ...(e.standsFor !== undefined ? { standsFor: e.standsFor } : {}), ...(priorId ? { priorId } : {}),
});

/** A prior's outcome object: its carried fields, then `verification`, `status`, `reason?`, `key?` and `priorId`, in findings.json's field order. */
function outcome(p, { status, verification, reason }) {
  const { key, cited, ...fields } = priorFields(p);
  return { ...fields, verification, cited, status, ...(reason ? { reason } : {}), ...(key ? { key } : {}), priorId: p.id };
}

/**
 * What the priors change about the tests entries, for a run whose coverage was read. An open `tests-sync:` gap on a file that is no longer current is
 * carried, and its file leaves the stamp so no file weighs twice. The stamp's id goes to a `tests-stamp` prior, else to the oldest per-file prior on a file
 * it counts (equal `firstSeen`: the first in the prior record), and the other such priors are its duplicates. Pure.
 * @param {{ open: { p: object, firstSeen: string }[], entries: object[], census: object, scopePath: string }} input  `open` is every prior routed to the
 *   census, in record order
 * @returns {{ entries: object[], gaps: Map<string, string>, stamped: Set<string>, heir: string | undefined }}  `gaps` maps a key to the prior that carries it,
 *   `stamped` holds the ids of the priors the stamp takes over, `heir` the one whose id it keeps
 */
function stampPriors({ open, entries, census, scopePath }) {
  const { plan, coverage = [] } = census.tests;
  const notCurrent = new Map(coverage.filter(isNotCurrent).map((row) => [`${TESTS_PREFIX}${row.path}`, row]));
  const gaps = new Map();
  for (const { p } of open) if (notCurrent.has(p.key) && isGap(p) && !gaps.has(p.key)) gaps.set(p.key, p.id);

  let out = entries;
  if (gaps.size > 0) {
    const rest = [...notCurrent].filter(([key]) => !gaps.has(key)).map(([, row]) => row);
    const stamp = stampOf(rest, plan, scopePath);
    out = [...entries.filter((e) => e.key !== STAMP_KEY), ...(stamp ? [stamp] : [])];
  }
  if (!out.some((e) => e.key === STAMP_KEY)) return { entries: out, gaps, stamped: new Set(), heir: undefined };

  const filed = new Set(out.map((e) => e.key));
  const own = open.filter(({ p }) => p.key === STAMP_KEY);
  const perFile = open.filter(({ p }) => notCurrent.has(p.key) && !gaps.has(p.key) && !filed.has(p.key));
  // The sort is stable, so equal dates keep the record's order.
  const heir = (own[0] ?? [...perFile].sort((a, b) => compareText(a.firstSeen, b.firstSeen))[0])?.p.id;
  return { entries: out, gaps, stamped: new Set([...own, ...perFile].map(({ p }) => p.id)), heir };
}

/**
 * The *merge* step: findings.json with the script's keyed findings and the outcomes of the priors routed to it. Pure.
 * @param {{ findings: object[], filed: { findings: object[] } | null, census: object | undefined, scope: object, routed: object[],
 *   priorRun: { findings: object[] } | null, deps?: object | null }} input  `filed` is census-findings.json and `deps` dependencies.json, each null when the
 *   file is missing
 * @returns {object[]} the new findings.json array
 */
export function mergeFindings({ findings, filed, census, scope, routed, priorRun, deps }) {
  const owned = new Set(routed.filter((r) => OWNED_ROUTES.has(r.route)).map((r) => r.id));
  const kept = findings.filter((f) => !f.key && !(f.priorId !== undefined && owned.has(f.priorId)));
  const ran = (source) => Boolean(scope.dims?.[source.dim]);
  const scopePath = scope.scopePath ?? ".";

  // A skipped *file* step must not read as "every doc verified": with no census-findings.json, each source that ran computes its entries here.
  const computed = filed ? filed.findings ?? [] : fileFindings({ census, scopePath, dims: scope.dims ?? {}, deps }).findings;

  const priors = new Map((priorRun?.findings ?? []).map((p) => [p.id, p]));
  const tests = sourceOf(STAMP_KEY);
  const open = routed.filter((r) => r.route === "census" && priors.has(r.id))
    .map((r) => ({ p: priors.get(r.id), firstSeen: r.firstSeen ?? priors.get(r.id).firstSeen ?? priorRun.date }));
  const { entries, gaps, stamped, heir } = ran(tests) && !tests.unavailable(census, deps)
    ? stampPriors({ open, entries: computed, census, scopePath })
    : { entries: computed, gaps: new Map(), stamped: new Set(), heir: undefined };
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const claimed = new Map(heir === undefined ? [] : [[STAMP_KEY, heir]]); // key → the prior's id that took the key's entry (row 3)
  const added = [];
  for (const r of routed) {
    const p = priors.get(r.id);
    if (!p || !OWNED_ROUTES.has(r.route)) continue;
    if (r.route === "left-scope") {
      added.push(outcome(p, { status: "resolved", verification: "left docs scope (docs-sync plan)" }));
      continue;
    }
    const source = sourceOf(p.key);
    if (!ran(source)) {
      added.push(outcome(p, { status: "carried-not-run", verification: "not re-checked", reason: "dimension not run" }));
    } else if (source.unavailable(census, deps)) {
      added.push(outcome(p, { status: "carried-unchanged", verification: `not re-checked — ${source.name} unavailable` }));
    } else if (gaps.get(p.key) === p.id) {
      added.push(outcome(p, { status: "carried-unchanged", verification: "not re-checked — coverage is not current" }));
    } else if (gaps.has(p.key) || stamped.has(p.id) || claimed.has(p.key)) {
      // `<source>: duplicate of …` — read back by prefix by the board's `verdictOf`, as the settle texts above are. The heir is the stamp itself.
      const of = gaps.get(p.key) ?? (stamped.has(p.id) ? heir : claimed.get(p.key));
      if (p.id !== of) added.push(outcome(p, { status: "resolved", verification: `${source.name}: duplicate of ${of}` }));
    } else if (byKey.has(p.key)) {
      claimed.set(p.key, p.id);
    } else {
      added.push(outcome(p, { status: "resolved", verification: source.settle(p, census, scopePath) }));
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
const writeJson = (file, value) => writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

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
  const deps = readIfThere(path.join(state, "dependencies.json"), null);
  if (command === "file") {
    const census = readJson(path.join(state, "census.json"));
    writeJson(path.join(state, "census-findings.json"), fileFindings({ census, scopePath: scope.scopePath ?? ".", dims: scope.dims, deps }));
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
    deps,
  });
  // The one write rule: an unchanged array leaves the orchestrator's bytes alone, so a second run is a no-op.
  if (!isDeepStrictEqual(merged, findings)) writeJson(findingsFile, merged);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
