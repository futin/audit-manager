#!/usr/bin/env node
// run.json — the machine-readable record of one /audit run (spec D7; the contract is docs/subsystems/run-json.md). The orchestrator leaves its pieces in $STATE;
// this script assembles them, and render-report.mjs turns the result into the markdown report.
//
// CLI: node runjson.mjs --state <dir> --out <audits/…-audit.json>
//   reads scope.json, coverage-stats.json, priors-routed.json, findings.json, grades.json, census.json, freshness.json, manifest.json,
//   report-extras.json and agents.json from <dir>, counts the paired auditors in its attempts/, sums token cost from the transcripts of the agent ids in
//   agents.json (and of the sessions that dispatched them), validates, and writes <out>. Exits 1 without writing when the run is invalid or a routed prior finding is missing from
//   findings.json (every prior lands somewhere — spec "Dropped findings").
import fs from "node:fs";
import path from "node:path";

import { attemptKeys, loadAttempts } from "./attempt.mjs";
import { writeAuditsFile } from "./audits-write.mjs";
import { findTranscript } from "./checkpoint.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { freshnessBullet } from "./freshness.mjs";
import { gitSafe, isCommitId } from "./git.mjs";
import { countSeverities, findingsPath, minorsWeighed, readFindings } from "./grade.mjs";
import { identityOf } from "./identity.mjs";
import { originsOf } from "./origin.mjs";
import { transcriptUsage } from "./reads.mjs";
import { dimUniverse } from "./record.mjs";
import { parseReportName } from "./report-name.mjs";
import { NOT_REQUESTED, SCHEMA, isNotRequested, validateRun } from "./run-schema.mjs";
import { pathSpan } from "./source-paths.mjs";
import { applyRun, regradeRun, stateOf, validateState } from "./state.mjs";

const STAT_KEYS = ["dispatched", "read", "listed", "changedNotRead", "neverCovered", "oldestCoverage", "readShare"];
const TOP_LANGUAGES = 5;

/**
 * Stable ids: a finding step 4 matched to a prior one (settle.mjs sets `priorId`) keeps that id; every other finding is new and gets
 * `F-<runId>-<n>`, n counting from 1 in report order. Never matched by position here — "same defect" is the auditor's or the orchestrator's call.
 */
export function assignIds(findings, runId) {
  let n = 0;
  return findings.map(({ priorId, ...f }) => ({ ...f, id: priorId ?? `F-${runId}-${++n}` }));
}

/** transcriptUsage summed over several transcripts (each already counted once per message.id): every key adds up except `peakContext`, which is the maximum. */
export function sumUsage(jsonls) {
  const total = { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: 0, toolCalls: 0, peakContext: 0, compacted: 0 };
  for (const jsonl of jsonls) {
    const u = transcriptUsage(jsonl);
    for (const key of Object.keys(total)) total[key] = key === "peakContext" ? Math.max(total[key], u[key]) : total[key] + u[key];
  }
  return total;
}

const byDimensionOrder = (dims) => DIMENSIONS.filter((d) => dims.includes(d)).concat(dims.filter((d) => !DIMENSIONS.includes(d)));

function censusSummary(census) {
  const locByLang = census?.inventory?.locByLang ?? {};
  const topLanguages = Object.entries(locByLang).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP_LANGUAGES);
  const total = Object.values(locByLang).reduce((n, v) => n + v, 0);
  const dc = census?.deadCode;
  const deadCode = census?.errors?.deadCode ? { error: census.errors.deadCode }
    : !dc ? null
    : dc.applicable === false ? { applicable: false, reason: dc.reason }
    : { applicable: true, tools: Object.fromEntries(Object.entries(dc.tools ?? {}).map(([name, t]) => [name, t.status])) };
  return {
    files: census?.inventory?.fileCount ?? null,
    loc: { total, source: census?.loc?.source ?? null, docs: census?.loc?.docs ?? null },
    topLanguages, deadCode, stamps: census?.stamps ?? [],
  };
}

/** One run.json finding from a findings.json entry (ids already assigned). */
function runFinding(f, { versions, firstSeenOf, date }) {
  const cited = (f.cited ?? []).map(({ path: rel }) => (versions[rel] !== undefined ? { path: rel, v: versions[rel] } : { path: rel }));
  return {
    id: f.id, severity: f.severity, dimensions: f.dimensions, file: f.file, line: f.line, claim: f.claim, evidence: f.evidence ?? "",
    failureScenario: f.failureScenario ?? "", verification: f.verification ?? "", status: f.status, ...(f.reason ? { reason: f.reason } : {}),
    firstSeen: f.firstSeen ?? firstSeenOf.get(f.id) ?? date, cited, ...(f.fix !== undefined ? { fix: f.fix } : {}),
    ...(f.key !== undefined ? { key: f.key } : {}), ...(f.standsFor !== undefined ? { standsFor: f.standsFor } : {}),
  };
}

