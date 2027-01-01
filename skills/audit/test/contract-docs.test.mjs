// Guards on the in-repo contract docs: every contract a script cites must be a file in this repo, and run-json.md's *checked* marks must be exactly the
// fields validateRun and validateState reject on — a doc that drifts from the code is the defect these docs exist to prevent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateRun } from "../run-schema.mjs";
import { applyRun, regradeRun, validateState } from "../state.mjs";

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

/** The field names in the first cell of a table row: `buckets.unread`, `stale` is two fields of `buckets`. */
function fieldsOf(row) {
  const names = [...row.split(" | ")[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const prefix = names[0].match(/^(\w+\.)\w+$/)?.[1] ?? "";
  return names.map((n) => (n.includes(".") ? n : prefix + n));
}

/** A section's fields, split by whether their table row is marked *checked*; `<intro>` stands for a marked line outside the table. */
function marksOf(name) {
  const checked = [];
  const unchecked = [];
  for (const line of section(name)) {
    const marked = /\*checked/i.test(line);
    if (line.startsWith("| `")) (marked ? checked : unchecked).push(...fieldsOf(line));
    else if (marked) checked.push("<intro>");
  }
  return { checked: checked.sort(), unchecked: unchecked.sort() };
}

/** The report fixture, a valid record; with a state block, as runjson.mjs writes one. */
const fixture = () => JSON.parse(fs.readFileSync(path.join(SKILL_DIR, "test", "fixture-report", "run.json"), "utf8"));
const withState = (run) => ({ ...run, state: applyRun(null, regradeRun(run).run) });
const firstOf = (obj) => Object.values(obj)[0];

/** What checks a section's marks, and a valid record for it: validateState owns the state block's, validateRun every other section's. */
const validatorOf = (name) => (name === "`state`" ? [validateState, () => withState(fixture())] : [validateRun, fixture]);

// Per section, one or more breaks for each field the doc marks *checked*; each must make the validator complain.
const BREAKS = {
  Header: {
    schema: [(r) => { r.schema = 2; }],
    runId: [(r) => { delete r.runId; }],
    date: [(r) => { delete r.date; }],
    evidenceId: [(r) => { r.evidenceId = "not-a-uuid"; }],
    commit: [(r) => { r.commit = 5; }],
    tier: [(r) => { r.tier = {}; }],
    notCovered: [(r) => { r.notCovered = "abc"; }, (r) => { r.notCovered = [5]; }],
    unparsed: [(r) => { r.unparsed = {}; }, (r) => { r.unparsed = [null]; }],
    "dims.run": [(r) => { r.dims.run = "fe-be"; }, (r) => { r.dims.run = [5]; }],
    "dims.skipped": [(r) => { r.dims.skipped = null; }, (r) => { r.dims.skipped = [{ dim: "db" }]; }, (r) => { r.dims.skipped = [{ reason: "no DB" }]; }],
    overall: [(r) => { r.overall = "B"; }, (r) => { r.overall.score = 101; }, (r) => { r.overall.heldBy = 3; }, (r) => { r.overall.grade = {}; }],
    "census.loc": [(r) => { r.census.loc = "many"; }, (r) => { r.census.loc = { source: 1200 }; }, (r) => { r.census.loc.docs = -1; }],
    cost: [
      (r) => { r.cost = "free"; }, (r) => { delete r.cost.agents; }, (r) => { r.cost.auditors = null; }, (r) => { delete r.cost.skeptics.inputTotal; },
      (r) => { r.cost.auditors.toolCalls = "9"; }, (r) => { r.cost.auditorAgent = ""; }, (r) => { r.cost.orchestrator = {}; },
    ],
  },
  "`dimensions`": {
    "<intro>": [(r) => { r.dimensions = null; }],
    grade: [(r) => { firstOf(r.dimensions).grade = {}; }],
    summary: [(r) => { firstOf(r.dimensions).summary = {}; }],
    score: [(r) => { firstOf(r.dimensions).score = 1.5; }],
    minorsWeighed: [(r) => { firstOf(r.dimensions).minorsWeighed = 0; }],
  },
  "`state`": {
    "<intro>": [(r) => { r.state.dims.db.reason = ""; }, (r) => { delete r.state.dims.db.runId; }],
    depth: [(r) => { firstOf(r.state.dims).depth = "quick"; }],
    score: [(r) => { firstOf(r.state.dims).score = 101; }, (r) => { firstOf(r.state.dims).score = 1.5; }, (r) => { firstOf(r.state.dims).score = null; }],
    grade: [(r) => { firstOf(r.state.dims).grade = null; }],
    C: [(r) => { firstOf(r.state.dims).C = -1; }],
    I: [(r) => { firstOf(r.state.dims).I = 0.5; }],
    M: [(r) => { firstOf(r.state.dims).M = null; }],
    runId: [(r) => { delete firstOf(r.state.dims).runId; }],
    commit: [(r) => { firstOf(r.state.dims).commit = 5; }],
    tier: [(r) => { delete firstOf(r.state.dims).tier; }],
    inScope: [(r) => { firstOf(r.state.dims).inScope = "3"; }],
    readShare: [(r) => { firstOf(r.state.dims).readShare = "50%"; }],
    changedSince: [(r) => { delete firstOf(r.state.dims).changedSince; }],
    minorsWeighed: [(r) => { firstOf(r.state.dims).minorsWeighed = 1.5; }],
    "state.basis": [(r) => { r.state.basis = []; }, (r) => { r.state.basis.unshift(5); }, (r) => { r.state.basis.push("another-run"); }],
    "state.overall": [(r) => { r.state.overall = null; }, (r) => { r.state.overall.score = "80"; }],
    "state.asOf": [(r) => { r.state.asOf = "main"; }],
    "state.dims[dim]": [
      (r) => { r.state.dims = []; }, (r) => { r.state.dims.style = firstOf(r.state.dims); }, (r) => { firstOf(r.state.dims).status = "guessed"; },
    ],
  },
  "`findings`": {
    "<intro>": [(r) => { r.findings = {}; }],
    id: [(r) => { delete r.findings[0].id; }],
    severity: [(r) => { r.findings[0].severity = "Major"; }],
    dimensions: [(r) => { r.findings[0].dimensions = []; }, (r) => { r.findings[0].dimensions = [{}]; }],
    file: [(r) => { r.findings[0].file = 5; }],
    line: [(r) => { r.findings[0].line = "3"; }],
    claim: [(r) => { r.findings[0].claim = {}; }],
    evidence: [(r) => { r.findings[0].evidence = {}; }],
    failureScenario: [(r) => { r.findings[0].failureScenario = 5; }],
    verification: [(r) => { r.findings[0].verification = true; }],
    firstSeen: [(r) => { r.findings[0].firstSeen = 5; }, (r) => { r.findings[0].firstSeen = "29 Nov"; }],
    cited: [(r) => { r.findings[0].cited = [null]; }, (r) => { r.findings[0].cited = [{ path: "a.ts", v: 5 }]; }],
    fix: [(r) => { r.findings[0].fix = {}; }],
    key: [(r) => { r.findings[0].key = 7; }],
    status: [(r) => { r.findings[0].status = "open"; }],
    reason: [(r) => { r.findings[0].status = "carried-not-run"; delete r.findings[0].reason; }],
    origin: [(r) => { r.findings[0].origin = "recent"; }],
    standsFor: [(r) => { r.findings[0].standsFor = 0; }],
  },
};

for (const [name, breaks] of Object.entries(BREAKS)) {
  test(`run-json.md ${name}: the *checked* marks are exactly the fields with a break here, and the validator rejects every break`, () => {
    assert.deepEqual(marksOf(name).checked, Object.keys(breaks).sort());
    const [validate, make] = validatorOf(name);
    assert.deepEqual(validate(make()), []);
    for (const [field, list] of Object.entries(breaks)) {
      for (const breakIt of list) {
        const run = make();
        breakIt(run);
        assert.ok(validate(run).length > 0, `${validate.name} accepts a broken ${field}: ${breakIt}`);
      }
    }
  });
}

/** Sets the dotted `field` under `at` to `value`. */
function setField(at, field, value) {
  const keys = field.split(".");
  const last = keys.pop();
  for (const key of keys) at = at[key];
  at[last] = value;
}

test("the validators accept anything in a field run-json.md leaves unmarked", () => {
  const roots = {
    Header: (r) => r, "`dimensions`": (r) => firstOf(r.dimensions), "`findings`": (r) => r.findings[0],
    "`state`": (r, field) => (field.startsWith("state.") ? r : firstOf(r.state.dims)),
  };
  for (const [name, root] of Object.entries(roots)) {
    const { unchecked } = marksOf(name);
    const [validate, make] = validatorOf(name);
    // Every field of a finding and of the state block is checked today; a row added there without a mark is tried like any other.
    if (name !== "`state`" && name !== "`findings`") assert.ok(unchecked.length > 0, `found no unmarked field under ${name}`);
    for (const field of name === "Header" ? [...unchecked, "overall.bump"] : unchecked) {
      for (const value of [undefined, null, 5, "junk", true, [], {}]) {
        const run = make();
        setField(root(run, field), field, value);
        assert.deepEqual(validate(run), [], `${validate.name} rejects ${name} ${field} = ${JSON.stringify(value)}, which run-json.md does not mark *checked*`);
      }
    }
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

test("run-json.md names the grouped coverage key, its settle texts and the weight the score uses", () => {
  const row = (field) => runJsonMd.split("\n").find((l) => l.startsWith(`| \`${field}\` |`));
  assert.ok(row("key").includes("`tests-stamp`"), "tests-stamp");
  const settled = [
    "`not re-checked — coverage is not current`", "`tests-sync: every source file measured`",
    "`tests-sync: remaining files have their own findings`",
  ];
  for (const text of settled) {
    assert.ok(row("verification").includes(text), text);
  }
  assert.ok(runJsonMd.includes("`minorsWeighed ?? M`"), "minorsWeighed ?? M");
});
