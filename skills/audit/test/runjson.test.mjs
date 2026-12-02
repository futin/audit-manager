import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { transcriptUsage } from "../reads.mjs";
import { assignIds, buildRun, sumUsage, validateRun } from "../runjson.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "runjson.mjs");
const fixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, "fixture-report", "run.json"), "utf8"));

const rec = (id, usage) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: [], usage } });
const U1 = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 };
const AUD1 = [rec("m1", U1), rec("m1", U1), rec("m1", U1), rec("m2", { input_tokens: 1, output_tokens: 2 })].join("\n");
const AUD2 = rec("m3", { input_tokens: 4, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 3 });
const SK1 = rec("m4", { input_tokens: 2, output_tokens: 1 });

test("validateRun accepts the fixture and rejects an unknown status and a missing runId", () => {
  assert.deepEqual(validateRun(fixture()), []);
  const bad = fixture();
  bad.findings[0].status = "open";
  assert.ok(validateRun(bad).some((e) => /status/.test(e) && /open/.test(e)), validateRun(bad).join("; "));
  const noId = fixture();
  delete noId.runId;
  assert.ok(validateRun(noId).some((e) => /runId/.test(e)));
});

test("assignIds keeps a priorId and numbers the rest in report order; same file:line without priorId is a new finding", () => {
  const out = assignIds([{ priorId: "F-old-1", file: "a.ts", line: 3 }, { file: "b.ts", line: 1 }, { file: "a.ts", line: 3 }], "R1");
  assert.deepEqual(out.map((f) => f.id), ["F-old-1", "F-R1-1", "F-R1-2"]);
  assert.ok(out.every((f) => !("priorId" in f)));
});

test("sumUsage: two auditor transcripts, one repeating a message id three times → the per-message sums", () => {
  assert.deepEqual(sumUsage([AUD1, AUD2]), { inputTotal: 160, input: 15, cacheRead: 140, cacheCreation: 5, output: 12, messages: 3 });
  assert.deepEqual(sumUsage([]), { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: 0 });
});

/** A $STATE as SKILL.md leaves it before §6, plus a HOME holding the agents' transcripts. */
const SCORED = { "fe-be": { score: 37, grade: "D" }, security: { score: 90, grade: "A" }, overall: "D", overallScore: 52, heldBy: "fe-be" };

function stateFixture({ routed = [{ id: "F-old-3", route: "carried-unchanged", dim: "fe-be", firstSeen: "2026-11-01" }], grades = SCORED } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-"));
  const state = path.join(root, "state");
  const home = path.join(root, "home");
  const subagents = path.join(home, ".claude", "projects", "proj", "sess", "subagents");
  fs.mkdirSync(state);
  fs.mkdirSync(subagents, { recursive: true });
  for (const [id, body] of [["aud1", AUD1], ["aud2", AUD2], ["sk1", SK1]]) fs.writeFileSync(path.join(subagents, `agent-${id}.jsonl`), body);
  const w = (name, obj) => fs.writeFileSync(path.join(state, name), JSON.stringify(obj));
  w("scope.json", {
    runId: "20261130T090503-abc1234", commit: "abc1234def", date: "2026-11-30", dirty: false, scopePath: ".",
    versions: { "a.ts": "va", "b.ts": "vb", "c.ts": "vc" }, bytes: {}, lines: {}, tpl: {},
    dims: {
      "fe-be": { mode: "delta", ledger: true, hits: [], changed: ["a.ts"], dependents: [], sample: ["b.ts"], skipped: ["c.ts"], shards: [["a.ts", "b.ts"]],
        sampleOldest: "2026-11-12" },
      security: { mode: "full", reason: "census unavailable for security", ledger: false, hits: [], changed: [], dependents: [], sample: [], skipped: [],
        shards: null, sampleOldest: null },
    },
  });
  w("coverage-stats.json", {
    "fe-be": { dispatched: 2, read: 1, listed: 1, changedNotRead: 0, neverCovered: 0, oldestCoverage: "2026-11-12", readShare: 0.333 },
    security: { dispatched: null, read: null, listed: null, changedNotRead: null, neverCovered: null, oldestCoverage: null, readShare: null },
  });
  w("priors-routed.json", routed);
  const finding = (o) => ({ dimensions: ["fe-be"], severity: "Minor", file: "a.ts", line: 1, claim: "c", evidence: "e", fix: "f", cited: [{ path: o.file ?? "a.ts" }],
    status: "new", ...o });
  w("findings.json", [
    finding({ severity: "Important", line: 3, cited: [{ path: "a.ts" }, { path: "gone.ts" }], failureScenario: "fs", verification: "skeptic UPHELD" }),
    finding({ file: "b.ts", line: 9 }),
    finding({ file: "c.ts", line: 2, status: "carried-unchanged", priorId: "F-old-3" }),
  ]);
  w("grades.json", grades);
  w("census.json", {
    inventory: { fileCount: 3, locByLang: { ".json": 5, ".ts": 120, ".md": 30 } }, loc: { source: 100, docs: 30 },
    deadCode: { applicable: true, tools: { knip: { status: "ran", source: "local", version: "5.88.1" }, jscpd: { status: "not-installed" } } },
  });
  w("manifest.json", { invokedAt: "/repos/demo", repo: "/repos/demo", tier: "deep", dimensions: ["fe-be", "security"], date: "2026-11-30" });
  w("report-extras.json", {
    reportPath: "audits/2026-11-30-audit.md", priorReport: "2026-11-29-audit.md", notCovered: ["nothing else"], unparsed: ["bad | line"],
    skippedDims: { db: "no datastore in scope" }, cardNotes: { "fe-be": "one Important" },
  });
  w("agents.json", { auditors: ["aud1", "aud2"], skeptics: ["sk1"] });
  return { state, home, out: path.join(root, "audits", "2026-11-30-audit.json") };
}
const runCli = ({ state, home, out }) =>
  spawnSync(process.execPath, [CLI, "--state", state, "--out", out], { encoding: "utf8", env: { ...process.env, HOME: home } });