/** The run.json object from the $STATE pieces (see the CLI header). */
export function buildRun({ scope, stats, routed, findings, grades, census, manifest, extras, cost, evidenceId, paired, freshness }) {
  const ran = byDimensionOrder(Object.keys(scope.dims));
  const withIds = assignIds(findings, scope.runId);
  const firstSeenOf = new Map(routed.filter((r) => r.firstSeen).map((r) => [r.id, r.firstSeen]));
  const runFindings = withIds.map((f) => runFinding(f, { versions: scope.versions, firstSeenOf, date: scope.date }));

  const dimensions = {};
  const notCovered = [...(extras.notCovered ?? [])];
  for (const dim of ran) {
    const d = scope.dims[dim];
    const deferred = d.deferred ?? [];
    if (deferred.length) notCovered.push(`${dim} deferred (read budget) — ${deferred.map(pathSpan).join(", ")}`);
    const s = stats[dim] ?? {};
    const g = grades[dim] ?? {};
    const counts = countSeverities(runFindings, dim);
    const weighed = minorsWeighed(runFindings, dim);
    dimensions[dim] = {
      grade: g.grade ?? null, ...(typeof g.score === "number" ? { score: g.score } : {}), ...(g.note ? { note: g.note } : {}), ...counts,
      ...(weighed !== counts.M ? { minorsWeighed: weighed } : {}),
      ...(extras.cardNotes?.[dim] ? { summary: extras.cardNotes[dim] } : {}),
      buckets: {
        inScope: dimUniverse(scope, dim).size,
        changed: d.changed.length, dependents: d.dependents.length, sample: d.sample.length, skipped: d.skipped.length,
        unread: (d.unread ?? []).length, stale: (d.stale ?? []).length, deferred: deferred.length,
        ...Object.fromEntries(STAT_KEYS.map((k) => [k, s[k] ?? null])), sampleOldest: d.sampleOldest ?? null,
      },
    };
  }
  const stale = freshnessBullet(freshness, scope.commit);
  if (stale) notCovered.push(stale);
  // A reason that reads "not requested" is written as the constant; a dimension neither run nor named is one nobody asked for.
  // An empty or non-string reason would fail validateState (a not-applicable entry needs one), so it gets a placeholder instead of blocking the write.
  const skipReason = (reason) => (isNotRequested(reason) ? NOT_REQUESTED : typeof reason === "string" && reason.trim() !== "" ? reason : "skipped (no reason recorded)");
  const skippedDims = Object.fromEntries(Object.entries(extras.skippedDims ?? {}).map(([dim, reason]) => [dim, skipReason(reason)]));
  for (const dim of DIMENSIONS) if (!(dim in scope.dims) && !(dim in skippedDims)) skippedDims[dim] = NOT_REQUESTED;
  return {
    schema: SCHEMA, runId: scope.runId, ...(evidenceId !== undefined ? { evidenceId } : {}), repo: typeof manifest.repo === "string" ? identityOf(manifest.repo) : manifest.repo, scope: scope.scopePath ?? ".", commit: scope.commit, date: scope.date, tier: manifest.tier,
    serial: manifest.serial === true, ...(paired ? { paired } : {}),
    mode: Object.fromEntries(ran.map((dim) => [dim, { mode: scope.dims[dim].mode, ...(scope.dims[dim].reason ? { reason: scope.dims[dim].reason } : {}) }])),
    dims: { run: ran, skipped: byDimensionOrder(Object.keys(skippedDims)).map((dim) => ({ dim, reason: skippedDims[dim] })) },
    priorReport: extras.priorReport ?? null, reportPath: extras.reportPath ?? null,
    overall: {
      grade: grades.overall ?? null, bump: false, score: typeof grades.overallScore === "number" ? grades.overallScore : null,
      ...(grades.heldBy ? { heldBy: grades.heldBy } : {}),
    },
    census: censusSummary(census), notCovered, unparsed: extras.unparsed ?? [],
    dimensions, findings: runFindings, cost,
  };
}

