#!/usr/bin/env node
// Per-dimension grades on two ladders (spec D6): the severity ladder over Criticals and Importants, and the Minor-density ladder over Minors per
// 10 KLOC. A dimension gets the worse of the two; the overall grade and its one-letter bump follow SKILL.md §5 unchanged.
//
// CLI: node grade.mjs --state <dir>   reads <dir>/findings.json, <dir>/census.json (loc) and <dir>/scope.json (the dimensions that ran),
//                                     writes <dir>/grades.json = { [dim]: { grade, note? }, overall, bump }.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LADDER = ["A", "B", "C", "D", "F"];
const worse = (a, b) => (LADDER.indexOf(a) >= LADDER.indexOf(b) ? a : b);

/** Today's ladder without its 1·M term: score = 10·C + 3·I; A = 0 · B ≤ 2 · C ≤ 6 · D ≤ 12 · F > 12. B is unreachable — intended (spec D6). */
export function severityGrade(C, I) {
  const score = 10 * C + 3 * I;
  if (score === 0) return "A";
  if (score <= 2) return "B";
  if (score <= 6) return "C";
  if (score <= 12) return "D";
  return "F";
}

// Upper bounds (inclusive) in Minors per 10 KLOC; A is exactly zero Minors, above D is F.
//
// The values are today's 1·M ladder (B ≤ 2 · C ≤ 6 · D ≤ 12) read per 10 KLOC instead of per repo: a 10 KLOC repo grades exactly as it did before
// the split, a bigger repo is allowed proportionally more Minors, and the numbers stay ones a reader of SKILL.md §5 already knows.
// Acceptance (spec D6), measured 2026-11-30 on the dashboard tree the 2026-11-29 report audited: tests 21 Minors over 66,683 source lines = 3.1 per
// 10 KLOC → C; docs 13 Minors over 22,175 doc lines = 5.9 → C. Both were F under the raw count; neither is F here. Halving the thresholds would put both at D — still
// passing the acceptance case, but grading a 66 KLOC repo's 21 test nits the same as a 3-Important dimension, which overstates them.
export const DENSITY_THRESHOLDS = Object.freeze({ B: 2, C: 6, D: 12 });

/** Minors per 10 KLOC on the density ladder; null when there is no denominator (loc 0 or missing). */
export function densityGrade(minors, loc) {
  if (!Number.isFinite(loc) || loc <= 0) return null;
  if (minors === 0) return "A";
  const density = (minors * 10000) / loc;
  if (density <= DENSITY_THRESHOLDS.B) return "B";
  if (density <= DENSITY_THRESHOLDS.C) return "C";
  if (density <= DENSITY_THRESHOLDS.D) return "D";
  return "F";
}

export function gradeDimension({ C, I, M, loc }) {
  const severity = severityGrade(C, I);
  const density = densityGrade(M, loc);
  if (density === null) return { grade: severity, note: "severity only: no denominator" };
  return { grade: worse(severity, density) };
}

/** Worst grade among the dimensions that ran, bumped one letter when more than one ran and exactly one holds it (never from A; no E). */
export function overallGrade(grades) {
  if (grades.length === 0) return { overall: null, bump: false };
  const worst = grades.reduce(worse);
  const bump = grades.length > 1 && worst !== "A" && grades.filter((g) => g === worst).length === 1;
  return { overall: bump ? LADDER[LADDER.indexOf(worst) - 1] : worst, bump };
}

/** Statuses that describe an open defect in the repo; carried-not-run, resolved and refuted are not graded. */
const GRADED = new Set(["new", "still-open", "carried-unchanged"]);

/** Graded C / I / M counts of one dimension; a finding with several dimensions counts in each. */
export function countSeverities(findings, dim) {
  const counts = { C: 0, I: 0, M: 0 };
  const key = { Critical: "C", Important: "I", Minor: "M" };
  for (const f of findings) if (GRADED.has(f.status) && f.dimensions.includes(dim) && key[f.severity]) counts[key[f.severity]]++;
  return counts;
}

/** grades.json for `dims` from the merged findings. */
export function gradeRun({ findings, dims, loc }) {
  const out = {};
  for (const dim of dims) {
    const { C, I, M } = countSeverities(findings, dim);
    const denominator = dim === "docs" ? loc?.docs : loc?.source;
    out[dim] = gradeDimension({ C, I, M, loc: denominator });
  }
  return { ...out, ...overallGrade(dims.map((d) => out[d].grade)) };
}

const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);

function main(argv) {
  const stateIdx = argv.indexOf("--state");
  const state = stateIdx >= 0 ? argv[stateIdx + 1] : undefined;
  if (!state) {
    process.stderr.write("usage: grade.mjs --state <dir>\n");
    return 2;
  }
  const findings = readJson(path.join(state, "findings.json")) ?? [];
  const loc = readJson(path.join(state, "census.json"))?.loc;
  const scope = readJson(path.join(state, "scope.json"));
  const dims = scope ? Object.keys(scope.dims) : [...new Set(findings.flatMap((f) => f.dimensions))];
  fs.writeFileSync(path.join(state, "grades.json"), `${JSON.stringify(gradeRun({ findings, dims, loc }), null, 2)}\n`);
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
