import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { transcriptUsage } from "../reads.mjs";
import { assignIds, auditorAgentOf, buildRun, changedSinceOf, parentSessionOf, siblingRecords, sumUsage } from "../runjson.mjs";
import { commitManyFiles } from "./helpers.mjs";
import { renderReport } from "../render-report.mjs";
import { validateRun } from "../run-schema.mjs";
import { applyRun, regradeRun, validateState } from "../state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "runjson.mjs");

const rec = (id, usage) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: [], usage } });
const U1 = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 };
const AUD1 = [rec("m1", U1), rec("m1", U1), rec("m1", U1), rec("m2", { input_tokens: 1, output_tokens: 2 })].join("\n");
const AUD2 = rec("m3", { input_tokens: 4, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 3 });
const SK1 = rec("m4", { input_tokens: 2, output_tokens: 1 });

test("assignIds keeps a priorId and numbers the rest in report order; same file:line without priorId is a new finding", () => {
  const out = assignIds([{ priorId: "F-old-1", file: "a.ts", line: 3 }, { file: "b.ts", line: 1 }, { file: "a.ts", line: 3 }], "R1");
  assert.deepEqual(out.map((f) => f.id), ["F-old-1", "F-R1-1", "F-R1-2"]);
  assert.ok(out.every((f) => !("priorId" in f)));
});

test("sumUsage: two auditor transcripts, one repeating a message id three times → the per-message sums", () => {
  assert.deepEqual(sumUsage([AUD1, AUD2]), { inputTotal: 160, input: 15, cacheRead: 140, cacheCreation: 5, output: 12, messages: 3, toolCalls: 0, peakContext: 115, compacted: 0 });
  assert.deepEqual(sumUsage([]), { inputTotal: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, messages: 0, toolCalls: 0, peakContext: 0, compacted: 0 });
});

const withActivity = (id, input, toolIds, compact) => [
  JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: toolIds.map((t) => ({ type: "tool_use", id: t })), usage: { input_tokens: input, output_tokens: 1 } } }),
  ...(compact ? [JSON.stringify({ type: "system", subtype: "compact_boundary" })] : []),
].join("\n");

test("sumUsage: toolCalls and compacted sum, peakContext is the maximum", () => {
  const a = withActivity("a1", 300, ["t1", "t2"], true);
  const b = withActivity("b1", 120, ["t3", "t4", "t5"], false);
  const u = sumUsage([a, b]);
  assert.deepEqual([u.toolCalls, u.peakContext, u.compacted], [5, 300, 1]);
  assert.equal(sumUsage([a, withActivity("b1", 120, [], true)]).compacted, 2);
});

test("sumUsage: a missing (empty) transcript adds nothing", () => {
  assert.deepEqual(sumUsage([AUD1, ""]), sumUsage([AUD1]));
});

/** A $STATE as SKILL.md leaves it before §6, plus a HOME holding the agents' transcripts. */
const SCORED = { "fe-be": { score: 37, grade: "D" }, security: { score: 90, grade: "A" }, overall: "D", overallScore: 52, heldBy: "fe-be" };
const CENSUS = {
  inventory: { fileCount: 3, locByLang: { ".json": 5, ".ts": 120, ".md": 30 } }, loc: { source: 100, docs: 30 },
  deadCode: { applicable: true, tools: { knip: { status: "ran", source: "local", version: "5.88.1" }, jscpd: { status: "not-installed" } } },
};

function stateFixture({ routed = [{ id: "F-old-3", route: "carried-unchanged", dim: "fe-be", firstSeen: "2026-11-01" }], grades = SCORED, census = CENSUS } = {}) {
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
  w("census.json", census);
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

  assert.deepEqual(run.cost, { agents: 3, auditors: sumUsage([AUD1, AUD2]), skeptics: transcriptUsage(SK1) });

  const { findings, dimensions, ...header } = run;
  delete header.cost;
  assert.deepEqual(header.state.basis, [run.runId]);
  delete header.state;
  assert.deepEqual(header, {
    schema: 1, runId: "20261130T090503-abc1234", repo: "/repos/demo", scope: ".", commit: "abc1234def", date: "2026-11-30", tier: "deep", serial: false,
    mode: { "fe-be": { mode: "delta" }, security: { mode: "full", reason: "census unavailable for security" } },
    dims: {
      run: ["fe-be", "security"],
      skipped: [{ dim: "architecture", reason: "not requested" }, { dim: "db", reason: "no datastore in scope" }, { dim: "runtime", reason: "not requested" },
        { dim: "tests", reason: "not requested" }, { dim: "docs", reason: "not requested" }, { dim: "bugs", reason: "not requested" }, { dim: "dependencies", reason: "not requested" }],
    },
    priorReport: "2026-11-29-audit.md", reportPath: "audits/2026-11-30-audit.md", overall: { grade: "D", bump: false, score: 52, heldBy: "fe-be" },
    census: {
      files: 3, loc: { total: 155, source: 100, docs: 30 }, topLanguages: [[".ts", 120], [".md", 30], [".json", 5]],
      deadCode: { applicable: true, tools: { knip: "ran", jscpd: "not-installed" } }, stamps: [],
    },
    notCovered: ["nothing else"], unparsed: ["bad | line"],
  });
  assert.deepEqual(dimensions["fe-be"], {
    grade: "D", score: 37, C: 0, I: 1, M: 2, summary: "one Important",
    buckets: { inScope: 3, changed: 1, dependents: 0, unread: 0, stale: 0, deferred: 0, sample: 1, skipped: 1, dispatched: 2, read: 1, listed: 1, changedNotRead: 0, neverCovered: 0,
      oldestCoverage: "2026-11-12", readShare: 0.333, sampleOldest: "2026-11-12" },
  });
  assert.deepEqual(dimensions.security.buckets, { inScope: 0, changed: 0, dependents: 0, unread: 0, stale: 0, deferred: 0, sample: 0, skipped: 0, dispatched: null, read: null, listed: null,
    changedNotRead: null, neverCovered: null, oldestCoverage: null, readShare: null, sampleOldest: null });
  assert.deepEqual(findings.map((f) => [f.id, f.firstSeen]), [
    ["F-20261130T090503-abc1234-1", "2026-11-30"], ["F-20261130T090503-abc1234-2", "2026-11-30"], ["F-old-3", "2026-11-01"],
  ]);
  assert.deepEqual(findings[0].cited, [{ path: "a.ts", v: "va" }, { path: "gone.ts" }]);
  assert.deepEqual(Object.keys(findings[0]), [
    "id", "severity", "dimensions", "file", "line", "claim", "evidence", "failureScenario", "verification", "status", "firstSeen", "cited", "fix",
  ]);
});

