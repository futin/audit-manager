import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import * as g from "../grade.mjs";
import { BANDS, gradeDimension, gradeRun, letterOf, overallOf } from "../grade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "grade.mjs");
const NOTE = "severity only: no denominator";

test("constants and bands", () => {
  assert.deepEqual([g.WEIGHT_CRITICAL, g.WEIGHT_IMPORTANT, g.SCORE_DIVISOR, g.CAP_ABOVE_WEAKEST], [10, 3, 10, 15]);
  assert.deepEqual(BANDS, [["A", 90], ["B", 75], ["C", 60], ["D", 45], ["E", 30], ["F", 0]]);
  assert.ok(Object.isFrozen(BANDS));
});

test("anchor table through gradeDimension", () => {
  const L = 100000;
  const cases = [
    [{ C: 0, I: 0, M: 0 }, 100, "A"], [{ C: 0, I: 0, M: 10 }, 91, "A"], [{ C: 0, I: 0, M: 12 }, 89, "B"], [{ C: 0, I: 1, M: 0 }, 77, "B"],
    [{ C: 0, I: 2, M: 0 }, 63, "C"], [{ C: 0, I: 3, M: 0 }, 53, "D"], [{ C: 1, I: 0, M: 0 }, 50, "D"], [{ C: 0, I: 4, M: 0 }, 45, "D"],
    [{ C: 1, I: 1, M: 0 }, 43, "E"], [{ C: 0, I: 5, M: 0 }, 40, "E"], [{ C: 2, I: 0, M: 0 }, 33, "E"], [{ C: 3, I: 0, M: 0 }, 25, "F"],
    [{ C: 10, I: 0, M: 0 }, 9, "F"], [{ C: 0, I: 0, M: 89, loc: 80000 }, 47, "D"], [{ C: 2, I: 0, M: 0, loc: 80000 }, 33, "E"],
  ];
  for (const [c, score, grade] of cases) assert.deepEqual(gradeDimension({ loc: L, ...c }), { score, grade }, JSON.stringify(c));
  assert.deepEqual(gradeDimension({ C: 0, I: 0, M: 5, loc: undefined }), { score: 100, grade: "A", note: NOTE });
  assert.deepEqual(gradeDimension({ C: 0, I: 0, M: 5, loc: 0 }), { score: 100, grade: "A", note: NOTE });
});

test("half rounds up: penalty 6 → 62.5 → 63", () => {
  assert.equal(g.scoreOf(6), 63);
  assert.equal(g.dimensionPenalty({ C: 0, I: 2, M: 9, loc: 0 }), 6);
});

test("letterOf band edges", () => {
  const cases = [[29, "F"], [30, "E"], [44, "E"], [45, "D"], [59, "D"], [60, "C"], [74, "C"], [75, "B"], [89, "B"], [90, "A"], [0, "F"], [100, "A"]];
  for (const [s, l] of cases) assert.equal(letterOf(s), l, String(s));
});

test("overallOf table", () => {
  const E = (scores) => scores.map((s, i) => [`d${i}`, s]);
  assert.deepEqual(overallOf(E([100, 100, 100, 100, 100, 100, 100, 50])), { overallScore: 65, overall: "C", heldBy: "d7" });
  const ixray = ["architecture", "fe-be", "db", "runtime", "tests", "docs", "bugs", "security"].map((d, i) => [d, [49, 91, 52, 52, 52, 79, 37, 99][i]]);
  assert.deepEqual(overallOf(ixray), { overallScore: 52, overall: "D", heldBy: "bugs" });
  assert.deepEqual(overallOf(E([77, 63])), { overallScore: 70, overall: "C" });
  assert.deepEqual(overallOf(E([100, 70])), { overallScore: 85, overall: "B" });
  assert.deepEqual(overallOf(E([40])), { overallScore: 40, overall: "E" });
  assert.deepEqual(overallOf([]), { overallScore: null, overall: null });
});

