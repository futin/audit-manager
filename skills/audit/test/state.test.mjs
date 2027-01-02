import assert from "node:assert/strict";
import { test } from "node:test";

import { DIMENSIONS } from "../dimensions.mjs";
import { gradeDimension } from "../grade.mjs";
import { isNotRequested, NOT_REQUESTED } from "../run-schema.mjs";
import { applyRun, compareRunAge, distinctRecords, foldState, measuredAll, readRecord, regradeRun, stateAfter, stateOf, storedState, validateState } from "../state.mjs";

const SEVEN = { architecture: [80, "B"], "fe-be": [71, "C"], runtime: [97, "A"], tests: [84, "B"], docs: [92, "A"], bugs: [83, "B"], security: [100, "A"] };

/** A scored run measuring `scores` ({ dim: [score, grade] }) and skipping `skipped` ({ dim: reason }). */
function run(runId, scores, { skipped = {}, commit = "aaa1111", tier = "deep", inScope = 212, readShare = 0.88, CIM = [0, 1, 3], extra = {} } = {}) {
  const dimensions = {};
  for (const [dim, [score, grade]] of Object.entries(scores)) {
    dimensions[dim] = { grade, score, C: CIM[0], I: CIM[1], M: CIM[2], buckets: inScope === null ? null : { inScope, readShare } };
  }
  return {
    schema: 1, runId, commit, tier, date: "2026-12-03", findings: [], overall: { score: 0 },
    dims: { run: Object.keys(scores), skipped: Object.entries(skipped).map(([dim, reason]) => ({ dim, reason })) },
    dimensions, ...extra,
  };
}

const first = () => run("20261201T100000Z-aaaa", SEVEN, { skipped: { db: "no datastore in scope" } });

test("NOT_REQUESTED matches trimmed and case-insensitive", () => {
  assert.equal(NOT_REQUESTED, "not requested");
  assert.ok(isNotRequested("Not requested "));
  assert.ok(!isNotRequested("no test files"));
  assert.ok(!isNotRequested(undefined));
});

test("regradeRun returns a scored record as the same object", () => {
  const r = { dims: { run: ["docs"], skipped: [] }, overall: { grade: "B", score: 80 }, dimensions: { docs: { grade: "B", score: 80, C: 0, I: 0, M: 2 } } };
  const out = regradeRun(r);
  assert.equal(out.run, r);
  assert.equal(out.regraded, undefined);
});

test("regradeRun scores docs against the source LOC and keeps the printed letter", () => {
  const r = {
    dims: { run: ["docs"], skipped: [] }, overall: { grade: "B" }, census: { loc: { total: 1000, source: 800, docs: 200 } },
    dimensions: { docs: { grade: "B", C: 0, I: 0, M: 2, note: "x" } },
  };
  const out = regradeRun(r);
  const want = gradeDimension({ C: 0, I: 0, M: 2, loc: 800 });
  assert.equal(out.run.dimensions.docs.score, want.score);
  assert.equal(out.run.dimensions.docs.grade, want.grade);
  assert.ok(!("note" in out.run.dimensions.docs));
  assert.deepEqual(out.regraded, { printed: "B" });
  assert.equal(out.run.overall.score, want.score);
  assert.equal(r.dimensions.docs.note, "x", "input not mutated");
});

test("regradeRun: docs Minors over source for a never-scored record, total LOC for an imported one", () => {
  const rec = (extra, loc) => ({ dims: { run: ["docs"], skipped: [] }, ...extra, census: { loc }, dimensions: { docs: { C: 0, I: 0, M: 1 } } });
  assert.equal(regradeRun(rec({}, { source: 20000, docs: 2000 })).run.dimensions.docs.score, 95);
  assert.equal(regradeRun(rec({ imported: { from: "x", at: "2026-01-01" } }, { total: 50000, docs: 2000 })).run.dimensions.docs.score, 98);
});

test("regradeRun uses total LOC as the denominator for an imported record", () => {
  const r = {
    dims: { run: ["bugs"], skipped: [] }, imported: { from: "x", at: "2026-01-01" }, census: { loc: { total: 500 } },
    dimensions: { bugs: { C: 0, I: 0, M: 10 } },
  };
  assert.equal(regradeRun(r).run.dimensions.bugs.score, gradeDimension({ C: 0, I: 0, M: 10, loc: 500 }).score);
  const native = { ...r, imported: undefined };
  assert.equal(regradeRun(native).run.dimensions.bugs.score, gradeDimension({ C: 0, I: 0, M: 10 }).score);
});

