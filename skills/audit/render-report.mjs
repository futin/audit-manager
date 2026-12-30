#!/usr/bin/env node
// Renders a run.json (docs/subsystems/run-json.md) as the markdown report of SKILL.md §6, plus the Coverage section and Mode header of spec D8.
//
// Built by concatenation only: finding text quotes shell all the time, and a `String.prototype.replace` with it as the replacement would read `` $` ``
// and `$&` as patterns (SKILL.md §6).
//
// CLI: node render-report.mjs <run.json>   prints the markdown.
import fs from "node:fs";
import path from "node:path";

import { writeAuditsFile } from "./audits-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS, isScriptDim } from "./dimensions.mjs";
import { CAP_ABOVE_WEAKEST } from "./grade.mjs";
import { PRIOR_OPEN_STATUSES } from "./run-schema.mjs";
import { measuredAll } from "./state.mjs";

const SEVERITY_ORDER = ["Critical", "Important", "Minor"];
const NONE = "None.";

const num = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US"));
const cell = (v) => (v === null || v === undefined ? "—" : String(v));
const cellText = (s) => String(s).replace(/\|/g, "\\|");
const dimLabel = (f) => f.dimensions.join("+");
const where = (f) => `\`${f.file}:${f.line}\``;
const dimIndex = (d) => (DIMENSIONS.includes(d) ? DIMENSIONS.indexOf(d) : DIMENSIONS.length);

/** Step 4's rank: severity, then the fixed dimension order (stable otherwise). */
const ranked = (findings) =>
  [...findings].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || dimIndex(a.dimensions[0]) - dimIndex(b.dimensions[0]));
const table = (header, rows) => (rows.length === 0 ? NONE : [header, header.replace(/[^|]+/g, "---"), ...rows].join("\n"));
const fiveField = (f) => `${f.severity} | ${dimLabel(f)} | ${f.file}:${f.line} | ${f.claim} | ${f.evidence}`;

/** `- **Mode:** …` (spec D8). <D> and <S> sum file × dimension pairs over the dimensions that ran delta. */
export function modeLine(run) {
  const deferred = run.dims.run.reduce((n, dim) => n + (run.dimensions[dim]?.buckets?.deferred ?? 0), 0);
  return modeSummary(run) + (deferred ? `; ${num(deferred)} deferred to a later run (read budget)` : "");
}

function modeSummary(run) {
  const ran = run.dims.run;
  const delta = ran.filter((dim) => run.mode[dim]?.mode === "delta");
  if (delta.length > 0) {
    const sum = (key) => delta.reduce((n, dim) => n + (run.dimensions[dim]?.buckets?.[key] ?? 0), 0);
    const oldest = delta.map((dim) => run.dimensions[dim]?.buckets?.sampleOldest).filter(Boolean).sort()[0];
    const sample = oldest ? `sample reached coverage dated ${oldest}` : "sample empty";
    return `- **Mode:** delta — ${num(sum("dispatched"))} files dispatched of ${num(sum("inScope"))} in scope; ${sample}`;
  }
  // A script dimension is always full for its own reason, so it speaks only when it ran alone.
  const audited = ran.filter((dim) => !isScriptDim(dim));
  const reasons = [...new Set((audited.length > 0 ? audited : ran).map((dim) => run.mode[dim]?.reason).filter(Boolean))];
  if (reasons.length === 1 && reasons[0] === "requested") return "- **Mode:** full (requested)";
  return reasons.length ? `- **Mode:** full — ${reasons.join("; ")}` : "- **Mode:** full";
}

function deadCodeLine(dc) {
  if (!dc) return null;
  if (dc.error) return `- **dead-code tools:** measurement failed — ${dc.error}`;
  if (dc.applicable === false) return "- **dead-code tools:** n/a — no package.json";
  const tools = Object.entries(dc.tools ?? {});
  const line = tools.map(([name, status]) => (status === "untrusted" ? `${name} skipped: untrusted checkout` : `${name} ${status}`)).join(", ");
  const hint = tools.some(([, status]) => status === "not-installed") ? " · install knip / jscpd for measured dead code" : "";
  return `- **dead-code tools:** ${line}${hint}`;
}