test("overallOf tie: heldBy is the first lowest in the order given", () => {
  assert.deepEqual(overallOf([["a", 100], ["b", 40], ["c", 100], ["d", 40], ["e", 100]]), { overallScore: 55, overall: "D", heldBy: "b" });
});

test("removed exports are gone", () => {
  for (const n of ["DENSITY_THRESHOLDS", "severityGrade", "densityGrade", "overallGrade"]) assert.equal(g[n], undefined, n);
});

test("gradeRun: source denominator for every dimension, multi-dimension findings, carried-not-run, DIMENSIONS tie-break, no bump", () => {
  const mk = (dimensions, severity, status = "new") => ({ dimensions, severity, status });
  const minors = (dim, n) => Array.from({ length: n }, () => mk([dim], "Minor"));
  const loc = { source: 100000, docs: 10000 };
  const r = gradeRun({ findings: [...minors("docs", 10), ...minors("tests", 10)], dims: ["docs", "tests"], loc });
  assert.equal(r.docs.score, 91);
  assert.equal(r.tests.score, 91);
  assert.ok(!("bump" in r));

  const both = gradeRun({ findings: [mk(["db", "bugs"], "Important"), mk(["bugs"], "Critical", "carried-not-run")], dims: ["db", "bugs"], loc });
  assert.equal(both.db.score, 77);
  assert.equal(both.bugs.score, 77);

  // tie at the lowest with the cap in force; dims passed out of DIMENSIONS order
  const tie = gradeRun({ findings: [mk(["bugs"], "Critical"), mk(["docs"], "Critical")], dims: ["bugs", "docs", "tests", "db", "runtime", "security"], loc });
  assert.equal(tie.heldBy, "docs");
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

test("CLI: one Important in bugs → bugs 77 B; dimensions with no findings score 100 A; no bump", () => {
  const grades = runCli(stateWith([f(["bugs"], "Important")]));
  assert.deepEqual(grades, { bugs: { score: 77, grade: "B" }, docs: { score: 100, grade: "A" }, tests: { score: 100, grade: "A" }, overall: "A", overallScore: 92 });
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
  assert.equal(grades.bugs.score, 53); // 3 Importants = penalty 9
  assert.equal(grades.db.score, 77); // 1 Important = penalty 3
});

test("gradeRun: docs Minors are graded over loc.source, never loc.docs", () => {
  const one = [{ dimensions: ["docs"], severity: "Minor", status: "new" }];
  assert.equal(gradeRun({ findings: one, dims: ["docs"], loc: { source: 20000, docs: 2000 } }).docs.score, 95);
  const noSource = gradeRun({ findings: one, dims: ["docs"], loc: { docs: 2000 } });
  assert.equal(noSource.docs.note, "severity only: no denominator");
});

test("CLI: every dimension uses loc.source, docs included; missing loc → severity only", () => {
  const minors = (dim, n) => Array.from({ length: n }, () => f([dim], "Minor"));
  // 5 Minors: per 10 KLOC that is 5 against source 10000, whatever docs LOC is.
  const grades = runCli(stateWith([...minors("tests", 5), ...minors("docs", 5)]));
  assert.equal(grades.tests.score, Math.round(1000 / 15));
  assert.equal(grades.docs.score, Math.round(1000 / 15));
  assert.equal(grades.docs.score, grades.tests.score);

  const bare = runCli(stateWith(minors("tests", 5), { loc: null, dims: ["tests"] }));
  assert.deepEqual(bare.tests, { score: 100, grade: "A", note: NOTE });
});

test("CLI: no --state → exit 2 with usage, writes nothing", () => {
  const r = spawnSync(process.execPath, [CLI], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: grade\.mjs --state <dir>/);
  const dangling = spawnSync(process.execPath, [CLI, "--state"], { encoding: "utf8" });
  assert.equal(dangling.status, 2);
});

test("CLI: no scope.json → grades exactly the dimensions the findings name", () => {
  const dir = stateWith([f(["bugs"], "Important"), f(["db", "bugs"], "Minor", "resolved")]);
  fs.rmSync(path.join(dir, "scope.json"));
  const grades = runCli(dir);
  assert.deepEqual(Object.keys(grades).filter((k) => !k.startsWith("overall") && k !== "heldBy"), ["bugs", "db"]);
  assert.deepEqual(grades.bugs, { score: 77, grade: "B" });
  assert.deepEqual(grades.db, { score: 100, grade: "A" });
});

test("CLI: no findings.json → exit 1, names the missing file, writes no grades.json", () => {
  const dir = stateWith([]);
  fs.rmSync(path.join(dir, "findings.json"));
  const r = spawnSync(process.execPath, [CLI, "--state", dir], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `grade: ${path.join(dir, "findings.json")} is missing\n`);
  assert.equal(fs.existsSync(path.join(dir, "grades.json")), false);
});

test("CLI: no findings.json → an older grades.json keeps its bytes", () => {
  const dir = stateWith([]);
  fs.rmSync(path.join(dir, "findings.json"));
  fs.writeFileSync(path.join(dir, "grades.json"), '{"old":  true}');
  const r = spawnSync(process.execPath, [CLI, "--state", dir], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(path.join(dir, "grades.json"), "utf8"), '{"old":  true}');
});

test("CLI: an empty findings.json is a clean audit → 100 A for each dimension in scope", () => {
  const A = { score: 100, grade: "A" };
  assert.deepEqual(runCli(stateWith([], { dims: ["bugs", "docs"] })), { bugs: A, docs: A, overall: "A", overallScore: 100 });
});

test("CLI: an unknown flag → exit 2 with usage, writes nothing", () => {
  const dir = stateWith([]);
  const r = spawnSync(process.execPath, [CLI, "--state", dir, "--bogus", "x"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: grade\.mjs/);
  assert.ok(!fs.existsSync(path.join(dir, "grades.json")));
});

test("a deferred Important still costs three penalty points", () => {
  const grades = runCli(stateWith([f(["bugs"], "Important", "carried-deferred")], { dims: ["bugs"] }));
  assert.equal(grades.bugs.score, 77);
});

test("dependencies on a 22,000-line repo: 1 Important and 4 Minors → penalty 4.82, score 67, C", () => {
  const counts = { C: 0, I: 1, M: 4, loc: 22000 };
  assert.equal(g.dimensionPenalty(counts).toFixed(2), "4.82");
  assert.deepEqual(gradeDimension(counts), { score: 67, grade: "C" });
});

// 72 plain Minors and one that stands for 212 files, beside one Important: the input the score tests of a grouped Minor share.
const grouped = (standsFor) => [
  f(["tests"], "Important"), ...Array.from({ length: 72 }, () => f(["tests"], "Minor")), { ...f(["tests"], "Minor"), ...(standsFor ? { standsFor } : {}) },
];

test("minorsWeighed: a graded Minor weighs standsFor files, else one; counts are unchanged", () => {
  const findings = [
    f(["tests"], "Minor"), f(["tests"], "Minor"), { ...f(["tests"], "Minor"), standsFor: 212 },
    { ...f(["tests"], "Minor", "carried-not-run"), standsFor: 50 }, { ...f(["tests"], "Minor", "resolved"), standsFor: 50 },
    { ...f(["tests"], "Important"), standsFor: 50 }, f(["docs"], "Minor"),
  ];
  assert.equal(g.minorsWeighed(findings, "tests"), 214);
  assert.equal(g.countSeverities(findings, "tests").M, 3);
  assert.equal(g.minorsWeighed(findings, "docs"), 1);
});

test("gradeRun: a grouped Minor scores like the per-file findings it replaces", () => {
  const score = (findings) => gradeRun({ findings, dims: ["tests"], loc: { source: 31660 } }).tests.score;
  assert.equal(score(grouped(212)), 10);
  assert.equal(score([f(["tests"], "Important"), ...Array.from({ length: 284 }, () => f(["tests"], "Minor"))]), 10);
  assert.equal(score(grouped()), 28);
});
