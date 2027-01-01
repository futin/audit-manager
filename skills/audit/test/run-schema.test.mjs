import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GRADED_STATUSES, isNotChecked, NOT_CHECKED_PREFIX, OPEN_STATUSES, PRIOR_OPEN_STATUSES, STATUS_CLASS, STATUSES, validateRun,
} from "../run-schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, "fixture-report", "run.json"), "utf8"));
const sorted = (set) => [...set].sort();

test("STATUSES is the seven statuses in report order", () => {
  assert.deepEqual([...STATUSES], ["new", "still-open", "carried-unchanged", "carried-deferred", "carried-not-run", "resolved", "refuted"]);
});

test("the open, graded and prior-open sets are exactly the ones the classification names", () => {
  assert.deepEqual(sorted(OPEN_STATUSES), sorted(["new", "still-open", "carried-unchanged", "carried-deferred", "carried-not-run"]));
  assert.deepEqual(sorted(GRADED_STATUSES), sorted(["new", "still-open", "carried-unchanged", "carried-deferred"]));
  assert.deepEqual(sorted(PRIOR_OPEN_STATUSES), sorted(["still-open", "carried-unchanged", "carried-deferred", "carried-not-run"]));
});

test("every STATUS_CLASS entry is exactly { open, graded, priorOpen } booleans, and graded and priorOpen imply open", () => {
  assert.deepEqual(Object.keys(STATUS_CLASS), [...STATUSES]);
  for (const [status, cls] of Object.entries(STATUS_CLASS)) {
    assert.deepEqual(Object.keys(cls).sort(), ["graded", "open", "priorOpen"], status);
    for (const v of Object.values(cls)) assert.equal(typeof v, "boolean", status);
  }
  for (const s of GRADED_STATUSES) assert.ok(OPEN_STATUSES.has(s), `graded ${s} is open`);
  for (const s of PRIOR_OPEN_STATUSES) assert.ok(OPEN_STATUSES.has(s), `prior-open ${s} is open`);
});

test("STATUS_CLASS and STATUSES are frozen", () => {
  assert.ok(Object.isFrozen(STATUS_CLASS));
  assert.ok(Object.isFrozen(STATUSES));
  for (const cls of Object.values(STATUS_CLASS)) assert.ok(Object.isFrozen(cls));
});

test("validateRun names all seven statuses when a finding's status is unknown", () => {
  const bad = fixture();
  bad.findings[0].status = "open";
  const error = validateRun(bad).find((e) => /status/.test(e));
  assert.match(error, /status "open" is not one of new \| still-open \| carried-unchanged \| carried-deferred \| carried-not-run \| resolved \| refuted$/);
});

test("validateRun accepts the fixture and rejects an unknown status and a missing runId", () => {
  assert.deepEqual(validateRun(fixture()), []);
  const bad = fixture();
  bad.findings[0].status = "open";
  assert.ok(validateRun(bad).some((e) => /status/.test(e) && /open/.test(e)), validateRun(bad).join("; "));
  const noId = fixture();
  delete noId.runId;
  assert.ok(validateRun(noId).some((e) => /runId/.test(e)));
});

test("validateRun names a bad severity, an empty dimensions list and a carried-not-run finding without a valid reason", () => {
  const bad = fixture();
  bad.findings[0].severity = "urgent";
  assert.ok(validateRun(bad).some((e) => /severity "urgent" is not one of/.test(e)), validateRun(bad).join("; "));

  const empty = fixture();
  empty.findings[0].dimensions = [];
  assert.ok(validateRun(empty).some((e) => /dimensions must be a non-empty array/.test(e)), validateRun(empty).join("; "));

  for (const reason of [undefined, "because"]) {
    const carried = fixture();
    carried.findings[0].status = "carried-not-run";
    if (reason === undefined) delete carried.findings[0].reason;
    else carried.findings[0].reason = reason;
    const errors = validateRun(carried);
    assert.ok(errors.some((e) => /carried-not-run finding needs reason dimension not run \| auditor at line cap/.test(e)), `${reason}: ${errors.join("; ")}`);
  }

  const ok = fixture();
  ok.findings[0].status = "carried-not-run";
  ok.findings[0].reason = "auditor at line cap";
  assert.ok(!validateRun(ok).some((e) => /carried-not-run/.test(e)));
});