test("CLI assembles a valid run.json from $STATE, cost summed from the listed agents' transcripts", () => {
  const fx = stateFixture();
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const run = JSON.parse(fs.readFileSync(fx.out, "utf8"));
  assert.deepEqual(validateRun(run), []);

  const sum = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]]));
  assert.deepEqual(run.cost, { agents: 3, auditors: sum(transcriptUsage(AUD1), transcriptUsage(AUD2)), skeptics: transcriptUsage(SK1) });

  const { findings, dimensions, ...header } = run;
  delete header.cost;
  assert.deepEqual(header, {
    schema: 1, runId: "20261130T090503-abc1234", repo: "/repos/demo", scope: ".", commit: "abc1234def", date: "2026-11-30", tier: "deep", serial: false,
    mode: { "fe-be": { mode: "delta" }, security: { mode: "full", reason: "census unavailable for security" } },
    dims: { run: ["fe-be", "security"], skipped: [{ dim: "db", reason: "no datastore in scope" }] },
    priorReport: "2026-11-29-audit.md", reportPath: "audits/2026-11-30-audit.md", overall: { grade: "D", bump: false, score: 52, heldBy: "fe-be" },
    census: {
      files: 3, loc: { total: 155, source: 100, docs: 30 }, topLanguages: [[".ts", 120], [".md", 30], [".json", 5]],
      deadCode: { applicable: true, tools: { knip: "ran", jscpd: "not-installed" } }, stamps: [],
    },
    notCovered: ["nothing else"], unparsed: ["bad | line"],
  });
  assert.deepEqual(dimensions["fe-be"], {
    grade: "D", score: 37, C: 0, I: 1, M: 2, summary: "one Important",
    buckets: { inScope: 3, changed: 1, dependents: 0, sample: 1, skipped: 1, dispatched: 2, read: 1, listed: 1, changedNotRead: 0, neverCovered: 0,
      oldestCoverage: "2026-11-12", readShare: 0.333, sampleOldest: "2026-11-12" },
  });
  assert.deepEqual(dimensions.security.buckets, { inScope: 0, changed: 0, dependents: 0, sample: 0, skipped: 0, dispatched: null, read: null, listed: null,
    changedNotRead: null, neverCovered: null, oldestCoverage: null, readShare: null, sampleOldest: null });
  assert.deepEqual(findings.map((f) => [f.id, f.firstSeen]), [
    ["F-20261130T090503-abc1234-1", "2026-11-30"], ["F-20261130T090503-abc1234-2", "2026-11-30"], ["F-old-3", "2026-11-01"],
  ]);
  assert.deepEqual(findings[0].cited, [{ path: "a.ts", v: "va" }, { path: "gone.ts" }]);
  assert.deepEqual(Object.keys(findings[0]), [
    "id", "severity", "dimensions", "file", "line", "claim", "evidence", "failureScenario", "verification", "status", "firstSeen", "cited", "fix",
  ]);
});

