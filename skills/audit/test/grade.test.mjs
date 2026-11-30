import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DENSITY_THRESHOLDS, densityGrade, gradeDimension, overallGrade, severityGrade } from "../grade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "grade.mjs");

test("severityGrade: 10·C + 3·I on today's ladder", () => {
  const cases = [[0, 0, "A"], [0, 1, "C"], [0, 2, "C"], [0, 3, "D"], [0, 4, "D"], [0, 5, "F"], [1, 0, "D"], [1, 1, "F"]];
  for (const [c, i, g] of cases) assert.equal(severityGrade(c, i), g, `(${c}, ${i})`);
});

test("severityGrade never yields B", () => {
  for (let c = 0; c <= 5; c++) for (let i = 0; i <= 20; i++) assert.notEqual(severityGrade(c, i), "B", `(${c}, ${i})`);
});

test("densityGrade: zero Minors → A; no denominator → null", () => {
  assert.equal(densityGrade(0, 10000), "A");
  assert.equal(densityGrade(4, 0), null);
  assert.equal(densityGrade(4, undefined), null);
  assert.equal(densityGrade(4, null), null);
});

test("densityGrade: Minors per 10 KLOC against DENSITY_THRESHOLDS", () => {
  assert.equal(densityGrade(DENSITY_THRESHOLDS.B, 10000), "B");
  assert.equal(densityGrade(DENSITY_THRESHOLDS.C, 10000), "C");
  assert.equal(densityGrade(DENSITY_THRESHOLDS.D, 10000), "D");
  assert.equal(densityGrade(DENSITY_THRESHOLDS.D + 1, 10000), "F");
  assert.equal(densityGrade(1, 100000), "B"); // 0.1 per 10 KLOC: any Minor at all is below A
});

test("acceptance (spec D6): the 2026-11-29 dashboard report's tests and docs Minors do not grade F", () => {
  // measured 2026-11-30: census.mjs on claude-agents-dashboard at f791402^ (the tree the 2026-11-29 report audited)
  const LOC_SOURCE = 66683;
  const LOC_DOCS = 22175;
  assert.notEqual(densityGrade(21, LOC_SOURCE), "F"); // tests: 21 Minors
  assert.notEqual(densityGrade(13, LOC_DOCS), "F"); // docs: 13 Minors
  assert.notEqual(gradeDimension({ C: 0, I: 0, M: 21, loc: LOC_SOURCE }).grade, "F");
  assert.notEqual(gradeDimension({ C: 0, I: 0, M: 13, loc: LOC_DOCS }).grade, "F");
});

test("gradeDimension takes the worse of the two ladders", () => {
  assert.deepEqual(gradeDimension({ C: 0, I: 1, M: 0, loc: 10000 }), { grade: "C" });
  assert.deepEqual(gradeDimension({ C: 0, I: 0, M: 50, loc: 10000 }), { grade: densityGrade(50, 10000) });
  assert.equal(gradeDimension({ C: 0, I: 0, M: 50, loc: 10000 }).grade, "F");
  assert.deepEqual(gradeDimension({ C: 1, I: 1, M: 0, loc: 10000 }), { grade: "F" });
});

test("gradeDimension without a denominator grades on severity alone and says so", () => {
  assert.deepEqual(gradeDimension({ C: 0, I: 0, M: 5, loc: 0 }), { grade: "A", note: "severity only: no denominator" });
  assert.deepEqual(gradeDimension({ C: 0, I: 1, M: 5, loc: undefined }), { grade: "C", note: "severity only: no denominator" });
});

test("overallGrade: worst; bump one letter when >1 dimension ran and exactly one holds the worst; never from A", () => {
  assert.deepEqual(overallGrade(["A", "D", "B"]), { overall: "C", bump: true });
  assert.deepEqual(overallGrade(["F", "A"]), { overall: "D", bump: true }); // no E
  assert.deepEqual(overallGrade(["D", "D", "A"]), { overall: "D", bump: false });
  assert.deepEqual(overallGrade(["D"]), { overall: "D", bump: false });
  assert.deepEqual(overallGrade(["A", "A"]), { overall: "A", bump: false });
  assert.deepEqual(overallGrade([]), { overall: null, bump: false });
});

function stateWith(findings, { loc = { source: 10000, docs: 2000 }, dims = ["bugs", "docs", "tests"] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grade-"));
  fs.writeFileSync(path.join(dir, "findings.json"), JSON.stringify(findings));
  fs.writeFileSync(path.join(dir, "census.json"), JSON.stringify({ loc }));
  fs.writeFileSync(path.join(dir, "scope.json"), JSON.stringify({ dims: Object.fromEntries(dims.map((d) => [d, {}])) }));
  return dir;
}
const f = (dimensions, severity, status = "new") => ({ dimensions, severity, file: "a.ts", line: 1, claim: "", evidence: "", fix: "", cited: [], status });
const runCli = (dir) => {
  const r = spawnSync(process.execPath, [CLI, "--state", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(path.join(dir, "grades.json"), "utf8"));
};

test("CLI: (C, I, M) = (0, 1, 0) in bugs → bugs.grade C; dimensions with no findings grade A", () => {
  const grades = runCli(stateWith([f(["bugs"], "Important")]));
  assert.deepEqual(grades, { bugs: { grade: "C" }, docs: { grade: "A" }, tests: { grade: "A" }, overall: "B", bump: true });
});

test("CLI: carried-unchanged and still-open count; carried-not-run, resolved and refuted do not; db+bugs counts in both", () => {
  const findings = [
    f(["bugs"], "Important", "carried-unchanged"),
    f(["bugs"], "Important", "still-open"),
    f(["bugs"], "Critical", "carried-not-run"),
    f(["bugs"], "Critical", "resolved"),
    f(["bugs"], "Critical", "refuted"),
    f(["db", "bugs"], "Important"),
  ];
  const grades = runCli(stateWith(findings, { dims: ["bugs", "db"] }));
  assert.equal(grades.bugs.grade, "D"); // 3 Importants = 9
  assert.equal(grades.db.grade, "C"); // 1 Important = 3
});

test("CLI: docs uses loc.docs, every other dimension loc.source; missing loc → severity only", () => {
  const minors = (dim, n) => Array.from({ length: n }, () => f([dim], "Minor"));
  // 5 Minors: per 10 KLOC that is 5 against source 10000, 25 against docs 2000.
  const grades = runCli(stateWith([...minors("tests", 5), ...minors("docs", 5)]));
  assert.equal(grades.tests.grade, densityGrade(5, 10000));
  assert.equal(grades.docs.grade, densityGrade(5, 2000));
  assert.notEqual(grades.tests.grade, grades.docs.grade);

  const bare = runCli(stateWith(minors("tests", 5), { loc: null, dims: ["tests"] }));
  assert.deepEqual(bare.tests, { grade: "A", note: "severity only: no denominator" });
});