test("validateRun accepts scores, absent scores, an E grade and a null overall.score", () => {
  const scored = fixture();
  scored.dimensions[Object.keys(scored.dimensions)[0]].score = 63;
  scored.overall = { grade: "C", bump: false, score: 63, heldBy: Object.keys(scored.dimensions)[0] };
  assert.deepEqual(validateRun(scored), []);
  const e = fixture();
  e.dimensions[Object.keys(e.dimensions)[0]].grade = "E";
  e.overall = { grade: "E", bump: false, score: null };
  assert.deepEqual(validateRun(e), []);
});

test("validateRun accepts the boundary scores 0 and 100 on a dimension and on overall", () => {
  const dim = Object.keys(fixture().dimensions)[0];
  for (const score of [0, 100]) {
    const run = fixture();
    run.dimensions[dim].score = score;
    run.overall = { grade: "B", bump: false, score };
    assert.deepEqual(validateRun(run), [], String(score));
  }
});

test("validateRun rejects a malformed score or heldBy with one sentence naming the field", () => {
  const dim = Object.keys(fixture().dimensions)[0];
  for (const bad of [101, -1, 62.5, "63"]) {
    const run = fixture();
    run.dimensions[dim].score = bad;
    const errors = validateRun(run);
    assert.equal(errors.length, 1, errors.join("; "));
    assert.match(errors[0], new RegExp(`dimensions\\.${dim}\\.score`));
  }
  const over = fixture();
  over.overall = { grade: "B", bump: false, score: 100.5 };
  assert.match(validateRun(over).join("; "), /overall\.score/);
  const held = fixture();
  held.overall = { grade: "B", bump: false, score: 50, heldBy: 7 };
  assert.match(validateRun(held).join("; "), /overall\.heldBy/);
});

test("validateRun rejects a malformed census or census.loc with a sentence naming the field", () => {
  const cases = [
    [{ loc: { source: 1200 } }, /^census\.loc\.total/],
    [{ loc: { total: "12", source: null, docs: null } }, /^census\.loc\.total/],
    [{ loc: { total: 10, source: -1, docs: null } }, /^census\.loc\.source/],
    [{ loc: { total: 10, source: null, docs: Infinity } }, /^census\.loc\.docs/],
    [{ loc: 7 }, /^census\.loc /],
    [7, /^census /],
    [[], /^census /],
  ];
  for (const [census, cause] of cases) {
    const run = fixture();
    run.census = census;
    const errors = validateRun(run);
    assert.equal(errors.length, 1, `${JSON.stringify(census)}: ${errors.join("; ")}`);
    assert.match(errors[0], cause);
  }
});

test("validateRun accepts census absent, null, loc null, loc with null source/docs and loc with numbers", () => {
  for (const census of [undefined, null, { loc: null }, { loc: { total: 10, source: null, docs: null } }, { loc: { total: 10 } }, { loc: { total: 10, source: 8, docs: 2 } }]) {
    const run = fixture();
    if (census === undefined) delete run.census;
    else run.census = census;
    assert.deepEqual(validateRun(run), [], JSON.stringify(census));
  }
});

test("validateRun rejects a malformed dims.skipped entry, dims.run entry or overall with a sentence naming the field", () => {
  const cases = [
    [(r) => { r.dims.skipped = [null]; }, /^dims\.skipped\[0\] must be \{ dim, reason \}/],
    [(r) => { r.dims.skipped = [{ dim: 1, reason: "x" }]; }, /^dims\.skipped\[0\] must be \{ dim, reason \}/],
    [(r) => { r.dims.skipped = [{ dim: "docs" }]; }, /^dims\.skipped\[0\] must be \{ dim, reason \}/],
    [(r) => { r.dims.run = [null]; }, /^dims\.run\[0\] must be a dimension name/],
    [(r) => { r.overall = 5; }, /^overall must be an object or null/],
    [(r) => { r.overall = []; }, /^overall must be an object or null/],
  ];
  for (const [mutate, cause] of cases) {
    const run = fixture();
    mutate(run);
    const errors = validateRun(run);
    assert.equal(errors.length, 1, `${mutate}: ${errors.join("; ")}`);
    assert.match(errors[0], cause);
  }
});

test("validateRun still accepts a null overall and a null dimension entry", () => {
  const run = fixture();
  run.overall = null;
  assert.deepEqual(validateRun(run), []);
  const dim = fixture();
  dim.dimensions[Object.keys(dim.dimensions)[0]] = null;
  assert.deepEqual(validateRun(dim), []);
});

