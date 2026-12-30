import assert from "node:assert/strict";
import { test } from "node:test";

import { buildRecord, chainRunIds, orderKey, orderReports, warnings } from "../legacy-chain.mjs";
import { validateRun } from "../run-schema.mjs";

// Inputs are plain objects of legacy-parse's `parseReport` shape, built inline so these tests do not depend on the parser.
// Three distinct dates throughout: predecessor findings were first seen 2026-08-01, the predecessor ran 2026-09-01, this report is 2026-10-01.
const FIRST_SEEN = "2026-08-01";
const PRED_DATE = "2026-09-01";
const DATE = "2026-10-01";
const RUN_ID = "20261001T000000-nogit";
const STATUS_OF = { critical: "new", important: "new", minor: "new", "still-open": "still-open", resolved: "resolved", refuted: "refuted" };

const HEADER = { tier: "deep", census: { files: 42, loc: { total: 900, source: null, docs: null }, topLanguages: [["ts", 800]] }, priorLink: null };
const CARD = [
  { dim: "bugs", grade: "C", C: 0, I: 0, M: 0, note: "bugs note" },
  { dim: "tests", grade: "B", C: 0, I: 0, M: 0, note: "tests note" },
];

function parsedOf({ card = CARD, rows = [], unparsed = [], header = HEADER } = {}) {
  return { header, card, overall: { grade: "C", bump: false }, notCovered: ["`*.tsx` files"], rows, unparsed };
}

/** A parsed row: `file:line` (line `undefined` → no `line` key, as for a symbol location). */
function row(section, file, line, extra = {}) {
  return { section, severity: "Minor", dimensions: ["bugs"], file, ...(line !== undefined && { line }), claim: `claim ${file}:${line}`,
    evidence: "ev", failureScenario: "", verification: "", status: STATUS_OF[section], ...extra };
}

/** A predecessor finding, open (`new`) unless `extra` says otherwise. */
function pf(id, file, line, extra = {}) {
  return { id, severity: "Minor", dimensions: ["bugs"], file, ...(line !== undefined && { line }), claim: `old ${file}:${line}`, evidence: "old ev",
    failureScenario: "", verification: "", status: "new", firstSeen: FIRST_SEEN, cited: [{ path: file }], ...extra };
}

const pred = (findings, aids = new Map()) => ({ date: PRED_DATE, reportPath: "audits/2026-09-01-audit.md", findings, aids });

function build(parsed, predecessor = null, over = {}) {
  return buildRecord({ parsed, name: "2026-10-01-audit.md", date: DATE, runId: RUN_ID, repo: "/repo", scope: ".",
    reportPath: "audits/2026-10-01-audit.md", priorReport: predecessor ? "audits/2026-09-01-audit.md" : null, predecessor,
    importedAt: "2026-11-30T10:00:00.000Z", ...over });
}

const byFile = (run, file, line) => run.findings.filter((f) => f.file === file && f.line === line);
const ids = (run) => run.findings.map((f) => f.id);

// ---- Order and runIds ----

test("orderKey reads the date and N in either position, N = 1 when absent", () => {
  assert.deepEqual(orderKey("2026-10-15-audit.md"), { date: "2026-10-15", n: 1 });
  assert.deepEqual(orderKey("2026-10-15-audit-2.md"), { date: "2026-10-15", n: 2 });
  assert.deepEqual(orderKey("2026-10-15-3-audit.md"), { date: "2026-10-15", n: 3 });
});

test("orderKey follows report-name.mjs: a both-positions name is not a report, a legacy name is", () => {
  assert.deepEqual(orderKey("2026-12-01-2-audit-3.md"), { date: "", n: 1 });
  assert.deepEqual(orderKey("2026-12-01-3-audit.md"), { date: "2026-12-01", n: 3 });
});

test("the plain name sorts before the same day's -audit-2, and they get runIds 00 and 01", () => {
  const order = orderReports(["2026-10-15-audit-2.md", "2026-10-15-audit.md"]);
  assert.deepEqual(order, ["2026-10-15-audit.md", "2026-10-15-audit-2.md"]);
  assert.deepEqual(chainRunIds(order), ["20261015T000000-nogit", "20261015T000001-nogit"]);
});