/** How many auditors filled the shards of two dimensions, both accepted. Counted from what was saved: the manifest only says what was asked for. */
function pairedAuditors(state) {
  return loadAttempts(state).filter((a) => a.agent.role === "auditor" && a.pairKey && attemptKeys(a).every((k) => k.accepted)).length;
}

/**
 * The `agentType` in the `agent-<id>.meta.json` beside an agent's transcript; null for a missing transcript or meta file, bad JSON, or a non-string or
 * empty type.
 */
function agentTypeOf(id) {
  const file = findTranscript(id);
  if (!file) return null;
  try {
    const type = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8"))?.agentType;
    return typeof type === "string" && type !== "" ? type : null;
  } catch {
    return null;
  }
}

/** The one type the non-null entries share, "mixed" when they differ, undefined when there are none. */
export function auditorAgentOf(types) {
  const distinct = [...new Set(types.filter((t) => t !== null))];
  return distinct.length === 0 ? undefined : distinct.length === 1 ? distinct[0] : "mixed";
}

/**
 * The transcript of the session that dispatched a subagent: `<projects>/<project>/<session>/subagents/agent-<id>.jsonl` belongs to
 * `<projects>/<project>/<session>.jsonl`. Null for a path that is not directly inside a `subagents` folder.
 */
export function parentSessionOf(transcript) {
  const dir = path.dirname(transcript);
  return path.basename(dir) === "subagents" ? path.dirname(dir) + ".jsonl" : null;
}

/**
 * Token cost of the run's agents, and of the orchestrating session(s) that dispatched them: `orchestrator` sums each distinct parent session transcript
 * of an auditor or skeptic once (a resumed run has two), and is absent when none exists on disk (a Codex run, a moved transcript). It is a snapshot of that
 * session as of this script's run, so the steps after it are not counted (docs/subsystems/run-json.md §Cost).
 */
function agentCost(agents) {
  const auditors = agents.auditors ?? [];
  const skeptics = agents.skeptics ?? [];
  const files = new Map();
  for (const id of [...auditors, ...skeptics]) {
    if (files.has(id)) continue;
    const file = findTranscript(id);
    if (!file) process.stderr.write(`runjson: no transcript for agent ${id}; its tokens are not counted\n`);
    files.set(id, file);
  }
  const usageOf = (ids) => sumUsage(ids.map((id) => (files.get(id) ? fs.readFileSync(files.get(id), "utf8") : "")));
  const parents = [...new Set([...files.values()].filter(Boolean).map(parentSessionOf).filter(Boolean))].filter((p) => fs.existsSync(p));
  const auditorAgent = auditorAgentOf(auditors.map(agentTypeOf));
  return {
    agents: auditors.length + skeptics.length, auditors: usageOf(auditors), skeptics: usageOf(skeptics),
    ...(auditorAgent === undefined ? {} : { auditorAgent }),
    ...(parents.length ? { orchestrator: sumUsage(parents.map((p) => fs.readFileSync(p, "utf8"))) } : {}),
  };
}

/**
 * The other records in the folder of `outPath`, read by the board's reader rules (server/src/records/reader.ts): a name `parseReportName` accepts with the
 * json extension, a regular file, schema 1, passing `validateRun` and `validateState`. `outPath` itself is never one, so a retry does not fold its
 * earlier self.
 * @returns {Array<{ file: string, run: object }>}
 */
export function siblingRecords(outPath) {
  const dir = path.dirname(outPath);
  const self = path.resolve(outPath);
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    if (parseReportName(name)?.ext !== "json" || path.resolve(dir, name) === self) continue;
    try {
      const file = path.join(dir, name);
      if (!fs.lstatSync(file).isFile()) continue;
      const run = JSON.parse(fs.readFileSync(file, "utf8"));
      if (run === null || typeof run !== "object" || Array.isArray(run) || run.schema !== 1) continue;
      if (validateRun(run).length > 0 || validateState(run).length > 0) continue;
      records.push({ file: name, run });
    } catch {
      // unreadable or not JSON: not a record
    }
  }
  return records;
}

/**
 * How many of `files` (a dimension's census scope list) changed between two commits, by `git diff --name-only --relative`; null when the repo has no git,
 * either commit is not a commit id (`isCommitId`: the entry's comes from a record in the checkout), there is no file list, or git fails. `-z` gives every
 * path as it is on disk, so it matches the census path.
 */