test("regradeRun leaves a dimension without counts unscored", () => {
  const r = { dims: { run: ["docs"], skipped: [] }, dimensions: { docs: { grade: "B", note: "card" } } };
  const out = regradeRun(r).run;
  assert.equal(out.dimensions.docs.score, null);
  assert.equal(out.dimensions.docs.grade, null);
  assert.equal(out.overall.score, null);
});

test("applyRun from nothing: worked example", () => {
  const r = first();
  const s = applyRun(null, r);
  assert.deepEqual(s.overall, { grade: "B", score: 86, heldBy: "fe-be" });
  assert.deepEqual(s.dims.db, { status: "not-applicable", reason: "no datastore in scope", runId: r.runId });
  assert.deepEqual(s.basis, [r.runId]);
  for (const dim of Object.keys(SEVEN)) assert.equal(s.dims[dim].changedSince, 0);
  assert.deepEqual(s.dims.docs, {
    status: "measured", depth: "audit", score: 92, grade: "A", C: 0, I: 1, M: 3, runId: r.runId, commit: "aaa1111", tier: "deep", inScope: 212,
    readShare: 0.88, changedSince: 0,
  });
});

test("a second run replaces only what it measured", () => {
  const a = first();
  const s1 = applyRun(null, a);
  const b = run("20261202T100000Z-bbbb", { docs: [95, "A"] }, { commit: "bbb2222", tier: "quick", inScope: 40, readShare: 0.5, CIM: [0, 0, 1] });
  const s2 = applyRun(s1, b);
  assert.deepEqual(s2.dims.architecture, s1.dims.architecture);
  assert.deepEqual(s2.dims.docs, {
    status: "measured", depth: "audit", score: 95, grade: "A", C: 0, I: 0, M: 1, runId: b.runId, commit: "bbb2222", tier: "quick", inScope: 40,
    readShare: 0.5, changedSince: 0,
  });
  assert.deepEqual(s2.basis, [a.runId, b.runId]);
  assert.equal(s1.dims.docs.runId, a.runId, "previous state not mutated");
});

test("a ran dimension without a score leaves the previous entry alone", () => {
  const s1 = applyRun(null, first());
  const b = run("20261202T100000Z-bbbb", {});
  b.dims.run = ["tests"];
  b.dimensions = { tests: { grade: null } };
  assert.deepEqual(applyRun(s1, b).dims.tests, s1.dims.tests);
});

test("skips: not requested leaves the entry, a census reason replaces it", () => {
  const s1 = applyRun(null, first());
  const keep = applyRun(s1, run("20261202T100000Z-bbbb", {}, { skipped: { tests: "Not requested " } }));
  assert.deepEqual(keep.dims.tests, s1.dims.tests);
  const b = run("20261202T110000Z-cccc", {}, { skipped: { tests: "no test files" } });
  assert.deepEqual(applyRun(s1, b).dims.tests, { status: "not-applicable", reason: "no test files", runId: b.runId });
});

test("an imported run's skips never change the state", () => {
  const s1 = applyRun(null, first());
  const imp = run("20261202T100000Z-imp", {}, { skipped: { security: "no auth surface" }, extra: { imported: { from: "x", at: "2026-01-01" } } });
  assert.deepEqual(applyRun(s1, imp).dims.security, s1.dims.security);
});

test("keys outside DIMENSIONS never reach the block", () => {
  const r = run("20261202T100000Z-bbbb", { perf: [90, "A"], docs: [95, "A"] }, { skipped: { legacy: "gone" } });
  const s = applyRun(null, r);
  assert.deepEqual(Object.keys(s.dims), ["docs"]);
  assert.deepEqual(validateState({ ...r, state: s }), []);
});

test("measured entry takes inScope and readShare from buckets; no buckets gives null", () => {
  const s = applyRun(null, run("20261202T100000Z-bbbb", { docs: [95, "A"] }, { inScope: null }));
  assert.equal(s.dims.docs.inScope, null);
  assert.equal(s.dims.docs.readShare, null);
});

test("overall: nothing scorable, and a single dimension", () => {
  assert.deepEqual(applyRun(null, run("20261202T100000Z-bbbb", {})).overall, { grade: null, score: null, heldBy: null });
  assert.deepEqual(applyRun(null, run("20261202T100000Z-bbbb", { docs: [70, "C"] })).overall, { grade: "C", score: 70, heldBy: null });
});