test("validateRun rejects a malformed cost with a sentence naming each bad field", () => {
  const usage = { inputTotal: 10, input: 4, cacheRead: 3, cacheCreation: 3, output: 2, messages: 1 };
  const cases = [
    [{ agents: 3 }, /^cost\.auditors /, /^cost\.skeptics /],
    [{ agents: 3, auditors: usage }, /^cost\.skeptics /],
    [{ agents: "3", auditors: usage, skeptics: usage }, /^cost\.agents /],
    [{ agents: 3, auditors: { ...usage, inputTotal: "10" }, skeptics: usage }, /^cost\.auditors\.inputTotal /],
    [{ agents: 3, auditors: usage, skeptics: { ...usage, messages: -1 } }, /^cost\.skeptics\.messages /],
    [{ agents: 3, auditors: [], skeptics: usage }, /^cost\.auditors /],
    [7, /^cost /],
    [[], /^cost /],
  ];
  for (const [cost, ...causes] of cases) {
    const run = fixture();
    run.cost = cost;
    const errors = validateRun(run);
    assert.equal(errors.length, causes.length, `${JSON.stringify(cost)}: ${errors.join("; ")}`);
    causes.forEach((cause, i) => assert.match(errors[i], cause));
  }
});

test("validateRun accepts cost absent, null and the fixture's full cost", () => {
  for (const cost of [undefined, null, "fixture"]) {
    const run = fixture();
    if (cost === undefined) delete run.cost;
    else if (cost !== "fixture") run.cost = cost;
    assert.deepEqual(validateRun(run), [], String(cost));
  }
});

test("validateRun rejects a record that is not an object", () => {
  for (const run of [null, undefined, 42, "run"]) assert.deepEqual(validateRun(run), ["run.json is not an object"], String(run));
});

test("validateRun names each missing structural part: date, dims arrays, dimensions, findings and a finding's id", () => {
  const cases = [
    ["no date", (r) => delete r.date, "date is missing"],
    ["date not a string", (r) => (r.date = 20261211), "date is missing"],
    ["no dims", (r) => delete r.dims, "dims.run and dims.skipped must be arrays"],
    ["dims.run not an array", (r) => (r.dims.run = "tests"), "dims.run and dims.skipped must be arrays"],
    ["dims.skipped not an array", (r) => delete r.dims.skipped, "dims.run and dims.skipped must be arrays"],
    ["no dimensions", (r) => delete r.dimensions, "dimensions is missing"],
    ["findings not an array", (r) => (r.findings = {}), "findings must be an array"],
    ["finding without id", (r) => delete r.findings[0].id, "finding 1: id is missing"],
    ["finding with an empty id", (r) => (r.findings[0].id = ""), "finding 1: id is missing"],
  ];
  for (const [name, mutate, message] of cases) {
    const run = fixture();
    mutate(run);
    assert.ok(validateRun(run).includes(message), `${name}: ${validateRun(run).join("; ")}`);
  }
});

test("the fixture record with none of the optional cost keys is valid", () => {
  assert.deepEqual(validateRun(fixture()), []);
});

test("cost.<side>.toolCalls / peakContext / compacted, when present, must be a number of at least 0", () => {
  for (const [side, key, value] of [["auditors", "toolCalls", -1], ["skeptics", "peakContext", "9"], ["auditors", "compacted", null]]) {
    const run = fixture();
    run.cost[side][key] = value;
    assert.ok(validateRun(run).includes(`cost.${side}.${key} must be a number of at least 0`), `${side}.${key}`);
  }
});

test("cost.orchestrator is optional; when present it is token counts by the auditors' rule", () => {
  const usage = { inputTotal: 10, input: 4, cacheRead: 3, cacheCreation: 3, output: 2, messages: 1, toolCalls: 0, peakContext: 7, compacted: 0 };
  const withOrchestrator = (orchestrator) => {
    const run = fixture();
    run.cost.orchestrator = orchestrator;
    return validateRun(run);
  };
  assert.deepEqual(withOrchestrator(usage), []);
  assert.deepEqual(withOrchestrator({ ...usage, output: -1 }), ["cost.orchestrator.output must be a number of at least 0"]);
  assert.deepEqual(withOrchestrator({ ...usage, compacted: "1" }), ["cost.orchestrator.compacted must be a number of at least 0"]);
  assert.deepEqual(withOrchestrator(5), ["cost.orchestrator must be an object of token counts"]);
  const old = fixture();
  delete old.cost.orchestrator;
  assert.deepEqual(validateRun(old), []);
});