test("census.topLanguages holds the five largest languages, largest first, and loc.total still counts them all", () => {
  // The largest come last, and .css and .sql tie for the fifth place: the name decides.
  const locByLang = { ".yml": 1, ".sql": 20, ".css": 20, ".sh": 30, ".md": 40, ".js": 50, ".ts": 60 };
  const fx = stateFixture({ census: { ...CENSUS, inventory: { fileCount: 7, locByLang } } });
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const { census } = JSON.parse(fs.readFileSync(fx.out, "utf8"));
  assert.deepEqual(census.topLanguages, [[".ts", 60], [".js", 50], [".md", 40], [".sh", 30], [".css", 20]]);
  assert.equal(census.loc.total, 221);
});

test("CLI refuses a run that drops a routed prior finding", () => {
  const fx = stateFixture({ routed: [{ id: "F-old-3", route: "carried-unchanged", dim: "fe-be" }, { id: "F-old-8", route: "recheck", dim: "fe-be" }] });
  const r = runCli(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /F-old-8/);
  assert.equal(fs.existsSync(fx.out), false);
});

/** Appends findings carrying `priorId` to the fixture's findings.json. */
function addPriorFindings(fx, priorId, count) {
  const file = path.join(fx.state, "findings.json");
  const findings = JSON.parse(fs.readFileSync(file, "utf8"));
  const base = findings.find((f) => f.priorId === priorId);
  for (let i = 0; i < count; i++) findings.push({ ...base, line: 100 + i });
  fs.writeFileSync(file, JSON.stringify(findings));
}

test("CLI refuses a run whose findings repeat a priorId — exit 1, the id named once, nothing written", () => {
  for (const extra of [1, 2]) {
    const fx = stateFixture();
    addPriorFindings(fx, "F-old-3", extra);
    const r = runCli(fx);
    assert.equal(r.status, 1, `${extra + 1} findings on F-old-3`);
    assert.match(r.stderr, /priorId used by more than one finding: F-old-3\n/);
    assert.equal(r.stderr.split("F-old-3").length - 1, 1, r.stderr);
    assert.equal(fs.existsSync(fx.out), false);
  }
  const ok = stateFixture();
  assert.equal(runCli(ok).status, 0, "one finding per prior still writes");
  assert.equal(fs.existsSync(ok.out), true);
});

test("CLI: an --out committed as a symlink to a file outside the repo is refused — exit 1, nothing written, the outside file unchanged (#120)", () => {
  const fx = stateFixture();
  const outside = path.join(path.dirname(fx.state), "outside.txt");
  fs.writeFileSync(outside, "keep\n");
  fs.mkdirSync(path.dirname(fx.out), { recursive: true });
  fs.symlinkSync(outside, fx.out);
  const r = runCli(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^runjson: not written: audits\/2026-11-30-audit\.json is a symlink/);
  assert.equal(r.stdout, "");
  assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
  assert.ok(fs.lstatSync(fx.out).isSymbolicLink());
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

test("census deadCode: a measurement error and a not-applicable census each reach run.json and the report header", () => {
  const cases = [
    [{ ...CENSUS, errors: { deadCode: "boom" } }, { error: "boom" }, "- **dead-code tools:** measurement failed — boom"],
    [{ ...CENSUS, deadCode: { applicable: false, reason: "no package.json at repo root" } }, { applicable: false, reason: "no package.json at repo root" },
      "- **dead-code tools:** n/a — no package.json"],
  ];
  for (const [census, deadCode, line] of cases) {
    const fx = stateFixture({ census });
    const r = runCli(fx);
    assert.equal(r.status, 0, r.stderr);
    const run = JSON.parse(fs.readFileSync(fx.out, "utf8"));
    assert.deepEqual(validateRun(run), []);
    assert.deepEqual(run.census.deadCode, deadCode);
    assert.ok(renderReport(run).split("\n").includes(line), line);
  }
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

test("key: validateRun takes a string only", () => {
  const run = keyedRun({ key: "docs-sync:docs/a.md" });
  assert.deepEqual(validateRun(run), []);
  run.findings[0].key = 42;
  assert.deepEqual(validateRun(run), [`finding 1 (${run.findings[0].id}): key must be a string`]);
});

// --- state: the block the run carries, built from the sibling records ---------------------------------------------------------------------------

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const patch = (fx, name, fn) => {
  const file = path.join(fx.state, name);
  fs.writeFileSync(file, JSON.stringify(fn(JSON.parse(fs.readFileSync(file, "utf8")))));
};
const readOut = (fx) => JSON.parse(fs.readFileSync(fx.out, "utf8"));
const auditsOf = (fx) => path.dirname(fx.out);

/** A fixture whose single ran dimension is docs, auditing `repo` at `commit`, with a census scope of the given per-dimension file lists. */
function docsRun({ repo = "/repos/demo", commit = "abc1234def", scopeFiles = {}, skippedDims } = {}) {
  const fx = stateFixture({ grades: { docs: { score: 90, grade: "A" }, overall: "A", overallScore: 90 }, routed: [] });
  patch(fx, "scope.json", (s) => ({ ...s, commit, dims: { docs: { mode: "full", ledger: false, hits: [], changed: [], dependents: [], sample: [], skipped: [], shards: null, sampleOldest: null } } }));
  patch(fx, "manifest.json", (m) => ({ ...m, repo }));
  patch(fx, "findings.json", () => []);
  patch(fx, "census.json", (c) => ({ ...c, scope: Object.fromEntries(Object.entries(scopeFiles).map(([d, files]) => [d, { files }])) }));
  patch(fx, "report-extras.json", (e) => ({ ...e, skippedDims: skippedDims ?? {}, cardNotes: {} }));
  return fx;
}

/** A valid earlier record measuring `dims` ({ dim: score }) at `commit`, written as `<audits>/<day>-audit.json`; extra fields via `more`. */
function sibling(fx, { day = "2026-11-29", dims, commit = "aaaaaaa", skipped = {}, more = {}, name } = {}) {
  const runId = `${day.replaceAll("-", "")}T090000-${commit.slice(0, 7)}`;
  const scopeDims = Object.fromEntries(Object.keys(dims).map((d) => [d, { mode: "full", ledger: false, hits: [], changed: [], dependents: [], sample: [], skipped: [], shards: null, sampleOldest: null }]));
  const run = buildRun({
    scope: { runId, commit, date: day, scopePath: ".", versions: {}, dims: scopeDims }, stats: {}, routed: [], findings: [],
    grades: Object.fromEntries(Object.entries(dims).map(([d, score]) => [d, { score, grade: "B" }])),
    census: {}, manifest: { repo: "/repos/demo", tier: "deep" }, extras: { skippedDims: skipped }, cost: null,
  });
  run.state = applyRun(null, regradeRun(run).run);
  Object.assign(run, more);
  fs.mkdirSync(auditsOf(fx), { recursive: true });
  const file = path.join(auditsOf(fx), name ?? `${day}-audit.json`);
  fs.writeFileSync(file, JSON.stringify(run));
  return { runId, file, run };
}

test("state: the first run in an empty audits/ has basis [runId] and changedSince 0 on the dimensions it measured", () => {
  const fx = docsRun();
  assert.equal(runCli(fx).status, 0);
  const run = readOut(fx);
  assert.deepEqual(run.state.basis, [run.runId]);
  assert.equal(run.state.dims.docs.status, "measured");
  assert.equal(run.state.dims.docs.changedSince, 0);
  assert.deepEqual(validateState(run), []);
});

test("state: changedSince counts each carried dimension's own scope files changed between its commit and this run's", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-git-"));
  git(repo, "init", "-q");
  const put = (p, body) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), body); };
  for (const p of ["src/a.js", "src/b.js", "tests/t1.js", "tests/t2.js", "tésts/ünit.test.js", "other/x.js"]) put(p, "1");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "a");
  const A = git(repo, "rev-parse", "HEAD");
  for (const p of ["src/a.js", "tests/t1.js", "tests/t2.js", "other/x.js", "tésts/ünit.test.js"]) put(p, "2");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "b");
  const B = git(repo, "rev-parse", "HEAD");

  const fx = docsRun({ repo, commit: B, scopeFiles: { architecture: ["src/a.js", "src/b.js"], tests: ["tests/t1.js", "tests/t2.js", "tésts/ünit.test.js"] } });
  sibling(fx, { dims: { architecture: 80, tests: 70 }, commit: A });
  assert.equal(runCli(fx).status, 0);
  const { state } = readOut(fx);
  assert.equal(state.dims.architecture.changedSince, 1);
  assert.equal(state.dims.tests.changedSince, 3, "two ASCII paths plus the non-ASCII one");
  assert.equal(state.dims.docs.changedSince, 0);
  assert.equal(state.basis.length, 2);
});

