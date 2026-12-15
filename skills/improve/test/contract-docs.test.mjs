// improve-json.md's *checked* marks must be exactly the fields validateLoop / validateRound / validateMeasure / validateCiFix reject on, and its JSON
// examples must parse and validate.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateLoop } from "../loop-state.mjs";
import { validateResolve, validateCiFix, validateMeasure, validateRound } from "../round.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = fs.readFileSync(path.join(REPO, "docs", "subsystems", "improve-json.md"), "utf8");

/** `## <name>` section body of the doc, as lines. */
function section(name) {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l === `## ${name}`);
  assert.ok(start >= 0, `improve-json.md has no "## ${name}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** Field names of the table rows marked *checked*. */
const checkedIn = (lines) =>
  lines.filter((l) => /\*checked/i.test(l)).map((l) => l.match(/^\| `([^`]+)`/)[1]).sort();

/** The section's ```json example, parsed. */
function example(lines) {
  const text = lines.join("\n").match(/```json\n([\s\S]*?)\n```/);
  assert.ok(text, "section has no json example");
  return JSON.parse(text[1]);
}

/** Field names of every table row (the first backticked name of the row's first cell). */
const fieldsIn = (lines) => lines.filter((l) => /^\| `/.test(l)).map((l) => l.match(/^\| `([^`]+)`/)[1]);

/** `obj` with the dotted `field` set to `value`, creating the objects on the way. */
function setPath(obj, field, value) {
  const keys = field.split(".");
  let at = obj;
  for (const k of keys.slice(0, -1)) at = at[k] = at[k] !== null && typeof at[k] === "object" ? at[k] : {};
  at[keys.at(-1)] = value;
  return obj;
}

// Derived, not listed: every field the loop.json table names is set to a value of the wrong type for all of them (an object holding a bogus key), on
// an Improve loop or, for a row marked Measure only, on a Measure loop; the fields validateLoop then rejects must be exactly the rows marked *checked*.
test("the doc marks exactly the fields validateLoop rejects when broken", () => {
  const rows = section("loop.json");
  const improve = example(rows);
  const measure = { ...structuredClone(improve), kind: "measure", dims: ["docs"], dimension: undefined, target: undefined };
  assert.deepEqual(validateLoop(measure), []);
  const rejected = fieldsIn(rows)
    .filter((field) => {
      const row = rows.find((l) => l.startsWith(`| \`${field}\``));
      const loop = structuredClone(/Measure only/.test(row) ? measure : improve);
      return validateLoop(setPath(loop, field, { bogus: true })).length > 0;
    })
    .sort();
  assert.deepEqual(checkedIn(rows), rejected);
  assert.ok(rejected.includes("step.session"), "step.session is rejected unless a string");
});

// One break per *checked* round.json field; each must make validateRound complain. The doc's marks must be exactly these keys.
const ROUND_BREAKS = {
  schema: (r) => { r.schema = 2; },
  round: (r) => { r.round = 0; },
  run: (r) => { delete r.run; },
  reused: (r) => { r.reused = "no"; },
  stop: (r) => { r.stop = "budget"; },
  findings: (r) => { r.findings = {}; },
  "findings[].id": (r) => { delete r.findings[0].id; },
  "findings[].severity": (r) => { r.findings[0].severity = "Major"; },
  "findings[].outcome": (r) => { r.findings[0].outcome = "fixed"; },
  choices: (r) => { r.choices = "x"; },
  checks: (r) => { r.checks = "pass"; },
  "checks.command": (r) => { delete r.checks.command; },
  "checks.result": (r) => { r.checks.result = "ok"; },
  "checks.tail": (r) => { delete r.checks.tail; },
  prs: (r) => { delete r.prs; },
  "prs.audit": (r) => { r.prs.audit = { title: "t" }; },
  "prs.fix": (r) => { r.prs.fix = { body: "b" }; },
};

test("the doc marks exactly the fields validateRound checks, and each is rejected when broken", () => {
  assert.deepEqual(checkedIn(section("round.json")), Object.keys(ROUND_BREAKS).sort());
  const base = example(section("round.json"));
  assert.deepEqual(validateRound(base), []);
  for (const [field, breakIt] of Object.entries(ROUND_BREAKS)) {
    const r = structuredClone(base);
    breakIt(r);
    assert.ok(validateRound(r).length > 0, `validateRound accepts a broken ${field}`);
  }
});

// Rules between round.json fields, not one field's shape: each is stated in the doc (the phrase) and rejected by validateRound (the break).
const ROUND_RULES = [
  [/A Critical is never fixed: its `outcome` is `skipped`/, (r) => { r.findings[0].severity = "Critical"; r.stop = "needs-human"; }],
  [/a round that lists one has `stop: needs-human`/, (r) => { r.findings[0].severity = "Critical"; r.findings[0].outcome = "skipped"; }],
  [/A non-empty list with no `addressed` entry has `stop: needs-human`/, (r) => { r.findings[0].outcome = "disputed"; }],
  [/`reached` has no `addressed` entry/, (r) => { r.stop = "reached"; }],
  [/nor has `provisional`/, (r) => { r.stop = "provisional"; }],
];

test("the doc states each round.json consistency rule validateRound enforces", () => {
  const text = section("round.json").join(" ").replace(/\s+/g, " ");
  const base = example(section("round.json"));
  for (const [phrase, breakIt] of ROUND_RULES) {
    assert.match(text, phrase);
    const r = structuredClone(base);
    breakIt(r);
    assert.ok(validateRound(r).length > 0, `validateRound accepts a round that breaks ${phrase}`);
  }
});

// The same for measure.json and validateMeasure.
const MEASURE_BREAKS = {
  schema: (m) => { m.schema = 2; },
  run: (m) => { m.run = ""; },
  dims: (m) => { m.dims = []; },
  "prs.audit": (m) => { m.prs.audit = null; },
};

test("the doc marks exactly the fields validateMeasure checks, and each is rejected when broken", () => {
  assert.deepEqual(checkedIn(section("measure.json")), Object.keys(MEASURE_BREAKS).sort());
  const base = example(section("measure.json"));
  assert.deepEqual(validateMeasure(base), []);
  for (const [field, breakIt] of Object.entries(MEASURE_BREAKS)) {
    const m = structuredClone(base);
    breakIt(m);
    assert.ok(validateMeasure(m).length > 0, `validateMeasure accepts a broken ${field}`);
  }
});

// The same for ci-fix-r<n>.json and validateCiFix.
const CI_FIX_BREAKS = {
  schema: (r) => { r.schema = 2; },
  round: (r) => { r.round = 0; },
  checks: (r) => { delete r.checks; },
  "checks.command": (r) => { delete r.checks.command; },
  "checks.result": (r) => { r.checks.result = "ok"; },
  "checks.tail": (r) => { r.checks.tail = null; },
  note: (r) => { delete r.note; },
};

test("the doc marks exactly the fields validateCiFix checks, and each is rejected when broken", () => {
  assert.deepEqual(checkedIn(section("ci-fix-r<n>.json")), Object.keys(CI_FIX_BREAKS).sort());
  const base = example(section("ci-fix-r<n>.json"));
  for (const [field, breakIt] of Object.entries(CI_FIX_BREAKS)) {
    const r = structuredClone(base);
    breakIt(r);
    assert.ok(validateCiFix(r).length > 0, `validateCiFix accepts a broken ${field}`);
  }
});

test("the doc's examples are valid", () => {
  assert.deepEqual(validateLoop(example(section("loop.json"))), []);
  assert.deepEqual(validateRound(example(section("round.json"))), []);
  assert.deepEqual(validateMeasure(example(section("measure.json"))), []);
  assert.deepEqual(validateCiFix(example(section("ci-fix-r<n>.json"))), []);
});

test("the doc names resolve-r<n>.json, the new step fields and the resolve invariants", () => {
  const rows = section("loop.json").join("\n");
  for (const f of ["step.run", "step.reconciles", "step.checked", "step.resolved"]) assert.ok(rows.includes(`| \`${f}\``), `no ${f} row`);
  assert.match(rows, /`resolve`/);
  const resolve = section("resolve-r<n>.json");
  assert.deepEqual(validateResolve(example(resolve)), []);
  assert.deepEqual(checkedIn(resolve), ["checks", "checks.command", "checks.result", "checks.tail", "note", "round", "schema"]);
});