test("cost.auditorAgent must be a non-empty string when present", () => {
  for (const value of ["", 5]) {
    const run = fixture();
    run.cost.auditorAgent = value;
    assert.deepEqual(validateRun(run), ["cost.auditorAgent must be a non-empty string"], String(value));
  }
  for (const value of ["mixed", "audit-manager:auditor"]) {
    const run = fixture();
    run.cost.auditorAgent = value;
    assert.deepEqual(validateRun(run), [], value);
  }
});

test("carried-deferred validates as an open graded prior", () => {
  const run = fixture();
  Object.assign(run.findings[0], { status: "carried-deferred", verification: "not re-checked — over this run's read budget" });
  assert.deepEqual(validateRun(run), []);
});

test("evidenceId: absent and a canonical UUID pass; an uppercase, braced, empty or non-string id is named", () => {
  assert.deepEqual(validateRun(fixture()), []);
  const ok = fixture();
  ok.evidenceId = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
  assert.deepEqual(validateRun(ok), []);
  for (const bad of ["0F8E2C1A-7B3D-4C5E-9A1B-2C3D4E5F6A7B", "{0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b}", "", "not-a-uuid", 7, null]) {
    const run = fixture();
    run.evidenceId = bad;
    assert.deepEqual(validateRun(run), ["evidenceId must be a canonical lowercase UUID"], String(bad));
  }
});

test("isNotChecked: only a reason that starts with the not-checked prefix", () => {
  assert.equal(NOT_CHECKED_PREFIX, "not checked: ");
  assert.equal(isNotChecked("not checked: pnpm audit timed out"), true);
  for (const reason of ["not requested", "no pnpm project at the audited root", "", undefined]) assert.equal(isNotChecked(reason), false, String(reason));
});

/** `validateRun`'s errors for the fixture with `mutate` applied. */
const errorsAfter = (mutate) => {
  const run = fixture();
  mutate(run);
  return validateRun(run);
};
/** Makes the first finding a `new` one without a key, then applies `fields`. */
const newFinding = (fields) => (run) => {
  delete run.findings[0].key;
  Object.assign(run.findings[0], { status: "new" }, fields);
};
/** Asserts exactly one error, matching `re`. */
const onlyError = (errors, re) => {
  assert.equal(errors.length, 1, errors.join("; "));
  assert.match(errors[0], re);
};

test("validateRun accepts a record without origin, standsFor or minorsWeighed", () => {
  const run = fixture();
  assert.ok(run.findings.every((f) => f.origin === undefined && f.standsFor === undefined));
  assert.ok(Object.values(run.dimensions).every((d) => d.minorsWeighed === undefined));
  assert.deepEqual(validateRun(run), []);
});

test("validateRun accepts origin introduced or older on a new unkeyed finding and rejects any other use", () => {
  for (const origin of ["introduced", "older"]) assert.deepEqual(errorsAfter(newFinding({ origin })), [], origin);
  const at = /^finding 1 \([^)]+\): /.source;
  onlyError(errorsAfter(newFinding({ origin: "recent" })), new RegExp(`${at}origin "recent" is not one of introduced \\| older$`));
  onlyError(errorsAfter(newFinding({ status: "still-open", origin: "older" })), new RegExp(`${at}origin is only for a new finding without a key$`));
  onlyError(errorsAfter(newFinding({ key: "tests-sync:src/a.ts", origin: "older" })), new RegExp(`${at}origin is only for a new finding without a key$`));
});

test("validateRun takes standsFor as a whole number of at least 1", () => {
  for (const standsFor of [1, 212]) assert.deepEqual(errorsAfter(newFinding({ standsFor })), [], String(standsFor));
  for (const standsFor of [0, -1, 1.5, "2", null]) {
    onlyError(errorsAfter(newFinding({ standsFor })), /^finding 1 \([^)]+\): standsFor must be a whole number of at least 1$/);
  }
});

test("validateRun takes a dimension's minorsWeighed as a whole number of at least 1", () => {
  const set = (minorsWeighed) => errorsAfter((run) => { run.dimensions.tests = { grade: "C", C: 0, I: 0, M: 1, buckets: null, minorsWeighed }; });
  assert.deepEqual(set(284), []);
  for (const bad of [0, 1.5, null]) onlyError(set(bad), /^dimensions\.tests\.minorsWeighed must be a whole number of at least 1$/);
});