test("state: an audited sub-folder matches its census paths (--relative) and ignores changes outside it", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-git-"));
  git(repo, "init", "-q");
  const put = (p, body) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), body); };
  put("apps/web/src/a.js", "1"); put("outside/o.js", "1");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "a");
  const A = git(repo, "rev-parse", "HEAD");
  put("apps/web/src/a.js", "2"); put("outside/o.js", "2");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "b");
  const B = git(repo, "rev-parse", "HEAD");

  const fx = docsRun({ repo: path.join(repo, "apps", "web"), commit: B, scopeFiles: { architecture: ["src/a.js"] } });
  sibling(fx, { dims: { architecture: 80 }, commit: A });
  assert.equal(runCli(fx).status, 0);
  assert.equal(readOut(fx).state.dims.architecture.changedSince, 1);
});

test("changedSinceOf: a diff naming more than 1 MiB of paths still counts (no ENOBUFS read as null)", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-big-"));
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "1");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "a");
  const c1 = git(repo, "rev-parse", "HEAD");
  const { paths, commit: c2 } = commitManyFiles(repo, { dir: "vendor" });
  assert.ok(paths.reduce((n, p) => n + p.length + 1, 0) > 1024 * 1024, "the fixture's --name-only output is past 1 MiB");
  assert.equal(changedSinceOf(repo, c1, c2, [paths[0]]), 1);
});

test("changedSinceOf counts names git would quote: a non-ASCII one and one with a quote in it", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-git-"));
  git(repo, "init", "-q");
  const names = ["docs/café.md", 'quo"te.md'];
  fs.mkdirSync(path.join(repo, "docs"));
  const commit = (body) => {
    for (const name of names) fs.writeFileSync(path.join(repo, name), body);
    git(repo, "add", "-A"); git(repo, "commit", "-qm", body);
    return git(repo, "rev-parse", "HEAD");
  };
  assert.equal(changedSinceOf(repo, commit("1"), commit("2"), names), 2);
});

test("state: changedSince is null when the entry commit is unknown to git, or the census has no scope for the dimension", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-git-"));
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "f.js"), "1");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "a");
  const B = git(repo, "rev-parse", "HEAD");

  const unknown = docsRun({ repo, commit: B, scopeFiles: { architecture: ["f.js"] } });
  sibling(unknown, { dims: { architecture: 80 }, commit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" });
  assert.equal(runCli(unknown).status, 0);
  assert.equal(readOut(unknown).state.dims.architecture.changedSince, null);

  const noScope = docsRun({ repo, commit: B, scopeFiles: { tests: ["f.js"] } });
  sibling(noScope, { dims: { architecture: 80 }, commit: B });
  assert.equal(runCli(noScope).status, 0);
  assert.equal(readOut(noScope).state.dims.architecture.changedSince, null);
});

/** A repo with one commit holding f.js, and a victim file a revision read as `--output=<path>` would truncate; in the repo root when `inRepo`. */
function victimRepo({ inRepo = false } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "runjson-git-"));
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "f.js"), "1");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "a");
  const victim = path.join(inRepo ? repo : fs.mkdtempSync(path.join(os.tmpdir(), "runjson-victim-")), "victim.txt");
  fs.writeFileSync(victim, "keep me\n");
  return { repo, head: git(repo, "rev-parse", "HEAD"), victim };
}

for (const [label, inRepo] of [["an absolute", false], ["a relative", true]]) {
  test(`state: an earlier record whose commit is ${label} git option is not passed to git: changedSince null, the file untouched`, () => {
    const { repo, head, victim } = victimRepo({ inRepo });
    const fx = docsRun({ repo, commit: head, scopeFiles: { architecture: ["f.js"] } });
    sibling(fx, { dims: { architecture: 80 }, commit: `--output=${inRepo ? "victim.txt" : victim}` });
    const r = runCli(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n");
    assert.equal(readOut(fx).state.dims.architecture.changedSince, null);
  });
}

test("changedSinceOf: a run commit that is not a commit id gives null and writes nothing", () => {
  const { repo, head, victim } = victimRepo();
  assert.equal(changedSinceOf(repo, head, `--output=${victim}`, ["f.js"]), null);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n");
});

test("changedSinceOf: a short commit id counts the same as the full one", () => {
  const { repo, head } = victimRepo();
  fs.writeFileSync(path.join(repo, "f.js"), "2");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "b");
  const next = git(repo, "rev-parse", "HEAD");
  assert.equal(changedSinceOf(repo, head, next, ["f.js"]), 1);
  assert.equal(changedSinceOf(repo, head.slice(0, 8), next, ["f.js"]), 1);
});