export function changedSinceOf(repoRoot, entryCommit, runCommit, files) {
  if (!isCommitId(entryCommit) || !isCommitId(runCommit) || !Array.isArray(files)) return null;
  try {
    const out = gitSafe(repoRoot, ["diff", "--name-only", "-z", "--relative", "--end-of-options", entryCommit, runCommit, "--"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const scope = new Set(files);
    return out.split("\0").filter((p) => p !== "" && scope.has(p)).length;
  } catch {
    return null;
  }
}

/**
 * The deep run's evidence identity from `$STATE/evidence-id.txt` (state-owner.mjs writes it once), trimmed; undefined on a quick run or without the file.
 * Never created here, and not checked here either: validateRun refuses a malformed one, so the record is not written.
 */
function evidenceIdOfState(state, manifest) {
  if (manifest.tier !== "deep") return undefined;
  try {
    return fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
  } catch {
    return undefined;
  }
}

/** What `freshness.mjs check` left in `$STATE`; undefined without the file or when it does not parse: a broken one never blocks the record. */
function freshnessOfState(state) {
  try {
    return JSON.parse(fs.readFileSync(path.join(state, "freshness.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" }, out: { type: "string" } });
  const state = args?.values.state;
  const out = args?.values.out;
  if (!state || !out) {
    process.stderr.write("usage: runjson.mjs --state <dir> --out <audits/…-audit.json>\n");
    return 2;
  }
  const read = (name, fallback) => {
    const file = path.join(state, name);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
  };
  const scope = read("scope.json");
  if (!scope) {
    process.stderr.write(`runjson: ${path.join(state, "scope.json")} is missing\n`);
    return 1;
  }
  const findings = readFindings(state);
  if (findings === undefined) {
    process.stderr.write(`runjson: ${findingsPath(state)} is missing\n`);
    return 1;
  }
  const rawCensus = read("census.json", {});
  const manifest = read("manifest.json", {});
  const run = buildRun({
    scope, stats: read("coverage-stats.json", {}), routed: read("priors-routed.json", []), findings,
    grades: read("grades.json", {}), census: rawCensus, manifest, extras: read("report-extras.json", {}),
    cost: agentCost(read("agents.json", {})),
    evidenceId: evidenceIdOfState(state, manifest), paired: pairedAuditors(state), freshness: freshnessOfState(state),
  });
  // A retry that wrote another report path leaves its earlier self in the folder: that record is the same run, so it never counts as a sibling.
  const before = stateOf(siblingRecords(out).filter((s) => s.run.runId !== run.runId));
  const baselines = Object.fromEntries(Object.entries(before?.dims ?? {}).filter(([, e]) => e.status === "measured").map(([dim, e]) => [dim, e.commit]));
  // The audited checkout itself: `run.repo` names the main one even when a linked worktree was audited.
  originsOf({ repo: manifest.repo, findings: run.findings, baselines }).forEach((origin, i) => {
    if (origin) run.findings[i].origin = origin;
  });
  const repoState = applyRun(before, regradeRun(run).run);
  for (const [dim, entry] of Object.entries(repoState.dims)) {
    if (entry.status !== "measured" || entry.runId === run.runId) continue;
    repoState.dims[dim] = { ...entry, changedSince: changedSinceOf(run.repo, entry.commit, run.commit, rawCensus?.scope?.[dim]?.files ?? null) };
  }
  run.state = repoState;
  const ids = new Set(run.findings.map((f) => f.id));
  const dropped = read("priors-routed.json", []).map((r) => r.id).filter((id) => !ids.has(id));
  // assignIds copies a priorId to id unchecked, so two findings claiming one prior would share an id. Checked here, not in validateRun, which also
  // decides which records already written are readable.
  const seen = new Set();
  const repeated = new Set(run.findings.map((f) => f.id).filter((id) => seen.has(id) || !seen.add(id)));
  const errors = [
    ...validateRun(run), ...validateState(run),
    ...(dropped.length ? [`prior finding(s) routed but missing from findings.json: ${dropped.join(", ")}`] : []),
    ...(repeated.size ? [`priorId used by more than one finding: ${[...repeated].join(", ")}`] : []),
  ];
  if (errors.length) {
    process.stderr.write(`runjson: not written:\n${errors.map((e) => `  - ${e}`).join("\n")}\n`);
    return 1;
  }
  try {
    writeAuditsFile(out, `${JSON.stringify(run, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`runjson: not written: ${err.message}\n`);
    return 1;
  }
  process.stdout.write(`${out}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