test("<day>-2-audit and <day>-audit-3 order by N and get …T000000 and …T000001", () => {
  const order = orderReports(["2026-11-02-audit-3.md", "2026-11-02-2-audit.md"]);
  assert.deepEqual(order, ["2026-11-02-2-audit.md", "2026-11-02-audit-3.md"]);
  assert.deepEqual(chainRunIds(order), ["20261102T000000-nogit", "20261102T000001-nogit"]);
});

test("the same name from two folders of one chain gets two different runIds", () => {
  assert.deepEqual(chainRunIds(["2026-10-15-audit.md", "2026-10-15-audit.md"]), ["20261015T000000-nogit", "20261015T000001-nogit"]);
});

test("dates order before N, and the name breaks an N tie", () => {
  assert.deepEqual(orderReports(["2026-10-16-audit.md", "2026-10-15-audit-2.md", "2026-10-15-2-audit.md", "2026-10-15-audit.md"]),
    ["2026-10-15-audit.md", "2026-10-15-2-audit.md", "2026-10-15-audit-2.md", "2026-10-16-audit.md"]);
});

test("a day's 101st report gets null; the next day starts at 00 again", () => {
  const day = Array.from({ length: 101 }, (_, i) => (i === 0 ? "2026-10-15-audit.md" : `2026-10-15-audit-${i + 1}.md`));
  const order = orderReports([...day, "2026-10-16-audit.md"]);
  const ids = chainRunIds(order);
  assert.equal(ids.length, 102);
  assert.equal(ids[0], "20261015T000000-nogit");
  assert.equal(ids[99], "20261015T000099-nogit");
  assert.equal(ids[100], null);
  assert.equal(ids[101], "20261016T000000-nogit");
});

// ---- Record shape ----

test("the record passes validateRun and carries the imported header values", () => {
  const { run } = build(parsedOf({ rows: [row("minor", "a.ts", 3)] }));
  assert.deepEqual(validateRun(run), []);
  assert.equal(run.schema, 1);
  assert.deepEqual(run.imported, { from: "2026-10-01-audit.md", at: "2026-11-30T10:00:00.000Z" });
  assert.equal(run.runId, RUN_ID);
  assert.equal(run.repo, "/repo");
  assert.equal(run.scope, ".");
  assert.equal(run.date, DATE);
  assert.equal(run.tier, "deep");
  assert.equal(run.commit, null);
  assert.equal(run.serial, false);
  assert.deepEqual(run.mode, {});
  assert.equal(run.cost, null);
  assert.equal(run.priorReport, null);
  assert.equal(run.reportPath, "audits/2026-10-01-audit.md");
  assert.deepEqual(run.overall, { grade: "C", bump: false });
  assert.deepEqual(run.notCovered, ["`*.tsx` files"]);
  assert.deepEqual(run.census, { files: 42, loc: { total: 900, source: null, docs: null }, topLanguages: [["ts", 800]], deadCode: null, stamps: [] });
});

test("dims.run follows DIMENSIONS order; dims.skipped drops a `Skipped: ` prefix; dimensions come from the card", () => {
  const card = [
    { dim: "bugs", grade: "D", C: 1, I: 2, M: 3, note: "bugs note" },
    { dim: "runtime", grade: null, C: 0, I: 0, M: 0, note: "not requested" },
    { dim: "tests", grade: "F", C: 0, I: 4, M: 0, note: "tests note" },
    { dim: "db", grade: null, C: 0, I: 0, M: 0, note: "Skipped: no database" },
    { dim: "architecture", grade: "A", C: 0, I: 0, M: 0, note: "" },
  ];
  const { run } = build(parsedOf({ card }));
  assert.deepEqual(run.dims.run, ["architecture", "tests", "bugs"]);
  assert.deepEqual(run.dims.skipped, [{ dim: "db", reason: "no database" }, { dim: "runtime", reason: "not requested" }]);
  assert.deepEqual(run.dimensions, {
    architecture: { grade: "A", C: 0, I: 0, M: 0, summary: "", buckets: null },
    tests: { grade: "F", C: 0, I: 4, M: 0, summary: "tests note", buckets: null },
    bugs: { grade: "D", C: 1, I: 2, M: 3, summary: "bugs note", buckets: null },
  });
});