test("state: an imported sibling's skip reasons never change the state, so an earlier record's docs entry survives", () => {
  const fx = docsRun();
  patch(fx, "grades.json", () => ({ tests: { score: 60, grade: "C" }, overall: "C", overallScore: 60 }));
  patch(fx, "scope.json", (s) => ({ ...s, dims: { tests: { ...s.dims.docs } } }));
  sibling(fx, { day: "2026-11-20", dims: { docs: 85 }, commit: "1111111" });
  sibling(fx, { day: "2026-11-25", dims: {}, commit: "2222222", skipped: { docs: "no docs folder" }, more: { imported: { from: "old.md", at: "2026-11-25" } } });
  assert.equal(runCli(fx).status, 0);
  const { state } = readOut(fx);
  assert.equal(state.dims.docs.status, "measured");
  assert.equal(state.dims.tests.status, "measured");
  assert.equal(state.basis.length, 3);
});

test("state: notes.json, a symlinked record, a schema 2 record and a record with a broken state are ignored", () => {
  const fx = docsRun();
  const ok = sibling(fx, { day: "2026-11-20", dims: { tests: 70 }, commit: "1111111" });
  fs.writeFileSync(path.join(auditsOf(fx), "notes.json"), JSON.stringify(ok.run));
  fs.symlinkSync(ok.file, path.join(auditsOf(fx), "2026-11-21-audit.json"));
  sibling(fx, { day: "2026-11-22", dims: { bugs: 70 }, commit: "3333333", more: { schema: 2 } });
  sibling(fx, { day: "2026-11-23", dims: { bugs: 70 }, commit: "4444444", more: { state: { basis: ["nope"], overall: {}, dims: {} } } });
  assert.equal(runCli(fx).status, 0);
  const { state, runId } = readOut(fx);
  assert.deepEqual(state.basis, [ok.runId, runId]);
});

test("state: a sibling record that is not valid JSON (truncated, or with conflict markers) is skipped, and the run is still written", () => {
  const fx = docsRun();
  const ok = sibling(fx, { day: "2026-11-20", dims: { tests: 70 }, commit: "1111111" });
  const text = JSON.stringify(ok.run);
  fs.writeFileSync(path.join(auditsOf(fx), "2026-11-21-audit.json"), text.slice(0, text.length / 2));
  fs.writeFileSync(path.join(auditsOf(fx), "2026-11-22-audit.json"), `<<<<<<< HEAD\n${text}\n=======\n${text}\n>>>>>>> main\n`);
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const { state, runId } = readOut(fx);
  assert.deepEqual(state.basis, [ok.runId, runId]);
});

test("state: skippedDims 'Not requested' is normalised, and every dimension in neither scope nor skippedDims is added as not requested", () => {
  const fx = docsRun({ skippedDims: { db: "Not requested" } });
  assert.equal(runCli(fx).status, 0);
  const { dims } = readOut(fx);
  assert.deepEqual(dims.run, ["docs"]);
  assert.deepEqual(dims.skipped.map((s) => s.dim), ["architecture", "fe-be", "db", "runtime", "tests", "bugs", "security", "dependencies"]);
  assert.ok(dims.skipped.every((s) => s.reason === "not requested"));
});

test("state: a recon skip reason keeps its wording and becomes a not-applicable entry", () => {
  const fx = docsRun({ skippedDims: { db: "no datastore in scope" } });
  assert.equal(runCli(fx).status, 0);
  const run = readOut(fx);
  assert.equal(run.dims.skipped.find((s) => s.dim === "db").reason, "no datastore in scope");
  assert.equal(run.state.dims.db.status, "not-applicable");
  assert.ok(!("security" in run.state.dims));
});

test("state: a ran dimension with C/I/M but no score is scored in the state exactly as regradeRun scores it", () => {
  const fx = docsRun();
  patch(fx, "grades.json", () => ({ docs: { grade: "B" }, overall: "B" }));
  assert.equal(runCli(fx).status, 0);
  const run = readOut(fx);
  const expected = regradeRun(run).run.dimensions.docs.score;
  assert.equal(typeof expected, "number");
  assert.equal(run.state.dims.docs.score, expected);
  assert.deepEqual(validateState(run), []);
});

// --- origin: a new finding's line against the last run that measured its dimension ---------------------------------------------------------------

/** A repo with three commits, and a run at the last with one `new` finding per entry of `findings`. */
function originRun(findings) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runjson-origin-")));
  git(repo, "init", "-q");
  const commits = ["one\ntwo\nthree\n", "one\nsecond\nthree\n", "one\nsecond\nthird\n"].map((body) => {
    fs.writeFileSync(path.join(repo, "f.js"), body);
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "c");
    return git(repo, "rev-parse", "HEAD");
  });
  const fx = docsRun({ repo, commit: commits[2] });
  const entry = ([dim, line, extra]) => ({ severity: "Minor", dimensions: [dim], file: "f.js", line, claim: `${dim} ${line}`, status: "new", ...extra });
  patch(fx, "findings.json", () => findings.map(entry));
  return { fx, commits };
}
const originsIn = (fx) => readOut(fx).findings.map((f) => f.origin);

test("origin: each dimension is compared with the sibling that last measured it", () => {
  const { fx, commits: [first, second] } = originRun([["bugs", 3], ["bugs", 2], ["db", 2], ["db", 1], ["tests", 3]]);
  sibling(fx, { day: "2026-11-28", dims: { db: 80 }, commit: first });
  sibling(fx, { day: "2026-11-29", dims: { bugs: 80 }, commit: second });
  assert.equal(runCli(fx).status, 0);
  assert.deepEqual(originsIn(fx), ["introduced", "older", "introduced", "older", undefined]);
});

test("origin: a retry's own earlier record is not a baseline", () => {
  const { fx, commits: [first, , third] } = originRun([["bugs", 3]]);
  sibling(fx, { day: "2026-11-28", dims: { bugs: 80 }, commit: first });
  const earlier = sibling(fx, { day: "2026-11-29", dims: { bugs: 80 }, commit: third });
  const { runId } = JSON.parse(fs.readFileSync(path.join(fx.state, "scope.json"), "utf8"));
  fs.writeFileSync(earlier.file, JSON.stringify({ ...earlier.run, runId, state: { ...earlier.run.state, basis: [runId] } }));
  assert.equal(runCli(fx).status, 0);
  assert.deepEqual(originsIn(fx), ["introduced"]);
});