function header(run) {
  const c = run.census ?? {};
  const langs = (c.topLanguages ?? []).map(([lang, loc]) => `${lang} ${num(loc)}`).join(", ");
  const skipped = run.dims.skipped.length ? run.dims.skipped.map((s) => `${s.dim} (${s.reason})`).join(", ") : "none";
  const prior = run.priorReport ? `[${path.basename(run.priorReport)}](${path.basename(run.priorReport)})` : "first audit";
  return [
    `# Audit — ${path.basename(run.repo ?? "repo")} — ${run.date}`,
    "",
    `- **Tier:** ${run.tier}${run.serial ? " · serial" : ""}${run.paired ? ` · ${run.paired} paired auditor${run.paired === 1 ? "" : "s"}` : ""}`,
    modeLine(run),
    `- **Dimensions run:** ${run.dims.run.join(", ")} · **skipped:** ${skipped}`,
    `- **Census:** ${num(c.files)} files, ${num(c.loc?.total)} LOC${langs ? ` · ${langs}` : ""}`,
    deadCodeLine(c.deadCode),
    `- **Prior report:** ${prior}`,
    ...(c.stamps ?? []).map((stamp) => `- **${stamp}**`),
  ].filter((l) => l !== null).join("\n");
}

/** `B 77`; an old record has no score, so just the letter. */
const gradeCell = (d) => (Number.isInteger(d.score) && d.grade ? `${d.grade} ${d.score}` : cell(d.grade));

/** `0 / 1 / 73`, with what the Minors weigh when the record says that is not their count. */
const countsCell = (d) => `${d.C} / ${d.I} / ${d.M}${d.minorsWeighed === undefined ? "" : ` (weighs ${d.minorsWeighed})`}`;

/** Whether the report tells new findings from older ones at all: only when some new finding says where its line came from. */
const showsOrigin = (run) => run.findings.some((f) => f.status === "new" && f.origin);

/** The parts of the `new` findings. A script-filed one is never dated; a part of zero is not named, except introduced. */
function newLine(run) {
  const found = run.findings.filter((f) => f.status === "new");
  const count = (test) => found.filter(test).length;
  const parts = [
    [count((f) => !f.key && f.origin === "introduced"), "introduced since the dimension's last audit"],
    [count((f) => !f.key && f.origin === "older"), "in older code"],
    [count((f) => f.key), "filed by a script"],
    [count((f) => !f.key && !f.origin), "not dated"],
  ].filter(([n], i) => n > 0 || i === 0);
  return `New: ${found.length} — ${parts.map(([n, words]) => `${n} ${words}`).join(", ")}.`;
}

function reportCard(run) {
  const headerDelta = run.dims.run.some((dim) => run.mode[dim]?.mode === "delta");
  const skippedOf = new Map(run.dims.skipped.map((s) => [s.dim, s.reason]));
  const all = [...run.dims.run, ...skippedOf.keys()].sort((a, b) => dimIndex(a) - dimIndex(b));
  const rows = all.map((dim) => {
    if (skippedOf.has(dim)) return `| ${dim} | — | — | ${cellText(skippedOf.get(dim))} |`;
    const d = run.dimensions[dim];
    const m = run.mode[dim];
    const modeNote = headerDelta && m?.mode === "full" ? (m.reason === "requested" ? "full (requested)" : `full — ${m.reason}`) : null;
    const note = [modeNote, d.note, d.summary].filter(Boolean).join("; ");
    return `| ${dim} | ${gradeCell(d)} | ${countsCell(d)} | ${cellText(note)} |`;
  });
  const { grade, score, heldBy } = run.overall ?? {};
  let overall = `**Overall: ${grade === null || grade === undefined ? "—" : score === null || score === undefined ? grade : `${grade} ${score}`}.**`;
  const held = heldBy ? run.dimensions[heldBy]?.score : undefined;
  if (held !== undefined) {
    const scores = run.dims.run.map((dim) => run.dimensions[dim]?.score).filter((n) => Number.isInteger(n));
    const mean = Math.round(scores.reduce((sum, n) => sum + n, 0) / scores.length);
    overall += ` The average is ${mean}; the overall is held to ${CAP_ABOVE_WEAKEST} points above the weakest dimension, ${heldBy} (${held}).`;
  }
  const split = showsOrigin(run) ? `\n\n${newLine(run)}` : "";
  return `${table("| Dimension | Grade | C / I / M | Note |", rows)}\n\n${overall}${split}`;
}