test("census.loc is null when the parsed census has no total", () => {
  const header = { tier: "quick", census: { files: 7, loc: null, topLanguages: [["ts", 63165]] }, priorLink: null };
  const { run } = build(parsedOf({ header }));
  assert.equal(run.census.loc, null);
  assert.equal(run.census.files, 7);
  assert.equal(run.tier, "quick");
});

test("a finding without a line number has no `line` key, own or carried, and no finding has line: null", () => {
  const own = row("minor", "x.ts", undefined, { claim: "symbol" });
  const carried = pf("F-old-1", "t.ts", undefined, { dimensions: ["docs"] });
  const { run } = build(parsedOf({ rows: [own] }), pred([carried]));
  const mine = run.findings.find((f) => f.claim === "symbol");
  const kept = run.findings.find((f) => f.id === "F-old-1");
  assert.ok(mine && kept);
  assert.equal("line" in mine, false);
  assert.equal("line" in kept, false);
  assert.ok(run.findings.every((f) => f.line !== null));
});

test("a finding's record fields: cited is [{ path: file }], parse-only keys are dropped, missing texts are ''", () => {
  const r = row("minor", "a.ts", 3, { range: [3, 9], was: { file: "b.ts", line: 1 }, fix: "do it" });
  delete r.failureScenario;
  delete r.verification;
  const { run } = build(parsedOf({ rows: [r] }));
  assert.deepEqual(run.findings, [{ id: `F-${RUN_ID}-1`, severity: "Minor", dimensions: ["bugs"], file: "a.ts", line: 3, claim: "claim a.ts:3",
    evidence: "ev", failureScenario: "", verification: "", status: "new", firstSeen: DATE, cited: [{ path: "a.ts" }], fix: "do it" }]);
});

test("a verification with a verdict prefix and a carried-not-run row's reason are kept as read", () => {
  const r = row("still-open", "a.ts", 3, { verification: "UPHELD — still there", status: "carried-not-run", reason: "auditor at line cap" });
  const { run } = build(parsedOf({ rows: [r] }));
  assert.equal(run.findings[0].verification, "UPHELD — still there");
  assert.equal(run.findings[0].status, "carried-not-run");
  assert.equal(run.findings[0].reason, "auditor at line cap");
  assert.deepEqual(validateRun(run), []);
});

test("record order is Critical, Important, Minor, Still open, Resolved, Refuted, then carried", () => {
  const rows = [
    row("refuted", "f.ts", 1), row("minor", "c.ts", 1), row("resolved", "e.ts", 1), row("critical", "a.ts", 1, { severity: "Critical" }),
    row("still-open", "d.ts", 1), row("important", "b.ts", 1, { severity: "Important" }),
  ];
  const { run } = build(parsedOf({ rows }), pred([pf("F-old-9", "z.ts", 1, { dimensions: ["docs"] })]));
  assert.deepEqual(run.findings.map((f) => f.file), ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "z.ts"]);
  assert.deepEqual(ids(run), [1, 2, 3, 4, 5, 6].map((n) => `F-${RUN_ID}-${n}`).concat("F-old-9"));
});

// ---- Matching tiers ----

test("tier 2: a Still open row at x.ts:12 takes the id and firstSeen of a predecessor finding at x.ts:14", () => {
  const { run, unmatched } = build(parsedOf({ rows: [row("still-open", "x.ts", 12)] }), pred([pf("F-p-1", "x.ts", 14)]));
  assert.equal(run.findings[0].id, "F-p-1");
  assert.equal(run.findings[0].firstSeen, FIRST_SEEN);
  assert.equal(run.findings[0].line, 12);
  assert.equal(unmatched, 0);
});

