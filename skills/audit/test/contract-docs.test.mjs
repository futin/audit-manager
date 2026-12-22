// Guards on the in-repo contract docs: every contract a script cites must be a file in this repo, and run-json.md's *checked* marks must be exactly the
// fields validateRun rejects on — a doc that drifts from the code is the defect these docs exist to prevent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateRun } from "../run-schema.mjs";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.join(SKILL_DIR, "..", "..");
const scripts = fs.readdirSync(SKILL_DIR).filter((f) => f.endsWith(".mjs"));

/** The `//` and `/* … *\/` comment text of a script. */
function comments(src) {
  return [...src.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g)].map((m) => m[0]).join("\n");
}

test("every contract doc a skill script's comments cite is a file in this repo", () => {
  assert.ok(scripts.length > 10, "found no skill scripts");
  for (const file of scripts) {
    const text = comments(fs.readFileSync(path.join(SKILL_DIR, file), "utf8"));
    assert.doesNotMatch(text, /claude-global/, `${file} cites a doc outside this repo`);
    assert.doesNotMatch(text, /PLAN\.md/, `${file} cites PLAN.md, the historical build plan, as a contract`);
    for (const [cited] of text.matchAll(/docs\/[\w./-]+\.md/g)) {
      assert.ok(fs.existsSync(path.join(REPO, cited)), `${file} cites ${cited}, which is not in this repo`);
    }
  }
});

test("ledger.mjs and census.mjs name their in-repo contracts", () => {
  assert.match(comments(fs.readFileSync(path.join(SKILL_DIR, "ledger.mjs"), "utf8")), /docs\/subsystems\/coverage-json\.md/);
  assert.match(comments(fs.readFileSync(path.join(SKILL_DIR, "census.mjs"), "utf8")), /SKILL\.md §1/);
});

const runJsonMd = fs.readFileSync(path.join(REPO, "docs", "subsystems", "run-json.md"), "utf8");

/** `## <name>` section body of run-json.md. */
function section(name) {
  const lines = runJsonMd.split("\n");
  const start = lines.findIndex((l) => l === `## ${name}`);
  assert.ok(start >= 0, `run-json.md has no "## ${name}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** Field names of the table rows in `lines` marked *checked*, plus `<intro>` when a non-table line of the section is. */
function checkedIn(lines) {
  const out = [];
  for (const line of lines) {
    if (!/\*checked/i.test(line)) continue;
    out.push(line.startsWith("| `") ? line.match(/^\| `([^`]+)`/)[1] : "<intro>");
  }
  return out.sort();
}

test("run-json.md marks exactly the fields validateRun checks", () => {
  assert.deepEqual(checkedIn(section("Header")), ["census.loc", "cost", "date", "dims.run", "dims.skipped", "evidenceId", "overall", "runId", "schema"]);
  assert.deepEqual(checkedIn(section("`dimensions`")), ["<intro>", "score"]);
  assert.deepEqual(checkedIn(section("`findings`")), ["<intro>", "dimensions", "id", "reason", "severity", "status"]);
});

const fixture = () => JSON.parse(fs.readFileSync(path.join(SKILL_DIR, "test", "fixture-report", "run.json"), "utf8"));
const firstDim = (run) => Object.keys(run.dimensions)[0];

// One break per *checked* mark above; each must make validateRun complain.
const CHECKED = {
  schema: (r) => { r.schema = 2; },
  runId: (r) => { delete r.runId; },
  date: (r) => { delete r.date; },
  "dims.run": (r) => { r.dims.run = "fe-be"; },
  "dims.skipped": (r) => { r.dims.skipped = null; },
  evidenceId: (r) => { r.evidenceId = "not-a-uuid"; },
  "overall.score": (r) => { r.overall.score = 101; },
  "overall.heldBy": (r) => { r.overall.heldBy = 3; },
  "census.loc": (r) => { r.census = { ...r.census, loc: { source: 1200 } }; },
  dimensions: (r) => { r.dimensions = null; },
  "dimensions.*.score": (r) => { r.dimensions[firstDim(r)].score = 1.5; },
  findings: (r) => { r.findings = {}; },
  "finding id": (r) => { delete r.findings[0].id; },
  "finding severity": (r) => { r.findings[0].severity = "Major"; },
  "finding dimensions": (r) => { r.findings[0].dimensions = []; },
  "finding status": (r) => { r.findings[0].status = "open"; },
  "finding reason": (r) => { r.findings[0].status = "carried-not-run"; delete r.findings[0].reason; },
};

// Fields the doc leaves unmarked; validateRun must accept a record that breaks them.
const UNCHECKED = {
  tier: (r) => { r.tier = "medium"; },
  repo: (r) => { r.repo = 5; },
  "overall.grade": (r) => { r.overall.grade = "Z"; },
  "dimensions.*.grade": (r) => { r.dimensions[firstDim(r)].grade = 7; },
  "finding file": (r) => { r.findings[0].file = 5; },
  "finding cited": (r) => { r.findings[0].cited = "x"; },
};

test("validateRun rejects a break in each *checked* field and accepts one in an unmarked field", () => {
  assert.deepEqual(validateRun(fixture()), []);
  for (const [field, breakIt] of Object.entries(CHECKED)) {
    const run = fixture();
    breakIt(run);
    assert.ok(validateRun(run).length > 0, `validateRun accepts a broken ${field}`);
  }
  for (const [field, breakIt] of Object.entries(UNCHECKED)) {
    const run = fixture();
    breakIt(run);
    assert.deepEqual(validateRun(run), [], `validateRun rejects ${field}, which run-json.md does not mark *checked*`);
  }
});

test("run-json.md documents asOf and the reconciled state, and reconcile-land.mjs cites a section that exists", () => {
  const doc = fs.readFileSync(path.join(REPO, "docs", "subsystems", "run-json.md"), "utf8");
  assert.match(doc, /`state\.asOf`/);
  assert.match(doc, /^## Reconcile$/m);
  assert.match(fs.readFileSync(path.join(SKILL_DIR, "reconcile-land.mjs"), "utf8"), /run-json\.md, "Reconcile"/);
});

test("run-json.md names the dependency findings' keys, their resolved texts, the not-checked skip and the script-filed mode", () => {
  const doc = fs.readFileSync(path.join(REPO, "docs", "subsystems", "run-json.md"), "utf8");
  const row = (field) => doc.split("\n").find((l) => l.startsWith(`| \`${field}\` |`));
  for (const key of ["`deps:<package>`", "`deps-behind`"]) assert.ok(row("key").includes(key), key);
  for (const text of ["`deps: no longer vulnerable or deprecated`", "`deps: no direct dependency behind`", "`<source>: duplicate of <id>`", "\\| `deps`"]) {
    assert.ok(row("verification").includes(text), text);
  }
  assert.ok(row("dims.skipped").includes("`not checked: <cause>`"));
  assert.ok(row("mode").includes("`script-filed`"));
  assert.match(doc, /`not checked: <cause>`[^.]*left as it was/);
});