test("CLI refuses a run that drops a routed prior finding", () => {
  const fx = stateFixture({ routed: [{ id: "F-old-3", route: "carried-unchanged", dim: "fe-be" }, { id: "F-old-8", route: "recheck", dim: "fe-be" }] });
  const r = runCli(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /F-old-8/);
  assert.equal(fs.existsSync(fx.out), false);
});

test("buildRun: no cap → no heldBy key; nothing ran → overall.score is null; an unscored grades.json gives no dimension score", () => {
  const uncapped = stateFixture({
    grades: { "fe-be": { score: 80, grade: "B" }, security: { score: 90, grade: "A" }, overall: "B", overallScore: 85 },
  });
  assert.equal(runCli(uncapped).status, 0);
  const run = JSON.parse(fs.readFileSync(uncapped.out, "utf8"));
  assert.deepEqual(run.overall, { grade: "B", bump: false, score: 85 });
  assert.ok(!("heldBy" in run.overall));

  const old = stateFixture({ grades: { "fe-be": { grade: "C" }, security: { grade: "A" }, overall: "B", bump: true } });
  assert.equal(runCli(old).status, 0);
  const oldRun = JSON.parse(fs.readFileSync(old.out, "utf8"));
  assert.ok(!("score" in oldRun.dimensions["fe-be"]));
  assert.deepEqual(oldRun.overall, { grade: "B", bump: false, score: null });

  const none = stateFixture({ grades: { overall: null, overallScore: null } });
  assert.equal(runCli(none).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(none.out, "utf8")).overall.score, null);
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

test("CLI: an unknown flag or a flag missing its value → exit 2 with usage, writes nothing", () => {
  const fx = stateFixture();
  for (const extra of [["--bogus", "x"], ["--state"]]) {
    const r = spawnSync(process.execPath, [CLI, "--state", fx.state, "--out", fx.out, ...extra], { encoding: "utf8", env: { ...process.env, HOME: fx.home } });
    assert.equal(r.status, 2, extra.join(" "));
    assert.match(r.stderr, /^usage: runjson\.mjs/);
  }
  assert.ok(!fs.existsSync(fx.out));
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

test("buildRun: on the quick tier each dimension's buckets.inScope is its own scope's size", () => {
  const quickDim = (inScope) => ({ mode: "full", reason: "quick tier", ledger: true, hits: [], changed: [], dependents: [], sample: [], skipped: [], shards: null,
    sampleOldest: null, inScope });
  const scope = {
    runId: "20261130T090503-abc1234", commit: "abc1234def", date: "2026-11-30", dirty: false, scopePath: ".",
    versions: { "a.md": "va", "x.ts": "vx", "y.ts": "vy" }, bytes: {}, lines: {}, tpl: {},
    dims: { bugs: quickDim(["a.md", "x.ts", "y.ts"]), docs: quickDim(["a.md"]) },
  };
  const run = buildRun({ scope, stats: {}, routed: [], findings: [], grades: {}, census: null, manifest: { repo: "/r", tier: "quick" }, extras: {}, cost: null });
  assert.equal(run.dimensions.bugs.buckets.inScope, 3);
  assert.equal(run.dimensions.docs.buckets.inScope, 1);
});

// --- key: the census script's stable handle passes through, unvalidated ------------------------------------------------------------------------

const keyedRun = (extra) => buildRun({
  scope: { runId: "20261202T100000-abc1234", commit: "abc1234", date: "2026-12-02", scopePath: ".", versions: {}, dims: {} },
  stats: {}, routed: [], grades: {}, census: {}, manifest: {}, extras: {}, cost: null,
  findings: [{ dimensions: ["docs"], severity: "Minor", file: "docs/a.md", line: 1, claim: "c", evidence: "e", cited: [{ path: "docs/a.md" }], status: "new", ...extra }],
});

test("key: a findings.json object's key reaches the run's finding", () => {
  assert.equal(keyedRun({ key: "docs-sync:docs/a.md" }).findings[0].key, "docs-sync:docs/a.md");
});

test("key: a finding without one has no own key property", () => {
  assert.ok(!Object.hasOwn(keyedRun({}).findings[0], "key"));
});

test("key: validateRun does not check it", () => {
  const run = keyedRun({ key: "docs-sync:docs/a.md" });
  run.findings[0].key = 42;
  assert.deepEqual(validateRun(run), []);
});
