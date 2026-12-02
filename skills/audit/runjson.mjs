#!/usr/bin/env node
// run.json — the machine-readable record of one /audit run (spec D7; the contract is docs/subsystems/run-json.md). The orchestrator leaves its pieces in $STATE;
// this script assembles them, and render-report.mjs turns the result into the markdown report.
//
// CLI: node runjson.mjs --state <dir> --out <audits/…-audit.json>
//   reads scope.json, coverage-stats.json, priors-routed.json, findings.json, grades.json, census.json, manifest.json, report-extras.json and
//   agents.json from <dir>, sums token cost from the transcripts of the agent ids in agents.json, validates, and writes <out>. Exits 1 without
//   writing when the run is invalid or a routed prior finding is missing from findings.json (every prior lands somewhere — spec "Dropped findings").
import fs from "node:fs";
import path from "node:path";

import { findTranscript } from "./checkpoint.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { countSeverities } from "./grade.mjs";
import { transcriptUsage } from "./reads.mjs";
import { dimUniverse } from "./record.mjs";

export const SCHEMA = 1;
export const STATUSES = ["new", "still-open", "carried-unchanged", "carried-not-run", "resolved", "refuted"];
export const SEVERITIES = ["Critical", "Important", "Minor"];
export const CARRIED_REASONS = ["dimension not run", "auditor at line cap"];
const STAT_KEYS = ["dispatched", "read", "listed", "changedNotRead", "neverCovered", "oldestCoverage", "readShare"];
const TOP_LANGUAGES = 5;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * `census` absent or null passes; otherwise it is an object whose `loc` is absent, null, or `{ total, source?, docs? }` with `total` a finite number ≥ 0 and
 * `source` / `docs` each absent, null or one. The board renders `loc.total` unguarded, so a record that breaks this is unreadable rather than a blank page.
 */
function censusErrors(census) {
  if (census === undefined || census === null) return [];
  if (!isObject(census)) return ["census must be an object or null"];
  const loc = census.loc;
  if (loc === undefined || loc === null) return [];
  if (!isObject(loc)) return ["census.loc must be an object or null"];
  const errors = [];
  if (!isCount(loc.total)) errors.push("census.loc.total must be a number of at least 0");
  for (const key of ["source", "docs"]) {
    if (loc[key] !== undefined && loc[key] !== null && !isCount(loc[key])) errors.push(`census.loc.${key} must be a number of at least 0 or null`);
  }
  return errors;
}