test("origin: with no earlier record no finding has one", () => {
  const { fx } = originRun([["bugs", 3], ["bugs", 1]]);
  assert.equal(runCli(fx).status, 0);
  assert.deepEqual(originsIn(fx), [undefined, undefined]);
});

test("origin: a still-open finding and a keyed one have none, whatever findings.json says", () => {
  const { fx, commits } = originRun([
    ["bugs", 3, { status: "still-open", priorId: "F-old-1" }], ["bugs", 3, { key: "deps:x" }], ["bugs", 1, { origin: "introduced" }],
  ]);
  sibling(fx, { dims: { bugs: 80 }, commit: commits[0] });
  assert.equal(runCli(fx).status, 0);
  assert.deepEqual(originsIn(fx), [undefined, undefined, "older"]);
});

test("origin: a baseline missing from the clone still writes the record, without one", () => {
  const { fx } = originRun([["bugs", 3]]);
  sibling(fx, { dims: { bugs: 80 }, commit: "f".repeat(40) });
  assert.equal(runCli(fx).status, 0);
  assert.deepEqual(originsIn(fx), [undefined]);
});

test("origin: a linked worktree that was audited is compared by its own tree, though the record names the main checkout", () => {
  const { fx, commits: [, , third] } = originRun([["bugs", 1]]);
  const { repo } = JSON.parse(fs.readFileSync(path.join(fx.state, "manifest.json"), "utf8"));
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runjson-wt-"))), "wt");
  git(repo, "worktree", "add", "-q", wt, "-b", "side");
  fs.writeFileSync(path.join(wt, "f.js"), "edited\nsecond\nthird\n");
  patch(fx, "manifest.json", (m) => ({ ...m, repo: wt }));
  sibling(fx, { dims: { bugs: 80 }, commit: third });
  assert.equal(runCli(fx).status, 0);
  assert.equal(readOut(fx).repo, repo);
  assert.deepEqual(originsIn(fx), ["introduced"]);
});

test("state: a retry writing the same --out path leaves its earlier self out of the basis", () => {
  const fx = docsRun();
  sibling(fx, { day: "2026-11-20", dims: { tests: 70 }, commit: "1111111" });
  assert.equal(runCli(fx).status, 0);
  const first = readOut(fx);
  assert.equal(first.state.basis.length, 2);
  assert.equal(runCli(fx).status, 0);
  assert.deepEqual(readOut(fx).state.basis, first.state.basis);
});

test("state: siblingRecords returns the one valid record beside one of each refused kind, as it is in the file", () => {
  const fx = docsRun();
  const ok = sibling(fx, { day: "2026-11-20", dims: { tests: 70 }, commit: "1111111", more: { overall: { grade: "B" } } });
  fs.writeFileSync(path.join(auditsOf(fx), "2026-11-21-audit.json"), "[]");
  sibling(fx, { day: "2026-11-22", dims: { bugs: 70 }, commit: "3333333", more: { schema: 2 } });
  sibling(fx, { day: "2026-11-23", dims: { bugs: 70 }, commit: "4444444", more: { findings: [{ id: "x" }] } });
  sibling(fx, { day: "2026-11-24", dims: { bugs: 70 }, commit: "5555555", more: { state: { basis: ["nope"], overall: {}, dims: {} } } });
  // Without an overall score it is regraded when it is folded, never in what a reader passes on.
  assert.deepEqual(siblingRecords(fx.out), [{ file: "2026-11-20-audit.json", run: JSON.parse(fs.readFileSync(ok.file, "utf8")) }]);
});

test("state: siblingRecords excludes the out path itself", () => {
  const fx = docsRun();
  const a = sibling(fx, { dims: { tests: 70 } });
  assert.deepEqual(siblingRecords(path.join(auditsOf(fx), "2026-11-30-audit.json")).map((r) => r.file), ["2026-11-29-audit.json"]);
  assert.deepEqual(siblingRecords(a.file), []);
});

test("state: a retry writing a new report path does not put its run id in the basis twice", () => {
  const fx = docsRun();
  assert.equal(runCli(fx).status, 0);
  const first = readOut(fx);
  const retry = { ...fx, out: path.join(path.dirname(fx.out), "2026-11-30-audit-2.json") };
  assert.equal(runCli(retry).status, 0);
  const second = JSON.parse(fs.readFileSync(retry.out, "utf8"));
  assert.deepEqual(second.state.basis, [first.runId]);
  assert.deepEqual(validateState(second), []);
});

test("state: an empty or missing skip reason is written as a placeholder and does not block the record", () => {
  const fx = docsRun({ skippedDims: { db: "", runtime: "   " } });
  assert.equal(runCli(fx).status, 0);
  const run = readOut(fx);
  assert.equal(run.dims.skipped.find((s) => s.dim === "db").reason, "skipped (no reason recorded)");
  assert.equal(run.state.dims.db.status, "not-applicable");
  assert.equal(run.state.dims.runtime.reason, "skipped (no reason recorded)");
  assert.deepEqual(validateState(run), []);
});

// --- identity: a linked worktree is recorded under its main checkout ---------------------------------------------------------------------------

test("repo: a manifest naming a linked worktree writes the main checkout as run.json repo; the output stays where --out says", () => {
  const main = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runjson-main-")));
  git(main, "init", "-q"); fs.writeFileSync(path.join(main, "f.txt"), "1"); git(main, "add", "-A"); git(main, "commit", "-qm", "a");
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runjson-wt-"))), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");

  const fx = docsRun({ repo: wt, commit: git(main, "rev-parse", "HEAD") });
  assert.equal(runCli(fx).status, 0);
  assert.equal(readOut(fx).repo, main);
  assert.ok(fs.existsSync(fx.out));
});

test("CLI: an agent id with no transcript warns on stderr, counts zero tokens and still writes the run.json", () => {
  const fx = stateFixture();
  patch(fx, "agents.json", (a) => ({ ...a, auditors: [...a.auditors, "ghost"] }));
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "runjson: no transcript for agent ghost; its tokens are not counted\n");
  const run = readOut(fx);
  assert.deepEqual(validateRun(run), []);
  assert.equal(run.cost.agents, 4, "the id still counts as an agent");
  assert.deepEqual(run.cost.auditors, sumUsage([AUD1, AUD2]), "the missing transcript adds no tokens");
  assert.deepEqual(run.cost.skeptics, transcriptUsage(SK1));
});