test("tier 2's window is ±3 lines: a predecessor 3 lines away is taken, 4 lines away is not (a second one far off keeps tier 3 out)", () => {
  const edge = build(parsedOf({ rows: [row("still-open", "x.ts", 20)] }), pred([pf("F-p-1", "x.ts", 23), pf("F-p-2", "x.ts", 60)]));
  assert.equal(edge.run.findings[0].id, "F-p-1");
  assert.equal(edge.unmatched, 0);
  const past = build(parsedOf({ rows: [row("still-open", "x.ts", 20)] }), pred([pf("F-p-1", "x.ts", 24), pf("F-p-2", "x.ts", 60)]));
  assert.equal(past.run.findings[0].id, `F-${RUN_ID}-1`);
  assert.equal(past.unmatched, 1);
});

test("tier 3 needs exactly one: two predecessor findings in the file and dimension leave x.ts:20 fresh; one alone matches", () => {
  const two = build(parsedOf({ rows: [row("still-open", "x.ts", 20)] }), pred([pf("F-p-1", "x.ts", 12), pf("F-p-2", "x.ts", 30)]));
  assert.equal(two.run.findings[0].id, `F-${RUN_ID}-1`);
  assert.equal(two.unmatched, 1);
  const one = build(parsedOf({ rows: [row("still-open", "x.ts", 20)] }), pred([pf("F-p-2", "x.ts", 30)]));
  assert.equal(one.run.findings[0].id, "F-p-2");
  assert.equal(one.run.findings[0].firstSeen, FIRST_SEEN);
  assert.equal(one.unmatched, 0);
});

test("tier 3 matches by file and dimension when the row, the predecessor or both have no line (a symbol location)", () => {
  for (const section of ["still-open", "resolved"]) {
    for (const [mine, theirs] of [[undefined, undefined], [undefined, 14], [12, undefined]]) {
      const { run, unmatched } = build(parsedOf({ rows: [row(section, "x.ts", mine)] }), pred([pf("F-p-1", "x.ts", theirs)]));
      const at = `${section}: row line ${mine}, predecessor line ${theirs}`;
      assert.deepEqual(run.findings.map((f) => [f.id, f.firstSeen, f.line]), [["F-p-1", FIRST_SEEN, mine]], at);
      assert.equal(unmatched, 0, at);
    }
  }
  // A pair with lines is nearer than one without: the row at :30 takes the finding, the symbol row is new.
  const both = build(parsedOf({ rows: [row("still-open", "x.ts", undefined), row("still-open", "x.ts", 30)] }), pred([pf("F-p-1", "x.ts", 14)]));
  assert.deepEqual(both.run.findings.map((f) => [f.id, f.line]), [[`F-${RUN_ID}-1`, undefined], ["F-p-1", 30]]);
});

test("tier 3 counts per dimension", () => {
  const rows = [row("still-open", "x.ts", 20, { dimensions: ["bugs"] }), row("still-open", "x.ts", 50, { dimensions: ["tests"] })];
  const p = pred([pf("F-p-1", "x.ts", 12, { dimensions: ["bugs"] }), pf("F-p-2", "x.ts", 30, { dimensions: ["tests"] })]);
  const { run } = build(parsedOf({ rows }), p);
  assert.equal(byFile(run, "x.ts", 20)[0].id, "F-p-1");
  assert.equal(byFile(run, "x.ts", 50)[0].id, "F-p-2");
});

test("tier 1: a row x.ts:40 (was y.ts:10) matches a predecessor at y.ts:11", () => {
  const r = row("still-open", "x.ts", 40, { was: { file: "y.ts", line: 10 } });
  const { run } = build(parsedOf({ rows: [r] }), pred([pf("F-p-1", "y.ts", 11)]));
  assert.equal(run.findings[0].id, "F-p-1");
  assert.equal(run.findings[0].file, "x.ts");
  assert.equal(run.findings[0].firstSeen, FIRST_SEEN);
});