function coverage(run) {
  const header = "| Dimension | In scope | Changed | Dependents | Unread | Stale | Sample | Skipped | Deferred | Dispatched | Read | Listed | Changed, not read | Never covered | Oldest coverage | Read share |";
  const rows = run.dims.run.map((dim) => {
    const b = run.dimensions[dim]?.buckets ?? {};
    const share = b.readShare === null || b.readShare === undefined ? "—" : `${Math.round(b.readShare * 100)}%`;
    const cols = [b.inScope, b.changed, b.dependents, b.unread, b.stale, b.sample, b.skipped, b.deferred,
      b.dispatched, b.read, b.listed, b.changedNotRead, b.neverCovered].map(num);
    return `| ${dim} | ${cols.join(" | ")} | ${cell(b.oldestCoverage)} | ${share} |`;
  });
  return table(header, rows);
}

const runDate = (runId) => `${runId.slice(0, 4)}-${runId.slice(4, 6)}-${runId.slice(6, 8)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The body of `## State after this run`: the repo's overall and one row per dimension the state holds, or one line when this run measured everything. */
function stateSection(run) {
  const state = run.state;
  if (measuredAll(state, run)) return "Same as this run's overall: this run measured every applicable dimension.";
  const measured = DIMENSIONS.filter((d) => state.dims[d]?.status === "measured");
  const built = `built from ${plural(state.basis.length, "run")}`;
  const { grade, score, heldBy } = state.overall;
  let line;
  if (measured.length === 0) line = `**Overall: —** · no dimension scored yet · ${built}.`;
  else {
    const average = Math.round(measured.reduce((n, d) => n + state.dims[d].score, 0) / measured.length);
    line = heldBy
      ? `**Overall: ${grade} ${score}**, capped by ${heldBy} (${state.dims[heldBy].score} + ${CAP_ABOVE_WEAKEST}) · average ${average} · ${built}.`
      : `**Overall: ${grade} ${score}** · average of ${plural(measured.length, "dimension")} · ${built}.`;
  }
  const rows = DIMENSIONS.filter((d) => state.dims[d]).map((d) => {
    const e = state.dims[d];
    return e.status === "measured"
      ? `| ${d} | ${e.grade} | ${e.score} | ${runDate(e.runId)} | ${cell(e.tier)} |`
      : `| ${d} | — | — | not applicable: ${cellText(e.reason)} | — |`;
  });
  return `${line}\n\n${table("| Dimension | Grade | Score | Measured | Tier |", rows)}`;
}

/** The Critical and Important entries. A script-filed finding has no failure scenario, so it gets no line for one. */
const entries = (findings) =>
  findings.length === 0 ? NONE
    : findings
      .map((f) => [fiveField(f), f.failureScenario && `**Failure scenario:** ${f.failureScenario}`, `**Verification:** ${f.verification}`,
        f.origin && `**Origin:** ${f.origin}`].filter(Boolean).join("\n\n"))
      .join("\n\n");