/** Problems with a run.json, as sentences; empty when it is valid. */
export function validateRun(run) {
  if (!run || typeof run !== "object") return ["run.json is not an object"];
  const errors = [];
  if (run.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${run.schema}`);
  if (typeof run.runId !== "string" || run.runId === "") errors.push("runId is missing");
  if (typeof run.date !== "string") errors.push("date is missing");
  if (!run.dims || !Array.isArray(run.dims.run) || !Array.isArray(run.dims.skipped)) errors.push("dims.run and dims.skipped must be arrays");
  if (!run.dimensions || typeof run.dimensions !== "object") errors.push("dimensions is missing");
  const isScore = (v) => Number.isInteger(v) && v >= 0 && v <= 100;
  for (const [dim, d] of Object.entries(run.dimensions && typeof run.dimensions === "object" ? run.dimensions : {})) {
    if (d?.score !== undefined && !isScore(d.score)) errors.push(`dimensions.${dim}.score must be an integer from 0 to 100`);
  }
  if (run.overall?.score !== undefined && run.overall.score !== null && !isScore(run.overall.score)) {
    errors.push("overall.score must be an integer from 0 to 100 or null");
  }
  if (run.overall?.heldBy !== undefined && typeof run.overall.heldBy !== "string") errors.push("overall.heldBy must be a dimension name");
  errors.push(...censusErrors(run.census));
  if (!Array.isArray(run.findings)) return [...errors, "findings must be an array"];
  run.findings.forEach((f, i) => {
    const at = `finding ${i + 1}${f && f.id ? ` (${f.id})` : ""}`;
    if (!f || typeof f.id !== "string" || f.id === "") errors.push(`${at}: id is missing`);
    if (!STATUSES.includes(f?.status)) errors.push(`${at}: status "${f?.status}" is not one of ${STATUSES.join(" | ")}`);
    if (!SEVERITIES.includes(f?.severity)) errors.push(`${at}: severity "${f?.severity}" is not one of ${SEVERITIES.join(" | ")}`);
    if (!Array.isArray(f?.dimensions) || f.dimensions.length === 0) errors.push(`${at}: dimensions must be a non-empty array`);
    if (f?.status === "carried-not-run" && !CARRIED_REASONS.includes(f.reason)) {
      errors.push(`${at}: a carried-not-run finding needs reason ${CARRIED_REASONS.join(" | ")}`);
    }
  });
  return errors;
}

/**
 * Stable ids: a finding the orchestrator matched to a prior one (§4 Reconcile sets `priorId`) keeps that id; every other finding is new and gets
 * `F-<runId>-<n>`, n counting from 1 in report order. Never matched by position here — "same defect" is the orchestrator's call.
 */
export function assignIds(findings, runId) {
  let n = 0;
  return findings.map(({ priorId, ...f }) => ({ ...f, id: priorId ?? `F-${runId}-${++n}` }));
}

/** transcriptUsage summed over several transcripts (each already counted once per message.id). */
export function sumUsage(jsonls) {
  const total = { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: 0 };
  for (const jsonl of jsonls) {
    const u = transcriptUsage(jsonl);
    for (const key of Object.keys(total)) total[key] += u[key];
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
    ...(f.key !== undefined ? { key: f.key } : {}),
  };
}

/** The run.json object from the $STATE pieces (see the CLI header). */
export function buildRun({ scope, stats, routed, findings, grades, census, manifest, extras, cost }) {
  const ran = byDimensionOrder(Object.keys(scope.dims));
  const withIds = assignIds(findings, scope.runId);
  const firstSeenOf = new Map(routed.filter((r) => r.firstSeen).map((r) => [r.id, r.firstSeen]));
  const runFindings = withIds.map((f) => runFinding(f, { versions: scope.versions, firstSeenOf, date: scope.date }));

  const dimensions = {};
  for (const dim of ran) {
    const d = scope.dims[dim];
    const s = stats[dim] ?? {};
    const g = grades[dim] ?? {};
    dimensions[dim] = {
      grade: g.grade ?? null, ...(typeof g.score === "number" ? { score: g.score } : {}), ...(g.note ? { note: g.note } : {}), ...countSeverities(runFindings, dim),
      ...(extras.cardNotes?.[dim] ? { summary: extras.cardNotes[dim] } : {}),
      buckets: {
        inScope: dimUniverse(scope, dim).size,
        changed: d.changed.length, dependents: d.dependents.length, sample: d.sample.length, skipped: d.skipped.length,
        ...Object.fromEntries(STAT_KEYS.map((k) => [k, s[k] ?? null])), sampleOldest: d.sampleOldest ?? null,
      },
    };
  }
  const skippedDims = extras.skippedDims ?? {};
  return {
    schema: SCHEMA, runId: scope.runId, repo: manifest.repo, scope: scope.scopePath ?? ".", commit: scope.commit, date: scope.date, tier: manifest.tier,
    serial: manifest.serial === true,
    mode: Object.fromEntries(ran.map((dim) => [dim, { mode: scope.dims[dim].mode, ...(scope.dims[dim].reason ? { reason: scope.dims[dim].reason } : {}) }])),
    dims: { run: ran, skipped: byDimensionOrder(Object.keys(skippedDims)).map((dim) => ({ dim, reason: skippedDims[dim] })) },
    priorReport: extras.priorReport ?? null, reportPath: extras.reportPath ?? null,
    overall: {
      grade: grades.overall ?? null, bump: false, score: typeof grades.overallScore === "number" ? grades.overallScore : null,
      ...(grades.heldBy ? { heldBy: grades.heldBy } : {}),
    },
    census: censusSummary(census), notCovered: extras.notCovered ?? [], unparsed: extras.unparsed ?? [],
    dimensions, findings: runFindings, cost,
  };
}

function agentCost(agents) {
  const usageOf = (ids) => sumUsage(ids.map((id) => {
    const file = findTranscript(id);
    if (!file) {
      process.stderr.write(`runjson: no transcript for agent ${id}; its tokens are not counted\n`);
      return "";
    }
    return fs.readFileSync(file, "utf8");
  }));
  const auditors = agents.auditors ?? [];
  const skeptics = agents.skeptics ?? [];
  return { agents: auditors.length + skeptics.length, auditors: usageOf(auditors), skeptics: usageOf(skeptics) };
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
  const run = buildRun({
    scope, stats: read("coverage-stats.json", {}), routed: read("priors-routed.json", []), findings: read("findings.json", []),
    grades: read("grades.json", {}), census: read("census.json", {}), manifest: read("manifest.json", {}), extras: read("report-extras.json", {}),
    cost: agentCost(read("agents.json", {})),
  });
  const ids = new Set(run.findings.map((f) => f.id));
  const dropped = read("priors-routed.json", []).map((r) => r.id).filter((id) => !ids.has(id));
  const errors = [...validateRun(run), ...(dropped.length ? [`prior finding(s) routed but missing from findings.json: ${dropped.join(", ")}`] : [])];
  if (errors.length) {
    process.stderr.write(`runjson: not written:\n${errors.map((e) => `  - ${e}`).join("\n")}\n`);
    return 1;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(run, null, 2)}\n`);
  process.stdout.write(`${out}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