test("tier 2 with ranges: a row at x.ts:100-120 matches a predecessor at x.ts:110, beside another at x.ts:200", () => {
  const r = row("still-open", "x.ts", 100, { range: [100, 120] });
  const { run } = build(parsedOf({ rows: [r] }), pred([pf("F-p-far", "x.ts", 200), pf("F-p-in", "x.ts", 110)]));
  assert.equal(run.findings[0].id, "F-p-in");
});

test("tier 2 with an aid: a predecessor at x.ts:164 with range [164, 180] is matched by a row at x.ts:175", () => {
  const p = pred([pf("F-p-far", "x.ts", 300), pf("F-p-scan", "x.ts", 164)], new Map([["F-p-scan", { range: [164, 180] }]]));
  const { run } = build(parsedOf({ rows: [row("still-open", "x.ts", 175)] }), p);
  assert.equal(run.findings[0].id, "F-p-scan");
  const without = build(parsedOf({ rows: [row("still-open", "x.ts", 175)] }), pred(p.findings));
  assert.equal(without.run.findings[0].id, `F-${RUN_ID}-1`);
});

test("resolved and refuted predecessor findings are never matched nor carried", () => {
  const p = pred([
    pf("F-p-res", "x.ts", 12, { status: "resolved" }),
    pf("F-p-ref", "x.ts", 12, { status: "refuted" }),
    pf("F-p-docs", "d.md", 4, { status: "resolved", dimensions: ["docs"] }),
  ]);
  const { run, unmatched } = build(parsedOf({ rows: [row("still-open", "x.ts", 12)] }), p);
  assert.deepEqual(ids(run), [`F-${RUN_ID}-1`]);
  assert.equal(unmatched, 1);
});

test("tiers run across rows: Resolved b.ts:114 takes :114 in tier 2, then Still open b.ts:178 takes :147 in tier 3", () => {
  const rows = [row("still-open", "b.ts", 178, { dimensions: ["architecture"] }), row("resolved", "b.ts", 114, { dimensions: ["architecture"] })];
  const p = pred([pf("F-p-114", "b.ts", 114, { dimensions: ["architecture"] }), pf("F-p-147", "b.ts", 147, { dimensions: ["architecture"] })]);
  const card = [...CARD, { dim: "architecture", grade: "B", C: 0, I: 0, M: 0, note: "" }];
  const { run, unmatched } = build(parsedOf({ card, rows }), p);
  assert.equal(byFile(run, "b.ts", 114)[0].id, "F-p-114");
  assert.equal(byFile(run, "b.ts", 178)[0].id, "F-p-147");
  assert.equal(unmatched, 0);
});

test("a Refuted row at an open predecessor finding's file:line gets a fresh id", () => {
  const { run, unmatched } = build(parsedOf({ rows: [row("refuted", "x.ts", 12)] }), pred([pf("F-p-1", "x.ts", 12)]));
  assert.deepEqual(ids(run), [`F-${RUN_ID}-1`]);
  assert.equal(run.findings[0].firstSeen, DATE);
  assert.equal(unmatched, 0);
});

test("a new row is never matched, not even on the exact line or as the one candidate of tier 3", () => {
  const rows = [row("minor", "x.ts", 12), row("minor", "y.ts", 20)];
  const { run } = build(parsedOf({ rows }), pred([pf("F-p-1", "x.ts", 12), pf("F-p-2", "y.ts", 30)]));
  assert.deepEqual(ids(run), [`F-${RUN_ID}-1`, `F-${RUN_ID}-2`]);
});

test("a predecessor finding is matched at most once: the nearest row wins, then the first row", () => {
  const nearest = build(parsedOf({ rows: [row("still-open", "x.ts", 14), row("still-open", "x.ts", 12)] }), pred([pf("F-p-1", "x.ts", 12)]));
  assert.equal(byFile(nearest.run, "x.ts", 12)[0].id, "F-p-1");
  assert.equal(byFile(nearest.run, "x.ts", 14)[0].id, `F-${RUN_ID}-1`);
  assert.equal(nearest.unmatched, 1);
  const tie = build(parsedOf({ rows: [row("still-open", "x.ts", 10), row("still-open", "x.ts", 14)] }), pred([pf("F-p-1", "x.ts", 12)]));
  assert.equal(byFile(tie.run, "x.ts", 10)[0].id, "F-p-1");
  assert.equal(byFile(tie.run, "x.ts", 14)[0].id, `F-${RUN_ID}-1`);
});