test("validateRun names each field the board renders when it holds a wrong type, with exactly one error", () => {
  const dim = Object.keys(fixture().dimensions)[0];
  const text = (field) => [5, true, {}, null].map((v) => [`finding ${field} ${JSON.stringify(v)}`, newFinding({ [field]: v }), new RegExp(`^finding 1 \\([^)]+\\): ${field} must be a string$`)]);
  const onFinding = (field, values, rest) =>
    values.map((v) => [`finding ${field} ${JSON.stringify(v)}`, newFinding({ [field]: v }), new RegExp(`^finding 1 \\([^)]+\\): ${field} ${rest}$`)]);
  const onRun = (field, values, rest) => values.map((v) => [`${field} ${JSON.stringify(v)}`, (r) => { r[field] = v; }, new RegExp(`^${field} ${rest}$`)]);
  const onDim = (field, values, rest) =>
    values.map((v) => [`dimension ${field} ${JSON.stringify(v)}`, (r) => { r.dimensions[dim][field] = v; }, new RegExp(`^dimensions\\.${dim}\\.${field} ${rest}$`)]);
  const cases = [
    ...["claim", "evidence", "failureScenario", "verification", "fix", "file", "key"].flatMap(text),
    ...onFinding("firstSeen", [5, null, {}, "", "29 Nov", "2026-11-29T10:00:00Z"], "must be a YYYY-MM-DD date"),
    ...onFinding("line", ["3", {}, [], true, Infinity], "must be a number or null"),
    ...onFinding("cited", ["a.ts", null, {}, [null], ["a.ts"], [{}], [{ path: 5 }], [{ path: "a.ts", v: null }], [{ path: "a.ts", v: 5 }]], "must be an array of \\{ path, v\\? \\}"),
    ...onFinding("dimensions", [[{}], ["bugs", 5], [null]], "must hold dimension names"),
    ...onRun("commit", [5, {}, true], "must be a string or null"),
    ...onRun("tier", [5, {}, []], "must be a string or null"),
    ...["notCovered", "unparsed"].flatMap((field) => onRun(field, ["abc", {}, null, [5], ["a", {}]], "must be an array of strings")),
    ...[5, {}].map((v) => [`overall.grade ${JSON.stringify(v)}`, (r) => { r.overall.grade = v; }, /^overall\.grade must be a string or null$/]),
    ...onDim("grade", [5, {}], "must be a string or null"),
    ...onDim("summary", [5, {}, null], "must be a string"),
  ];
  for (const [name, mutate, re] of cases) {
    const errors = errorsAfter(mutate);
    assert.equal(errors.length, 1, `${name}: ${errors.join("; ") || "no error"}`);
    assert.match(errors[0], re, name);
  }
});

test("validateRun accepts a record with none of the optional fields, and null where a writer puts it", () => {
  const minimal = {
    schema: 1, runId: "20261130T090000-abc1234", date: "2026-11-30", dims: { run: ["fe-be"], skipped: [] }, dimensions: {},
    findings: [{ id: "F-1", status: "new", severity: "Minor", dimensions: ["fe-be"] }],
  };
  assert.deepEqual(validateRun(minimal), []);
  const dim = Object.keys(fixture().dimensions)[0];
  const accepted = {
    "line null": newFinding({ line: null }),
    "line absent": (r) => { delete r.findings[0].line; },
    "a field set to undefined, before the record is serialised": newFinding({ claim: undefined, line: undefined, fix: undefined, cited: undefined, firstSeen: undefined }),
    "a cited file without v": newFinding({ cited: [{ path: "gone.ts" }, { path: "a.ts", v: "a1" }] }),
    "cited empty": newFinding({ cited: [] }),
    "commit null": (r) => { r.commit = null; },
    // `import-legacy.mjs` writes it for a report whose header names no tier.
    "tier null": (r) => { r.tier = null; },
    "overall.grade null": (r) => { r.overall.grade = null; },
    "a dimension's grade null": (r) => { r.dimensions[dim].grade = null; },
    "a dimension without a summary": (r) => { delete r.dimensions[dim].summary; },
    "empty lists": (r) => { r.notCovered = []; r.unparsed = []; },
  };
  for (const [name, mutate] of Object.entries(accepted)) assert.deepEqual(errorsAfter(mutate), [], name);
});