test("validateState", () => {
  const r = first();
  assert.deepEqual(validateState(r), []);
  const withState = (mutate) => {
    const state = structuredClone(applyRun(null, r));
    mutate(state);
    return validateState({ ...r, state });
  };
  assert.deepEqual(withState(() => {}), []);
  assert.ok(withState((s) => { s.dims.perf = s.dims.docs; }).length > 0);
  assert.ok(withState((s) => { s.basis = ["other"]; }).length > 0);
  assert.ok(withState((s) => { delete s.dims.docs.score; }).length > 0);
  assert.ok(withState((s) => { s.dims.docs.status = "weird"; }).length > 0);
});

test("validateState rejects each broken per-entry rule with its own message", () => {
  const r = first();
  const check = (mutate) => {
    const state = structuredClone(applyRun(null, r));
    mutate(state);
    return validateState({ ...r, state });
  };
  const only = (errors, re) => {
    assert.equal(errors.length, 1, errors.join("; "));
    assert.match(errors[0], re);
  };
  for (const k of ["C", "I", "M"]) {
    for (const bad of [-1, 1.5, "2", null]) only(check((s) => { s.dims.docs[k] = bad; }), new RegExp(`state\\.dims\\.docs\\.${k} must be a whole number of at least 0`));
  }
  only(check((s) => { s.dims.docs.depth = "quick"; }), /state\.dims\.docs\.depth must be "audit"/);
  only(check((s) => { delete s.dims.docs.depth; }), /state\.dims\.docs\.depth must be "audit"/);
  for (const k of ["commit", "tier"]) only(check((s) => { s.dims.docs[k] = 7; }), new RegExp(`state\\.dims\\.docs\\.${k} must be a string or null`));
  for (const k of ["inScope", "readShare", "changedSince"]) {
    only(check((s) => { s.dims.docs[k] = "x"; }), new RegExp(`state\\.dims\\.docs\\.${k} must be a number or null`));
  }
  only(check((s) => { s.dims.docs.runId = 5; }), /state\.dims\.docs\.runId must be a run id/);
  for (const bad of [101, -5, 92.5, "90", null]) {
    only(check((s) => { s.dims.docs.score = bad; }), /state\.dims\.docs\.score must be an integer from 0 to 100/);
  }
  for (const edge of [0, 100]) assert.deepEqual(check((s) => { s.dims.docs.score = edge; }), [], `score ${edge} is valid`);
  // basis: the shape rule has its own sentence; the "ends with" rule applies only to a well-formed basis
  for (const bad of [[], [5], "x", undefined]) only(check((s) => { s.basis = bad; }), /state\.basis must be a non-empty array of run ids/);
  only(check((s) => { s.basis = ["other"]; }), /state\.basis must end with the record's own runId/);
  only(check((s) => { s.dims.docs.grade = 1; }), /state\.dims\.docs\.grade must be a letter/);
  // not-applicable entries
  const na = Object.keys(applyRun(null, r).dims).find((d) => applyRun(null, r).dims[d].status === "not-applicable");
  assert.ok(na, "fixture has a not-applicable dimension");
  for (const bad of ["", 3, undefined]) only(check((s) => { s.dims[na].reason = bad; }), new RegExp(`state\\.dims\\.${na}\\.reason must be a non-empty string`));
  only(check((s) => { s.dims[na].runId = null; }), new RegExp(`state\\.dims\\.${na}\\.runId must be a run id`));
  only(check((s) => { s.dims.docs = "x"; }), /state\.dims\.docs must be an object/);
  only(check((s) => { s.dims.perf = s.dims.docs; }), /state\.dims\.perf: not a known dimension/);
  // overall
  for (const bad of [null, [], "A", { grade: 1, score: 2, heldBy: null }, { grade: "A", score: "2", heldBy: null }, { grade: "A", score: 2, heldBy: 3 }, { grade: "A", score: 2 }]) {
    only(check((s) => { s.overall = bad; }), /state\.overall must be \{ grade, score, heldBy \}, each a value or null/);
  }
  // dims container
  for (const bad of [null, [], "x"]) assert.deepEqual(check((s) => { s.dims = bad; }), ["state.dims must be an object"]);
  assert.deepEqual(validateState({ ...r, state: "x" }), ["state must be an object"]);
});

test("validateState takes a measured entry's minorsWeighed as a whole number of at least 1", () => {
  const r = run("20261202T100000Z-bbbb", { tests: [70, "C"] });
  const withWeighed = (minorsWeighed) => {
    const state = applyRun(null, r);
    state.dims.tests.minorsWeighed = minorsWeighed;
    return validateState({ ...r, state });
  };
  assert.deepEqual(withWeighed(284), []);
  for (const bad of [0, 1.5, null]) assert.deepEqual(withWeighed(bad), ["state.dims.tests.minorsWeighed must be a whole number of at least 1"], String(bad));
});

test("measuredAll", () => {
  const seven = (extra = {}) => run("20261202T100000Z-bbbb", SEVEN, extra);
  const NO_PNPM = { dependencies: "no pnpm project at the audited root" };
  const naDb = applyRun(null, run("20261201T100000Z-aaaa", SEVEN, { skipped: { db: "no datastore in scope", ...NO_PNPM } }));
  assert.equal(measuredAll(naDb, seven()), true);
  const neverDb = applyRun(null, run("20261201T100000Z-aaaa", SEVEN, { skipped: NO_PNPM }));
  assert.equal(neverDb.dims.db, undefined);
  assert.equal(measuredAll(neverDb, seven()), false);
  const unscored = seven();
  unscored.dimensions.docs = { grade: null };
  assert.equal(measuredAll(naDb, unscored), false);
  assert.equal(DIMENSIONS.length, 9);
});

// ---- stateOf / stateAfter ----

const stripChanged = (s) => {
  const c = structuredClone(s);
  for (const e of Object.values(c.dims)) if (e.status === "measured") delete e.changedSince;
  return c;
};

/** Three chained records, each carrying the block applyRun writes; `files` names them. */
function chain() {
  const runs = [
    run("20261201T100000Z-aaaa", SEVEN, { skipped: { db: "no datastore in scope" } }),
    run("20261202T100000Z-bbbb", { docs: [95, "A"] }, { commit: "bbb2222" }),
    run("20261203T100000Z-cccc", { tests: [60, "C"] }, { commit: "ccc3333" }),
  ];
  let state = null;
  const records = runs.map((r, i) => {
    state = applyRun(state, regradeRun(r).run);
    return { file: `2026-12-0${i + 1}-audit.json`, run: { ...r, state } };
  });
  return records;
}

test("stateOf of nothing is null", () => {
  assert.equal(stateOf([]), null);
});

test("stateOf reuses the newest block when its basis is the set of ids present", () => {
  const records = chain();
  records[2].run.state.dims.architecture.changedSince = 7;
  assert.equal(stateOf(records).dims.architecture.changedSince, 7);
  assert.equal(stateOf([...records].reverse()).dims.architecture.changedSince, 7);
});

test("stateOf folds when the basis does not match, with changedSince null for what the newest did not measure", () => {
  const records = chain();
  records[2].run.state.dims.architecture.changedSince = 7;
  const s = stateOf([records[0], records[2]]);
  assert.equal(s.dims.tests.score, 60);
  assert.deepEqual(s.basis, [records[0].run.runId, records[2].run.runId]);
  assert.equal(s.dims.tests.changedSince, 0);
  for (const dim of ["architecture", "fe-be", "runtime", "docs", "bugs", "security"]) assert.equal(s.dims[dim].changedSince, null, dim);
});

test("stateOf sorts unordered input by run id", () => {
  const records = chain();
  const a = stateOf([records[0], records[2]]);
  assert.deepEqual(stateOf([records[2], records[0]]), a);
});

test("duplicate run ids keep the newest file by date then n, not by string", () => {
  const mk = (file, score) => ({ file, run: run("20261201T100000Z-aaaa", { docs: [score, "B"] }) });
  for (const [lo, hi] of [["2026-12-01-audit.json", "2026-12-01-audit-2.json"], ["2026-12-01-audit-3.json", "2026-12-01-audit-10.json"]]) {
    const a = mk(lo, 70);
    const b = mk(hi, 90);
    assert.equal(stateOf([a, b]).dims.docs.score, 90, `${lo} ${hi}`);
    assert.equal(stateOf([b, a]).dims.docs.score, 90, `${hi} ${lo}`);
  }
});

test("duplicate run ids: the higher date wins whatever n, and a file name that does not parse loses", () => {
  const mk = (file, score) => ({ file, run: run("20261201T100000Z-aaaa", { docs: [score, "B"] }) });
  const check = (lo, hi, label) => {
    const a = mk(lo, 70);
    const b = mk(hi, 90);
    assert.equal(stateOf([a, b]).dims.docs.score, 90, `${label}: ${lo} ${hi}`);
    assert.equal(stateOf([b, a]).dims.docs.score, 90, `${label}: ${hi} ${lo}`);
  };
  check("2026-12-01-audit-5.json", "2026-12-02-audit.json", "date beats n");
  check("notes/garbage.json", "2026-12-01-audit.json", "unparseable loses");
});

test("distinctRecords keeps one record per run id, the newer file, ordered by run id, as the same objects", () => {
  const a = { file: "2026-12-01-audit.json", run: run("20261201T100000Z-aaaa", { docs: [70, "C"] }), extra: 1 };
  const b = { file: "2026-12-01-audit-2.json", run: run("20261201T100000Z-aaaa", { docs: [90, "A"] }), extra: 2 };
  const c = { file: "2026-11-20-audit.json", run: run("20261120T100000Z-cccc", { docs: [50, "D"] }), extra: 3 };
  const out = distinctRecords([a, b, c]);
  assert.deepEqual(out.map((r) => r.extra), [3, 2]);
  assert.equal(out[1], b);
});

test("a stored block agrees with the fold of the same records except changedSince", () => {
  const runs = [
    run("20261201T100000Z-aaaa", SEVEN, { skipped: { db: "no datastore in scope" } }),
    run("20261202T100000Z-bbbb", { docs: [95, "A"], bugs: [50, "D"] }, { commit: "bbb2222", tier: "quick", CIM: [0, 0, 1] }),
    run("20261203T100000Z-cccc", {}, { skipped: { tests: "no test files", security: "Not requested" } }),
    run("20261204T100000Z-dddd", { tests: [60, "C"], db: [88, "B"] }, { commit: "ddd4444" }),
  ];
  let state = null;
  const records = runs.map((r, i) => {
    state = applyRun(stateOf(runs.slice(0, i).map((p, j) => ({ file: `f${j}`, run: p }))), regradeRun(r).run);
    return { file: `2026-12-0${i + 1}-audit.json`, run: { ...r, state } };
  });
  let folded = null;
  for (const r of records) folded = applyRun(folded, regradeRun(r.run).run);
  assert.deepEqual(stripChanged(stateOf(records)), stripChanged(folded));
});

test("imports plus one new run keep the imported dimensions", () => {
  const imp = (runId, dim, C, I, M, extra = {}) => ({
    file: `${runId}.json`, run: {
      schema: 1, runId, date: "2026-11-01", findings: [], imported: { from: "x", at: "2026-11-02" }, census: { loc: { total: 1000 } },
      dims: { run: [dim], skipped: extra.skipped ?? [] }, dimensions: { [dim]: { grade: "B", C, I, M } },
    },
  });
  const records = [
    imp("20261101T000000Z-i1", "architecture", 0, 1, 2),
    imp("20261102T000000Z-i2", "tests", 1, 0, 4, { skipped: [{ dim: "security", reason: "no auth surface found" }] }),
    { file: "2026-12-01-audit.json", run: run("20261201T100000Z-aaaa", { docs: [92, "A"] }) },
  ];
  const s = stateOf(records);
  const a = gradeDimension({ C: 0, I: 1, M: 2, loc: 1000 }).score;
  const t = gradeDimension({ C: 1, I: 0, M: 4, loc: 1000 }).score;
  assert.notEqual(a, t);
  assert.equal(s.dims.architecture.score, a);
  assert.equal(s.dims.tests.score, t);
  assert.equal(s.dims.docs.score, 92);
  assert.equal(s.dims.security, undefined);
});

test("stateAfter is stateOf of the records up to and including a run", () => {
  const records = chain();
  assert.deepEqual(stateAfter(records, records[1].run.runId), stateOf(records.slice(0, 2)));
  assert.deepEqual(stateAfter(records, records[2].run.runId), stateOf(records));
});

// ---- reader rule: any block whose basis is complete (parallel runs) ----

test("stateOf: a stored block whose basis equals the set present is used even when its record is not the newest by run id", () => {
  const [r1, r2, r3] = chain();
  r2.run.state = { ...r2.run.state, basis: [r1.run.runId, r3.run.runId, r2.run.runId] };
  r3.run.state = { ...r3.run.state, basis: [r1.run.runId, r3.run.runId] };
  assert.equal(stateOf([r1, r2, r3]), r2.run.state);
});

test("stateOf: two qualifying blocks → the newer record's", () => {
  const records = chain();
  const [r1, r2, r3] = records;
  r2.run.state = { ...r2.run.state, basis: [r1.run.runId, r3.run.runId, r2.run.runId] };
  assert.equal(stateOf(records), r3.run.state);
});

test("stateOf: no qualifying block → refold, changedSince null except the newest record's dimensions", () => {
  const records = chain();
  records[2].run.state.dims.architecture.changedSince = 7;
  const s = stateOf([records[0], records[2]]);
  assert.equal(s.dims.tests.changedSince, 0);
  assert.equal(s.dims.architecture.changedSince, null);
});

test("storedState returns the qualifying block by identity, or null when none qualifies", () => {
  const records = chain();
  assert.equal(storedState(records), records[2].run.state);
  assert.equal(storedState([records[0], records[2]]), null);
  assert.equal(storedState([]), null);
});

test("foldState equals stateOf's refold for the same records", () => {
  const records = [chain()[0], chain()[2]];
  const folded = foldState(records);
  const refold = stateOf(records);
  assert.equal(folded.overall.score, refold.overall.score);
  assert.deepEqual(folded.overall, refold.overall);
  for (const dim of Object.keys(refold.dims)) {
    assert.equal(folded.dims[dim].score, refold.dims[dim].score, dim);
    assert.equal(folded.dims[dim].runId, refold.dims[dim].runId, dim);
  }
  assert.equal(foldState([]), null);
});

test("validateState: asOf", () => {
  const r = chain()[0].run;
  const check = (asOf) => validateState({ ...r, state: { ...r.state, asOf } });
  assert.deepEqual(check("a".repeat(40)), []);
  assert.deepEqual(validateState(r), []);
  for (const bad of ["abc", "a".repeat(41), 7, null]) assert.deepEqual(check(bad), ["state.asOf must be a 40-character commit sha"], String(bad));
});

test("validateState: a reconciled basis (others in run-id order, own id last) passes the unchanged basis rules", () => {
  const [r1, r2, r3] = chain();
  const state = { ...r2.run.state, basis: [r1.run.runId, r3.run.runId, r2.run.runId] };
  assert.deepEqual(validateState({ ...r2.run, state }), []);
});

// ---- storedState's basis check is set membership over the distinct records ----

/** Minimal records for `ids`, oldest first; `bases` maps a record's id to its stored basis. */
const based = (ids, bases) =>
  ids.map((id, i) => ({ file: `audits/2026-12-0${i + 1}-audit.json`, run: { runId: id, ...(bases[id] ? { state: { basis: bases[id] } } : {}) } }));

test("storedState trusts the record whose basis names every distinct record", () => {
  const records = based(["a", "b", "c"], { c: ["a", "b", "c"] });
  assert.equal(storedState(records), records[2].run.state);
});

test("storedState: a basis of the right length with a duplicate in place of a present id is not trusted", () => {
  assert.equal(storedState(based(["a", "b", "c"], { c: ["a", "b", "b"], b: ["a", "b"] })), null);
});

test("storedState: a basis naming a record that is not present is not trusted", () => {
  assert.equal(storedState(based(["a", "b", "c"], { c: ["a", "b", "c", "d"] })), null);
});

test("storedState compares the basis with the distinct run ids, not with the files", () => {
  const records = based(["a", "b", "c"], { c: ["a", "b", "c"] });
  const copy = { file: "audits/2026-12-02-audit-2.json", run: { runId: "b" } };
  assert.equal(storedState([...records, copy]), records[2].run.state);
});

test("a quick run that leaves runtime to a deep one keeps the measured runtime entry", () => {
  const before = applyRun(null, run("20261201T100000Z-aaaa", { runtime: [71, "C"] }, { tier: "deep" }));
  assert.deepEqual([before.dims.runtime.score, before.dims.runtime.tier], [71, "deep"]);
  const skipped = { runtime: "not checked: runtime in a frontend-only repo needs a deep run" };
  const after = applyRun(before, run("20261202T100000Z-bbbb", { bugs: [90, "A"] }, { tier: "quick", skipped }));
  assert.deepEqual(after.dims.runtime, before.dims.runtime);
});

test("a check that could not run keeps the previous dependencies entry; a repo it does not apply to is not applicable", () => {
  const before = applyRun(null, run("20261201T100000Z-aaaa", { dependencies: [64, "C"] }));
  const skip = (reason) => run("20261202T100000Z-bbbb", { docs: [90, "A"] }, { skipped: { dependencies: reason } });
  const NOT_CHECKED = "not checked: untrusted checkout";
  assert.deepEqual(applyRun(before, skip(NOT_CHECKED)).dims.dependencies, before.dims.dependencies);
  assert.equal(before.dims.dependencies.score, 64);
  assert.ok(!("dependencies" in applyRun(null, skip(NOT_CHECKED)).dims));
  assert.deepEqual(applyRun(before, skip("no pnpm project at the audited root")).dims.dependencies,
    { status: "not-applicable", reason: "no pnpm project at the audited root", runId: "20261202T100000Z-bbbb" });
});

test("compareRunAge: oldest first by run id; a record without one is older than any with one; date and number only decide a tie", () => {
  const rec = (file, runId) => ({ file, run: runId === undefined ? {} : { runId } });
  const ordered = [
    rec("2026-12-09-audit-2.json"),
    rec("2026-12-09-audit-10.json", ""),
    rec("2026-12-09-audit-2.json", "20261209T080000Z-aaaa"),
    rec("2026-12-09-audit.json", "20261209T150000Z-aaaa"),
    rec("2026-12-09-audit-3.json", "20261209T150000Z-aaaa"),
  ];
  assert.deepEqual([...ordered].reverse().sort(compareRunAge), ordered);
  assert.ok(compareRunAge({ file: "2026-12-10-audit.json", run: null }, ordered[2]) < 0, "a file that holds null has no run id");
});

test("regradeRun scores the weighed Minors of a record without scores", () => {
  const rec = (more) => ({ dims: { run: ["tests"], skipped: [] }, census: { loc: { source: 31660 } }, dimensions: { tests: { C: 0, I: 1, M: 73, ...more } } });
  assert.equal(regradeRun(rec({ minorsWeighed: 284 })).run.dimensions.tests.score, 10);
  assert.equal(regradeRun(rec({})).run.dimensions.tests.score, 28);
});

test("applyRun copies minorsWeighed with the measurement and keeps it until the dimension is measured again", () => {
  const a = first();
  a.dimensions.tests.minorsWeighed = 284;
  const s1 = applyRun(null, a);
  assert.equal(s1.dims.tests.minorsWeighed, 284);
  assert.ok(!("minorsWeighed" in s1.dims.docs));
  const s2 = applyRun(s1, run("20261202T100000Z-bbbb", { docs: [95, "A"] }));
  assert.equal(s2.dims.tests.minorsWeighed, 284);
  const s3 = applyRun(s2, run("20261203T100000Z-cccc", { tests: [90, "A"] }));
  assert.ok(!("minorsWeighed" in s3.dims.tests));
});

// ---- readRecord ----

/** A record nothing ever scored, measuring `dims` ({ dim: { C?, I?, M? } }), as it passes validateRun; `loc` is its census's. */
const unscored = (dims, { loc, ...extra } = {}) => ({
  schema: 1, runId: "20261130T090000-abc1234", date: "2026-11-30", findings: [], dims: { run: Object.keys(dims), skipped: [] },
  dimensions: Object.fromEntries(Object.entries(dims).map(([d, c]) => [d, { grade: "F", C: 0, I: 0, M: 0, ...c }])),
  overall: { grade: "F", bump: false }, ...(loc === undefined ? {} : { census: { loc } }), ...extra,
});

test("readRecord refuses what is no record of this schema, in the words the board shows", () => {
  for (const value of [[], null, "x", 3, undefined]) assert.deepEqual(readRecord(value), { cause: "run.json is not an object" });
  assert.deepEqual(readRecord({ schema: 2 }), { cause: "schema 2 — board knows 1" });
  assert.deepEqual(readRecord({}), { cause: "schema undefined — board knows 1" });
  assert.deepEqual(readRecord({ schema: 1 }), { cause: "runId is missing (+4 more)" });
  assert.deepEqual(readRecord({ ...first(), date: 3 }), { cause: "date is missing" });
});

test("readRecord refuses a record with a broken state block, once the record itself is valid", () => {
  const broken = { ...first(), state: { basis: ["nope"], overall: { grade: null, score: null, heldBy: null }, dims: {} } };
  assert.deepEqual(readRecord(broken), { cause: "state.basis must end with the record's own runId" });
  assert.deepEqual(readRecord({ ...broken, date: 3 }), { cause: "date is missing" });
});

test("readRecord names what a valid record throws when it is folded", () => {
  // The first read is validateRun's; the throw must come from the fold, where it used to reach every row of the board.
  let reads = 0;
  const throwing = Object.defineProperty(first(), "commit", { enumerable: true, get: () => { if (reads++ > 0) throw new Error("boom"); return "aaa1111"; } });
  assert.deepEqual(readRecord(throwing), { cause: "could not read the record — boom" });
});

test("readRecord answers with a cause, and never throws, for JSON whose value has no text form", () => {
  // Parsed, as a file is: an object whose own `toString` is no function throws when a cause quotes it, and so does an array nested too deep to join.
  const noText = JSON.parse('{"toString":1}');
  const deep = JSON.parse("[".repeat(100000) + "]".repeat(100000));
  const finding = { id: "F1", status: "new", severity: "Minor", dimensions: ["docs"] };
  const withFinding = (extra) => ({ ...first(), findings: [{ ...finding, ...extra }] });
  assert.ok("run" in readRecord(withFinding({})), "the finding itself is a valid one");
  const cause = "could not read the record — Cannot convert object to primitive value";
  assert.deepEqual(readRecord({ schema: noText }), { cause });
  for (const key of ["id", "status", "severity", "origin"]) assert.deepEqual(readRecord(withFinding({ [key]: noText })), { cause }, key);
  for (const value of [{ schema: deep }, withFinding({ status: deep })]) assert.match(readRecord(value).cause, /^could not read the record — /);
});

test("readRecord returns a scored record as the same object, also when a score is not the rule's or nothing ran", () => {
  const scored = first();
  assert.equal(readRecord(scored).run, scored);
  const off = unscored({ bugs: { C: 1, score: 60 } }, { overall: { grade: "F", score: 60 } });
  const nothing = unscored({}, { overall: { grade: null, score: null } });
  for (const r of [off, nothing]) {
    const out = readRecord(r);
    assert.equal(out.run, r);
    assert.equal(out.regraded, undefined);
  }
});

test("readRecord regrades a record without scores whole and keeps the printed letter", () => {
  const out = readRecord(unscored({ bugs: { C: 1 }, docs: {} }, { loc: { total: 0, source: 100000, docs: 100000 } }));
  assert.deepEqual(out.regraded, { printed: "F" });
  assert.deepEqual([out.run.dimensions.bugs.score, out.run.dimensions.bugs.grade], [50, "D"]);
  assert.deepEqual([out.run.dimensions.docs.score, out.run.dimensions.docs.grade], [100, "A"]);
  assert.deepEqual(out.run.overall, { grade: "C", bump: false, score: 65, heldBy: "bugs" });
});

test("readRecord regrades whole when only some of the scores are there", () => {
  const noDimension = readRecord(unscored({ bugs: { C: 1, score: 99 }, docs: {} }, { overall: { grade: "A", score: 99 } }));
  assert.deepEqual(noDimension.regraded, { printed: "A" });
  assert.equal(noDimension.run.dimensions.bugs.score, 50);
  assert.deepEqual(readRecord(unscored({ bugs: { C: 1, score: 99 } })).regraded, { printed: "F" });
  assert.deepEqual(readRecord(unscored({ bugs: { C: 1 } }, { overall: undefined })).regraded, { printed: null });
});

test("readRecord leaves a ran dimension without an entry or with a count that is none unscored, and out of the overall", () => {
  const alone = readRecord(unscored({ docs: { I: 1 } })).run.overall;
  const missing = unscored({ docs: { I: 1 } });
  missing.dims.run = ["fe-be", "docs"];
  const broken = [{ M: null }, { I: -1 }, { C: 1.5 }].map((counts) => unscored({ "fe-be": counts, docs: { I: 1 } }));
  for (const r of [missing, ...broken]) {
    const { run: out } = readRecord(r);
    assert.deepEqual([out.dimensions["fe-be"].score, out.dimensions["fe-be"].grade], [null, null]);
    assert.deepEqual(out.overall, alone);
  }
});

test("readRecord scores an imported record without a line count with no Minor term", () => {
  const imported = { from: "x", at: "y" };
  for (const extra of [{ imported, loc: null }, { imported }]) assert.equal(readRecord(unscored({ bugs: { M: 10 } }, extra)).run.dimensions.bugs.score, 100);
});

test("readRecord does not change the record it is given", () => {
  const r = unscored({ bugs: { C: 1, note: "old" }, docs: {} });
  const copy = structuredClone(r);
  readRecord(r);
  assert.deepEqual(r, copy);
});