test("aids carry a row's range to the next hop: x.ts:10-30 recorded, then a Still open x.ts:25 matches it", () => {
  const first = build(parsedOf({ rows: [row("minor", "x.ts", 10, { range: [10, 30] }), row("minor", "x.ts", 60)] }));
  const id = `F-${RUN_ID}-1`;
  assert.deepEqual(first.aids.get(id), { range: [10, 30] });
  const next = build(parsedOf({ rows: [row("still-open", "x.ts", 25)] }), { date: DATE, reportPath: "audits/2026-10-01-audit.md",
    findings: first.run.findings, aids: first.aids }, { date: "2026-10-08", runId: "20261008T000000-nogit" });
  assert.equal(next.run.findings[0].id, id);
});

// ---- Ids and firstSeen ----

test("unmatched ids count from 1 in report order; firstSeen and the unmatched count follow the row's section", () => {
  const rows = [
    row("critical", "a.ts", 1, { severity: "Critical" }),
    row("minor", "b.ts", 1),
    row("still-open", "x.ts", 12),
    row("still-open", "c.ts", 1),
    row("resolved", "d.ts", 1),
    row("refuted", "e.ts", 1),
  ];
  const { run, unmatched } = build(parsedOf({ rows }), pred([pf("F-p-1", "x.ts", 13)]));
  assert.deepEqual(ids(run), [`F-${RUN_ID}-1`, `F-${RUN_ID}-2`, "F-p-1", `F-${RUN_ID}-3`, `F-${RUN_ID}-4`, `F-${RUN_ID}-5`]);
  assert.deepEqual(run.findings.map((f) => f.firstSeen), [DATE, DATE, FIRST_SEEN, PRED_DATE, PRED_DATE, DATE]);
  assert.equal(unmatched, 2);
});

test("an unmatched Still open row without a predecessor gets this report's date", () => {
  const { run, unmatched } = build(parsedOf({ rows: [row("still-open", "c.ts", 1)] }));
  assert.equal(run.findings[0].firstSeen, DATE);
  assert.equal(unmatched, 1);
});

// ---- Carried-not-run ----

const TESTS_FINDING = pf("F-p-t", "t.ts", 5, { severity: "Important", dimensions: ["tests"], claim: "no test for x", evidence: "t.ts:5 shows it",
  status: "still-open" });
const BUGS_ONLY = [{ dim: "bugs", grade: "C", C: 0, I: 0, M: 1, note: "" }, { dim: "tests", grade: null, C: 0, I: 0, M: 0, note: "Skipped: not run" }];

test("an unmatched open finding of a dimension not run is carried after the report's own findings, and on along the chain", () => {
  const first = build(parsedOf({ card: BUGS_ONLY, rows: [row("minor", "a.ts", 1)] }), pred([TESTS_FINDING]));
  assert.deepEqual(validateRun(first.run), []);
  assert.deepEqual(ids(first.run), [`F-${RUN_ID}-1`, "F-p-t"]);
  const carried = first.run.findings[1];
  assert.equal(carried.status, "carried-not-run");
  assert.equal(carried.reason, "dimension not run");
  for (const key of ["firstSeen", "severity", "file", "line", "claim", "evidence"]) assert.equal(carried[key], TESTS_FINDING[key], key);
  assert.deepEqual(carried.dimensions, ["tests"]);

  const hop = { date: DATE, reportPath: "audits/2026-10-01-audit.md", findings: first.run.findings, aids: first.aids };
  const second = build(parsedOf({ card: BUGS_ONLY }), hop, { date: "2026-10-08", runId: "20261008T000000-nogit" });
  const again = second.run.findings.find((f) => f.id === "F-p-t");
  assert.equal(again.status, "carried-not-run");
  assert.equal(again.firstSeen, FIRST_SEEN);

  const hop2 = { date: "2026-10-08", reportPath: "audits/2026-10-08-audit.md", findings: second.run.findings, aids: second.aids };
  const third = build(parsedOf(), hop2, { date: "2026-10-15", runId: "20261015T000000-nogit" });
  assert.equal(third.run.findings.some((f) => f.id === "F-p-t"), false);
});