test("parentSessionOf: a subagent transcript maps to its session's own transcript; any other path is null", () => {
  assert.equal(parentSessionOf("/p/proj/sess-1/subagents/agent-a.jsonl"), "/p/proj/sess-1.jsonl");
  assert.equal(parentSessionOf("/p/proj/sess-1/agent-a.jsonl"), null);
  assert.equal(parentSessionOf("/p/proj/sess-1.jsonl"), null);
});

const ORCH1 = rec("o1", { input_tokens: 50, cache_read_input_tokens: 500, cache_creation_input_tokens: 20, output_tokens: 9 });
const ORCH2 = withActivity("o2", 900, ["t9"], true);

test("CLI: cost.orchestrator sums the parent session transcript beside the auditors' subagents folder", () => {
  const fx = stateFixture();
  fs.writeFileSync(path.join(fx.home, ".claude", "projects", "proj", "sess.jsonl"), ORCH1);
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const run = readOut(fx);
  assert.deepEqual(validateRun(run), []);
  assert.deepEqual(run.cost, { agents: 3, auditors: sumUsage([AUD1, AUD2]), skeptics: transcriptUsage(SK1), orchestrator: transcriptUsage(ORCH1) });
});

test("CLI: cost.orchestrator counts each of two parent sessions once, peakContext the larger", () => {
  const fx = stateFixture();
  const projects = path.join(fx.home, ".claude", "projects", "proj");
  const sess2 = path.join(projects, "sess-2", "subagents");
  fs.mkdirSync(sess2, { recursive: true });
  fs.writeFileSync(path.join(sess2, "agent-aud3.jsonl"), AUD2);
  fs.writeFileSync(path.join(projects, "sess.jsonl"), ORCH1);
  fs.writeFileSync(path.join(projects, "sess-2.jsonl"), ORCH2);
  patch(fx, "agents.json", (a) => ({ ...a, auditors: [...a.auditors, "aud3"] }));
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const run = readOut(fx);
  assert.deepEqual(validateRun(run), []);
  assert.deepEqual(run.cost.orchestrator, sumUsage([ORCH1, ORCH2]));
  assert.equal(run.cost.orchestrator.peakContext, 900);
  assert.deepEqual(run.cost.auditors, sumUsage([AUD1, AUD2, AUD2]));
});

test("CLI: no parent session transcript leaves cost without orchestrator", () => {
  const fx = stateFixture();
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.equal("orchestrator" in readOut(fx).cost, false);
});

test("CLI: a $STATE without scope.json exits 1, names the missing file and writes nothing", () => {
  const fx = stateFixture();
  fs.rmSync(path.join(fx.state, "scope.json"));
  const r = runCli(fx);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `runjson: ${path.join(fx.state, "scope.json")} is missing\n`);
  assert.equal(r.stdout, "");
  assert.equal(fs.existsSync(fx.out), false);
});

test("CLI: a $STATE without findings.json exits 1, names the missing file and writes nothing", () => {
  const fx = stateFixture({ routed: [] });
  fs.rmSync(path.join(fx.state, "findings.json"));
  const r = runCli(fx);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `runjson: ${path.join(fx.state, "findings.json")} is missing\n`);
  assert.equal(r.stdout, "");
  assert.equal(fs.existsSync(fx.out), false);
});

test("CLI: an empty findings.json gives a record with no findings", () => {
  const fx = stateFixture({ routed: [] });
  fs.writeFileSync(path.join(fx.state, "findings.json"), "[]");
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readOut(fx).findings, []);
});

test("auditorAgentOf: the shared type, mixed when they differ, undefined with none", () => {
  assert.equal(auditorAgentOf(["audit-manager:auditor", "audit-manager:auditor"]), "audit-manager:auditor");
  assert.equal(auditorAgentOf(["Explore", "audit-manager:auditor"]), "mixed");
  assert.equal(auditorAgentOf(["Explore", null]), "Explore");
  assert.equal(auditorAgentOf([null, null]), undefined);
  assert.equal(auditorAgentOf([]), undefined);
});

/** Writes `agent-<id>.meta.json` (raw text, or JSON of an object) beside the fixture's transcripts and runs the CLI. */
function runWithMeta(metas) {
  const fx = stateFixture();
  const subagents = path.join(fx.home, ".claude", "projects", "proj", "sess", "subagents");
  for (const [id, body] of Object.entries(metas)) {
    fs.writeFileSync(path.join(subagents, `agent-${id}.meta.json`), typeof body === "string" ? body : JSON.stringify(body));
  }
  const r = runCli(fx);
  return { r, run: readOut(fx) };
}

test("CLI: cost.auditorAgent comes from the auditors' meta files only", () => {
  const cases = [
    [{ aud1: { agentType: "audit-manager:auditor" }, aud2: { agentType: "audit-manager:auditor" }, sk1: { agentType: "Explore" } }, "audit-manager:auditor"],
    [{ aud1: { agentType: "Explore" }, aud2: { agentType: "audit-manager:auditor" } }, "mixed"],
    [{ aud1: { agentType: "Explore" } }, "Explore"],
    [{ aud1: { agentType: "Explore" }, aud2: {} }, "Explore"],
    [{ aud1: { agentType: "Explore" }, aud2: { agentType: "" } }, "Explore"],
  ];
  for (const [metas, expected] of cases) {
    const { r, run } = runWithMeta(metas);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(run.cost.auditorAgent, expected, JSON.stringify(metas));
    assert.deepEqual(validateRun(run), []);
  }
});

test("CLI: no meta files, or only malformed ones, leave cost without auditorAgent and say nothing on stderr", () => {
  for (const metas of [{}, { aud1: "{not json", aud2: { agentType: 7 } }]) {
    const { r, run } = runWithMeta(metas);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal("auditorAgent" in run.cost, false);
  }
});

test("buildRun counts all seven buckets including deferred paths", () => {
  const bugs = {
    mode: "delta", changed: ["a"], dependents: ["b"], unread: ["c", "d", "e"], stale: ["f"], sample: ["g"], skipped: ["h"], deferred: ["i", "j"],
  };
  const scope = { dims: { bugs }, versions: {} };
  const run = buildRun({ scope, stats: {}, routed: [], findings: [], grades: {}, census: null, manifest: { repo: "/r", tier: "deep" }, extras: {}, cost: null });
  const b = run.dimensions.bugs.buckets;
  assert.deepEqual([b.inScope, b.unread, b.stale, b.deferred], [10, 3, 1, 2]);
});

