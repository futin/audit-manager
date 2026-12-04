// improve-json.md's *checked* marks must be exactly the fields validateLoop / validateRound / validateCiFix reject on, and its JSON examples must parse
// and validate.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateLoop } from "../loop-state.mjs";
import { validateCiFix, validateRound } from "../round.mjs";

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

test("the doc marks exactly the fields validateLoop checks", () => {
  assert.deepEqual(checkedIn(section("loop.json")), ["beat", "dimension", "dims", "kind", "loopId", "rounds", "schema", "status", "stopCommand", "target.score"]);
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
  assert.deepEqual(validateCiFix(example(section("ci-fix-r<n>.json"))), []);
});