/** The new Minor findings, with an `Origin` column when the report tells new from older. */
function minorTable(findings, withOrigin) {
  const header = `| Severity | Dimension | file:line | Claim |${withOrigin ? " Origin |" : ""}`;
  return table(header, findings.map((f) => `| Minor (${f.key ? "census-verified" : "unverified"}) | ${dimLabel(f)} | ${where(f)} | ${cellText(f.claim)} |${
    withOrigin ? ` ${f.origin ?? "–"} |` : ""}`));
}

function stillOpenStatus(f) {
  if (f.status === "still-open") return "re-checked";
  // A keyed finding is a script's: carried-unchanged means its checker (docs-sync, tests-sync or the dependency check) was unavailable, and says so.
  if (f.status === "carried-deferred") return "not re-checked — over this run's read budget";
  if (f.status === "carried-unchanged") return f.key ? f.verification : "not re-checked — file unchanged";
  return `not re-checked — ${f.reason}`;
}

/** Resolved outcomes the census script writes that a reader cannot infer from the claim; every other resolved row prints its claim alone. */
const RESOLVED_NOTES = new Set(["left docs scope (docs-sync plan)", "docs-sync plan removed", "tests-sync plan removed"]);
const resolvedClaim = (f) => (RESOLVED_NOTES.has(f.verification) ? `${f.claim} — ${f.verification}` : f.claim);

function refuted(run) {
  const parts = ranked(run.findings.filter((f) => f.status === "refuted")).map((f) => `${fiveField(f)}\n\n**Refutation:** ${f.verification}`);
  for (const line of run.unparsed ?? []) parts.push(`unparsed — ${line}`);
  return parts.length ? parts.join("\n\n") : NONE;
}

export function renderReport(run) {
  const of = (status, severity) => ranked(run.findings.filter((f) => f.status === status && (!severity || f.severity === severity)));
  const sections = [
    ["Report card", reportCard(run)],
    ...(run.state ? [["State after this run", stateSection(run)]] : []),
    ["Coverage", coverage(run)],
    ["Critical findings", entries(of("new", "Critical"))],
    ["Important findings", entries(of("new", "Important"))],
    ["Minor findings", minorTable(of("new", "Minor"), showsOrigin(run))],
    ["Still open from last audit", table("| Severity | Dimension | file:line | Claim | Status |",
      ranked(run.findings.filter((f) => PRIOR_OPEN_STATUSES.has(f.status)))
        .map((f) => `| ${f.severity} | ${dimLabel(f)} | ${where(f)} | ${cellText(f.claim)} | ${stillOpenStatus(f)} |`))],
    ["Resolved since last audit", table("| Severity | Dimension | file:line | Claim |",
      of("resolved").map((f) => `| ${f.severity} | ${dimLabel(f)} | ${where(f)} | ${cellText(resolvedClaim(f))} |`))],
    ["Refuted", refuted(run)],
    ["Not covered", (run.notCovered ?? []).length ? run.notCovered.map((b) => `- ${b}`).join("\n") : NONE],
  ];
  return `${header(run)}\n${sections.map(([title, body]) => `\n## ${title}\n\n${body}\n`).join("")}`;
}

/** Prints the report to stdout, or with `--out <md>` writes it there through writeAuditsFile (never through a symlink) and prints the path. */
function main(argv) {
  const args = parseCli(argv, { out: { type: "string" } });
  if (!args || args.positionals.length !== 1) {
    process.stderr.write("usage: render-report.mjs <run.json> [--out <report.md>]\n");
    return 2;
  }
  const md = renderReport(JSON.parse(fs.readFileSync(args.positionals[0], "utf8")));
  const out = args.values.out;
  if (out === undefined) {
    process.stdout.write(md);
    return 0;
  }
  try {
    writeAuditsFile(out, md);
  } catch (err) {
    process.stderr.write(`render-report: not written: ${err.message}\n`);
    return 1;
  }
  process.stdout.write(`${out}\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