test("Not covered preserves existing notes and names each deferred path after scope cleanup", () => {
  const d = { mode: "full", reason: "requested", changed: [], dependents: [], sample: [], skipped: [] };
  const dims = { bugs: { ...d, deferred: ["a.ts", "b.ts"] }, tests: { ...d, deferred: ["a.ts"] } };
  const run = buildRun({
    scope: { dims, versions: {}, date: "2026-12-17", runId: "20261217T090503-abc1234" }, stats: {}, routed: [], findings: [],
    grades: {}, census: null, manifest: { repo: "/r", tier: "deep" }, extras: { notCovered: ["existing"] }, cost: null,
  });
  assert.deepEqual(run.notCovered, ["existing", "tests deferred (read budget) — `a.ts`", "bugs deferred (read budget) — `a.ts`, `b.ts`"]);
  assert.ok(renderReport(run).includes("- bugs deferred (read budget) — `a.ts`, `b.ts`"));
});

test("Not covered keeps each deferred path in one code span: backticks widen the fence, line breaks are escaped, edge backticks and spaces are padded", () => {
  const spans = {
    "a`b.ts": "``a`b.ts``",
    "a``b`c.ts": "```a``b`c.ts```",
    "`edge.ts": "`` `edge.ts ``",
    "edge.ts`": "`` edge.ts` ``",
    " lead.ts": "`  lead.ts `",
    "trail.ts ": "` trail.ts  `",
    "n\nr\r.ts": "`n\\nr\\r.ts`",
  };
  const bugs = { mode: "full", reason: "requested", changed: [], dependents: [], sample: [], skipped: [], deferred: Object.keys(spans) };
  const run = buildRun({
    scope: { dims: { bugs }, versions: {}, date: "2026-12-17", runId: "20261217T090503-abc1234" }, stats: {}, routed: [], findings: [],
    grades: {}, census: null, manifest: { repo: "/r", tier: "deep" }, extras: {}, cost: null,
  });
  assert.deepEqual(run.notCovered, [`bugs deferred (read budget) — ${Object.values(spans).join(", ")}`]);
});

test("a serial run is recorded as serial and its report says so; any other run's report does not", () => {
  const tierLine = (run) => renderReport(run).split("\n").find((l) => l.startsWith("- **Tier:**"));
  const plain = stateFixture();
  assert.equal(runCli(plain).status, 0);
  assert.equal(tierLine(readOut(plain)), "- **Tier:** deep");
  const serial = stateFixture();
  patch(serial, "manifest.json", (m) => ({ ...m, serial: true }));
  assert.equal(runCli(serial).status, 0);
  assert.equal(readOut(serial).serial, true);
  assert.equal(tierLine(readOut(serial)), "- **Tier:** deep · serial");
});

test("evidenceId: a deep run carries $STATE/evidence-id.txt; a quick run and a state without the file carry none; runjson never creates it", () => {
  const E = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
  const deep = stateFixture();
  fs.writeFileSync(path.join(deep.state, "evidence-id.txt"), `${E}\n`);
  assert.equal(runCli(deep).status, 0);
  const run = JSON.parse(fs.readFileSync(deep.out, "utf8"));
  assert.equal(run.evidenceId, E);
  assert.deepEqual(Object.keys(run).slice(0, 3), ["schema", "runId", "evidenceId"]);

  const none = stateFixture();
  assert.equal(runCli(none).status, 0);
  assert.equal("evidenceId" in JSON.parse(fs.readFileSync(none.out, "utf8")), false);
  assert.equal(fs.existsSync(path.join(none.state, "evidence-id.txt")), false);

  const quick = stateFixture();
  fs.writeFileSync(path.join(quick.state, "evidence-id.txt"), `${E}\n`);
  const manifest = JSON.parse(fs.readFileSync(path.join(quick.state, "manifest.json"), "utf8"));
  fs.writeFileSync(path.join(quick.state, "manifest.json"), JSON.stringify({ ...manifest, tier: "quick" }));
  assert.equal(runCli(quick).status, 0);
  assert.equal("evidenceId" in JSON.parse(fs.readFileSync(quick.out, "utf8")), false);

  const broken = stateFixture();
  fs.writeFileSync(path.join(broken.state, "evidence-id.txt"), "not-a-uuid\n");
  const r = runCli(broken);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /evidenceId must be a canonical lowercase UUID/);
  assert.equal(fs.existsSync(broken.out), false);
});

test("evidenceId: a pre-feature run.json without it stays valid and renders the same report", () => {
  const fx = stateFixture();
  assert.equal(runCli(fx).status, 0);
  const legacy = JSON.parse(fs.readFileSync(fx.out, "utf8"));
  assert.deepEqual(validateRun(legacy), []);
  const withId = { ...legacy, evidenceId: "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b" };
  assert.deepEqual(validateRun(withId), []);
  assert.equal(renderReport(withId), renderReport(legacy));
});

test("state: a 'not checked: ' skip reason is written unchanged and leaves no state entry", () => {
  const fx = docsRun({ skippedDims: { dependencies: "not checked: pnpm audit timed out" } });
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const run = readOut(fx);
  assert.equal(run.dims.skipped.find((s) => s.dim === "dependencies").reason, "not checked: pnpm audit timed out");
  assert.ok(!("dependencies" in run.state.dims));
  assert.deepEqual(validateRun(run), []);
});

// ---- paired auditors ----

/** Saves one Attempt per entry of `halves` ([accepted, pair_accepted]; no second value for an ordinary auditor) in the fixture's $STATE. */
function saveAttempts(fx, halves) {
  const e = "0b0e6a52-3f4b-4c1e-9d2a-5a1f4f1f0c11";
  fs.writeFileSync(path.join(fx.state, "evidence-id.txt"), `${e}\n`);
  fs.mkdirSync(path.join(fx.state, "attempts"));
  halves.forEach(([accepted, pair_accepted], i) => {
    const pair = pair_accepted === undefined ? {} : { pairKey: `bugs-${i + 1}of9`, pair: { pair_dim: "bugs", pair_k: i + 1, pair_accepted } };
    const agent = { agent_id: `a${i}`, role: "auditor", dim: "architecture", k: i + 1, accepted, ...pair.pair };
    fs.writeFileSync(path.join(fx.state, "attempts", `a${i}.json`),
      JSON.stringify({ version: 1, e, dispatchKey: `architecture-${i + 1}of9`, ...(pair.pairKey ? { pairKey: pair.pairKey } : {}), agent }));
  });
}
const pairedOf = (fx) => {
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const run = JSON.parse(fs.readFileSync(fx.out, "utf8"));
  assert.deepEqual(validateRun(run), []);
  return run;
};