test("an unmatched open finding with one dimension that ran is not carried", () => {
  const { run } = build(parsedOf({ card: BUGS_ONLY }), pred([pf("F-p-tb", "t.ts", 5, { dimensions: ["tests", "bugs"] })]));
  assert.deepEqual(run.findings, []);
});

// ---- Warnings ----

const CLEAN = { tier: "deep", census: { files: 3, loc: null, topLanguages: [] }, priorLink: null };

test("a card mismatch is one warning naming only the dimension that differs", () => {
  const card = [{ dim: "bugs", grade: "C", C: 0, I: 1, M: 0, note: "" }, { dim: "tests", grade: "D", C: 0, I: 0, M: 3, note: "" }];
  const rows = [row("minor", "a.ts", 1, { dimensions: ["tests"] }), row("minor", "b.ts", 1, { dimensions: ["tests"] }),
    row("important", "c.ts", 1, { severity: "Important" })];
  const parsed = parsedOf({ card, rows, header: CLEAN });
  const { run, unmatched } = build(parsed);
  const ws = warnings(run, parsed, unmatched);
  assert.equal(ws.length, 1, ws.join("\n"));
  assert.match(ws[0], /\btests\b/);
  assert.doesNotMatch(ws[0], /\bbugs\b/);
});

test("a carried-not-run finding never counts toward the card", () => {
  const card = [{ dim: "tests", grade: "A", C: 0, I: 0, M: 0, note: "" }];
  const carried = row("still-open", "a.ts", 1, { dimensions: ["tests"], status: "carried-not-run", reason: "dimension not run" });
  const parsed = parsedOf({ card, rows: [carried], header: CLEAN });
  const { run } = build(parsed);
  assert.deepEqual(warnings(run, parsed, 0), []);
  const open = parsedOf({ card, rows: [{ ...carried, status: "still-open", reason: undefined }], header: CLEAN });
  delete open.rows[0].reason;
  assert.equal(warnings(build(open).run, open, 0).length, 1);
});

test("unparsed lines, unmatched rows and a header without tier or census files each give one warning", () => {
  const unparsed = parsedOf({ unparsed: ["| garbled |"], header: CLEAN });
  assert.equal(warnings(build(unparsed).run, unparsed, 0).length, 1);
  assert.match(warnings(build(unparsed).run, unparsed, 0)[0], /1 unparsed/);

  const plain = parsedOf({ header: CLEAN });
  const ws = warnings(build(plain).run, plain, 2);
  assert.equal(ws.length, 1);
  assert.match(ws[0], /^2 /);

  for (const header of [{ ...CLEAN, tier: null }, { ...CLEAN, census: { ...CLEAN.census, files: null } }]) {
    const parsed = parsedOf({ header });
    assert.equal(warnings(build(parsed).run, parsed, 0).length, 1, JSON.stringify(header));
  }
  assert.deepEqual(warnings(build(plain).run, plain, 0), []);
});

// ---- Duplicate finding ids ----

test("a record that would hold two findings with the same id is refused", () => {
  const parsed = parsedOf({ card: [{ dim: "tests", grade: "B", C: 0, I: 0, M: 1, note: "n" }], rows: [row("minor", "t.ts", 5, { dimensions: ["tests"] })] });
  assert.throws(() => build(parsed, pred([pf(`F-${RUN_ID}-1`, "a.ts", 1)])), /duplicate finding id F-20261001T000000-nogit-1/);
});