test("CLI: paired counts the auditors whose two halves were both accepted, and nothing else", () => {
  const fx = stateFixture();
  saveAttempts(fx, [...Array(8).fill([true, true]), [true, false], [false, false], [true]]);
  assert.equal(pairedOf(fx).paired, 8);
});

test("CLI: no paired key when no pair was fully accepted, also when the manifest says paired", () => {
  const fx = stateFixture();
  const manifest = path.join(fx.state, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), paired: true }));
  saveAttempts(fx, [[true, false], [true]]);
  assert.ok(!("paired" in pairedOf(fx)));
  assert.ok(!("paired" in pairedOf(stateFixture())), "a state without attempts");
});

// ---- freshness.json ----

const ID = (c) => c.repeat(40);
const BEHIND = { status: "behind", commit: `abc1234${"0".repeat(33)}`, trunk: { remote: "origin", branch: "main", commit: `def5678${"0".repeat(33)}` }, missing: 3 };

/** The *Not covered* bullets the CLI writes with `text` as $STATE/freshness.json (none when undefined) in an audit of `commit`, after the fixture's own one. */
function freshnessBullets(text, commit = BEHIND.commit) {
  const fx = stateFixture();
  patch(fx, "scope.json", (scope) => ({ ...scope, commit }));
  if (text !== undefined) fs.writeFileSync(path.join(fx.state, "freshness.json"), text);
  const r = runCli(fx);
  assert.equal(r.status, 0, r.stderr);
  const [first, ...rest] = JSON.parse(fs.readFileSync(fx.out, "utf8")).notCovered;
  assert.equal(first, "nothing else");
  return rest;
}

test("freshness: a commit behind the trunk becomes one Not covered bullet, with the count only when it is known", () => {
  assert.deepEqual(freshnessBullets(JSON.stringify(BEHIND)), [
    "audited abc1234, which lacks 3 commits of origin/main (def5678): some findings may already be fixed there",
  ]);
  assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, missing: null })), [
    "audited abc1234, which lacks commits of origin/main (def5678): some findings may already be fixed there",
  ]);
});

test("freshness: a check that could not run says why", () => {
  assert.deepEqual(freshnessBullets(JSON.stringify({ status: "not-checked", commit: ID("a"), trunk: null, missing: null, reason: "no remote" })), [
    "freshness not checked: no remote",
  ]);
});

test("freshness: an answer about another commit than the audited one is not reported as the audited one's", () => {
  const moved = ["freshness not checked: HEAD moved from abc1234 to def5678 after the check"];
  const audited = BEHIND.trunk.commit; // the user pulled while the question was open
  assert.deepEqual(freshnessBullets(JSON.stringify(BEHIND), audited), moved);
  assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, trunk: null }), audited), moved);
  assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, status: "current", missing: 0 }), audited), moved);
  // A check that did not run has its cause whichever commit is audited.
  assert.deepEqual(freshnessBullets(JSON.stringify({ status: "not-checked", commit: BEHIND.commit, reason: "no remote" }), audited), ["freshness not checked: no remote"]);
  // Without both ids there is nothing to compare.
  assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, status: "current", commit: undefined }), audited), []);
  assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, status: "current" }), null), []);
});

test("freshness: a behind or not-checked file that lacks parts still adds a bullet, and never one that says undefined", () => {
  const nameless = ["the audited commit lacks commits of the remote's default branch: some findings may already be fixed there"];
  const { trunk } = BEHIND;
  for (const broken of [
    { status: "behind" }, { ...BEHIND, commit: undefined }, { ...BEHIND, commit: 7 }, { ...BEHIND, trunk: null }, { ...BEHIND, trunk: { commit: trunk.commit } },
    { ...BEHIND, trunk: { ...trunk, remote: "" } }, { ...BEHIND, trunk: { ...trunk, branch: 1 } }, { ...BEHIND, trunk: { ...trunk, commit: undefined } },
  ]) assert.deepEqual(freshnessBullets(JSON.stringify(broken)), nameless, JSON.stringify(broken));
  for (const missing of [undefined, "3", 0, -1, 1.5]) {
    assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, missing })), [
      "audited abc1234, which lacks commits of origin/main (def5678): some findings may already be fixed there",
    ], String(missing));
  }
  for (const reason of [undefined, null, 1, " "]) {
    assert.deepEqual(freshnessBullets(JSON.stringify({ status: "not-checked", reason })), ["freshness not checked: no cause recorded"], String(reason));
  }
});

test("freshness: a current checkout, a missing file and one that is no check's answer add nothing", () => {
  assert.deepEqual(freshnessBullets(JSON.stringify({ ...BEHIND, status: "current", missing: 0 })), []);
  assert.deepEqual(freshnessBullets(undefined), []);
  for (const broken of ["{", "null", "[]", "7", '"behind"', "{}", '{"status":"stale"}', '{"reason":"no remote"}']) assert.deepEqual(freshnessBullets(broken), [], broken);
});

const groupedRun = (standsFor) => {
  const minor = (o) => ({ dimensions: ["tests"], severity: "Minor", file: "a.ts", line: 1, claim: "c", status: "new", ...o });
  return buildRun({
    scope: {
      runId: "20261130T090503-abc1234", commit: "abc1234def", date: "2026-11-30", scopePath: ".", versions: {},
      dims: { tests: { mode: "full", changed: [], dependents: [], sample: [], skipped: [], shards: null } },
    },
    stats: {}, routed: [], grades: {}, census: {}, manifest: { repo: "/repos/demo", tier: "deep" }, extras: {}, cost: {},
    findings: [
      minor({ severity: "Important" }), ...Array.from({ length: 72 }, (_, i) => minor({ line: i + 2 })), minor({ line: 100, ...(standsFor ? { standsFor } : {}) }),
    ],
  });
};

test("buildRun: standsFor is copied to the record and minorsWeighed is written only when it differs from M", () => {
  const grouped = groupedRun(212);
  assert.equal(grouped.dimensions.tests.M, 73);
  assert.equal(grouped.dimensions.tests.minorsWeighed, 284);
  assert.deepEqual(grouped.findings.filter((x) => "standsFor" in x).map((x) => x.standsFor), [212]);
  const plain = groupedRun();
  assert.equal(plain.dimensions.tests.M, 73);
  assert.ok(!("minorsWeighed" in plain.dimensions.tests));
  assert.ok(plain.findings.every((x) => !("standsFor" in x)));
});
