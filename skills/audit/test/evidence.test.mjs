// evidence.mjs: one finished deep run's evidence as one Batch, published through a journal around the ledger replacement (audit-observability spec §3.3),
// with the failed-ledger recovery journal and `recover-ledger`. Each world is a real pipeline run (census → scope → dispatch → checkpoint → attempt → grade
// → record --dry-run → runjson → render-report) in a tmpdir with its own AM_HOME, so the finalization sees the same files /audit leaves behind.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { SHARD_TARGET_LINES } from "../budget.mjs";
import { abandonPublication, boundReport, finalizeRun, linkRound, publishEvidence, recoverLedger, statusOf, verificationLine } from "../evidence.mjs";
import { baseBatch, versionCheck, withOutcome } from "../evidence-batch.mjs";
import { digestOf, JOURNAL_FILE, journalStateOf, recoveryDir, recoveryStateOf, saveJournal, writeRecovery } from "../evidence-journal.mjs";
import { EvidenceError, listPackages, projectKey, stagePackage } from "../evidence-package.mjs";
import { UUID, parsePackageName, roundProblem, stableJson, upgradeProblem, validateBatch } from "../evidence-schema.mjs";
import { serializeLedger } from "../ledger.mjs";
import { readPlan } from "../plan-facts.mjs";
import { computeRecord, previewFor, main as recordMain } from "../record.mjs";
import { claimRecovery, claimState, cleanupState, evidenceIdOf, releaseRun } from "../state-owner.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "a3000000000000001";
const lines = (n, tag) => Array.from({ length: n }, (_, i) => `// ${tag} ${i + 1}`).join("\n") + "\n";
const FILES = { "package.json": '{"name":"evidence-fixture","type":"module"}\n', "src/a.js": lines(100, "a"), "src/b.js": lines(20, "b"), "src/c.js": lines(10, "c") };
/** One Read each: lines 1–60 of a.js (enough for a read), b.js and c.js in full. `only` prints just those numbered lines of the window. */
const READS = [{ rel: "src/a.js", offset: 1, limit: 60 }, { rel: "src/b.js" }, { rel: "src/c.js" }];

/** The fixture's process table: host session 100 (claude) with this test's shells below it, so findOwner resolves an owner. */
const T0 = "Mon Dec 21 09:00:00 2026";
const PROCS = { 100: { ppid: 1, lstart: T0, comm: "claude" }, 101: { ppid: 100, lstart: T0, comm: "/bin/zsh" }, 300: { ppid: 1, lstart: T0, comm: "claude" } };
const readProc = (pid) => PROCS[pid] ?? null;
const STARTED = Date.parse("Mon Dec 21 12:00:00 2026");

function numbered(rel, first, last, only) {
  const text = FILES[rel].split("\n").slice(0, -1);
  const out = [];
  for (let n = first; n <= Math.min(last, text.length); n++) if (!only || only.includes(n)) out.push(`${String(n).padStart(6)}\t${text[n - 1]}`);
  return out.join("\n");
}

/**
 * A deep (or quick) audit of a three-file repo up to step 6.5: run.json and the report written, report-path.txt bound, the ledger not yet written.
 * `state` lies under `<AM_HOME>/audit-state/` and is claimed by session 100, so cleanupState applies to it.
 */
function world(t, { tier = "deep", reads = READS, name = "run-a", dims = ["bugs"], extra = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evidence-")));
  t.after(() => {
    fs.chmodSync(root, 0o700);
    for (const d of [path.join(root, "repo", "audits")]) if (fs.existsSync(d)) fs.chmodSync(d, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, "home");
  const amHome = path.join(home, ".audit-manager");
  const repo = path.join(root, "repo");
  const state = path.join(amHome, "audit-state", name);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const [rel, text] of Object.entries({ ...FILES, ...extra })) fs.writeFileSync(path.join(repo, rel), text);
  const env = {
    PATH: process.env.PATH, HOME: home, AM_HOME: amHome, AUDIT_KNIP_BIN: "", AUDIT_JSCPD_BIN: "", TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig-none"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  const node = (script, args) => execFileSync(process.execPath, [path.join(SKILL, script), ...args], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const claim = claimState({ home: amHome, state, invokedAt: repo, ppid: 101, readProc, startedAt: STARTED });
  assert.ok(claim.ok, "fixture: the state is claimed");
  fs.writeFileSync(path.join(state, "manifest.json"), JSON.stringify({ repo, tier, dimensions: dims }));
  fs.writeFileSync(path.join(state, "census.json"), node("census.mjs", [repo, "--inventory-out", path.join(state, "inventory.json")]));
  if (dims.includes("dependencies")) fs.writeFileSync(path.join(state, "dependencies.json"), JSON.stringify({ status: "ran", findings: [], notCovered: [] }));
  node("scope.mjs", [repo, "--state", state, "--tier", tier, "--dims", dims.join(",")]);
  node("reconcile.mjs", ["--state", state]);
  fs.writeFileSync(path.join(state, "conventions.md"), "- plain ESM\n");
  if (tier === "deep") node("dispatch.mjs", ["--state", state]);

  const dir = path.join(home, ".claude", "projects", "-fixture", "session-1", "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const records = [JSON.stringify({ type: "user", sessionId: "s1", message: { role: "user", content: "Read the dispatch file in full and follow it." } })];
  reads.forEach(({ rel, offset, limit, only }, i) => {
    const id = `toolu_${i + 1}`;
    const first = offset ?? 1;
    const input = { file_path: path.join(repo, rel), ...(offset ? { offset, limit } : {}) };
    records.push(JSON.stringify({ type: "assistant", message: { id: `msg_${i}`, role: "assistant", content: [{ type: "tool_use", id, name: "Read", input }] } }));
    records.push(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: numbered(rel, first, limit ? first + limit - 1 : 2000, only) }] } }));
  });
  records.push(JSON.stringify({ type: "assistant", message: { id: "msg_reply", role: "assistant", content: [{ type: "tool_use", id: "toolu_reply", name: "SubagentHandback", input: { message: "No findings." } }] } }));
  fs.writeFileSync(path.join(dir, `agent-${AGENT}.jsonl`), `${records.join("\n")}\n`);
  if (tier === "deep") {
    node("checkpoint.mjs", [AGENT, path.join(state, "findings-raw.md"), "--header", "bugs", "--spans", path.join(state, "spans"), "--dim", "bugs", "--repo", repo]);
    node("attempt.mjs", ["--state", state, "--agent", AGENT, "--role", "auditor", "--attempt", "1", "--dim", "bugs", "--repo", repo, "--accepted"]);
  }
  fs.writeFileSync(path.join(state, "findings.json"), "[]\n");
  node("grade.mjs", ["--state", state]);
  node("record.mjs", [repo, "--state", state, "--dry-run"]);
  const md = node("report-path.mjs", [repo]).trim();
  fs.writeFileSync(path.join(state, "report-path.txt"), `${md}\n`);
  const json = md.replace(/\.md$/, ".json");
  node("runjson.mjs", ["--state", state, "--out", json]);
  node("render-report.mjs", [json, "--out", md]);
  const e = fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
  return { root, home, amHome, repo, state, env, node, e, md, json, token: claim.token, ledgerFile: path.join(repo, "audits", "coverage.json") };
}

/** record.mjs's finalization in this process (so hooks can crash it), with its stdout and stderr captured. */
function finalize(w, { hooks, dryRun = false, now } = {}) {
  let out = "";
  let err = "";
  const code = recordMain([w.repo, "--state", w.state, ...(dryRun ? ["--dry-run"] : [])], {
    home: w.amHome, hooks, out: (s) => (out += s), err: (s) => (err += s), ...(now ? { now: () => now } : {}),
  });
  return { code, out, err };
}
const NOW = new Date("2026-12-21T12:00:00Z");
/** finalizeRun called directly, the way record.mjs calls it, with `over` replacing any argument. */
function direct(w, over = {}) {
  const c = computeRecord(w.repo, w.state);
  return finalizeRun({
    ...c, state: w.state, repoRoot: w.repo, home: w.amHome, dryRunStats: c.stats,
    preview: (ledger) => previewFor({ repoRoot: w.repo, state: w.state, scope: c.scope, after: ledger, now: NOW }), ...over,
  });
}
const previewFile = (w) => path.join(w.amHome, "coverage", "previews", `${w.e}.json`);
const crash = (at) => ({ [at]: () => { throw Object.assign(new Error(`crash at ${at}`), { hook: true }); } });
const pendingNames = (w) => listPackages(w.amHome).pending.map((p) => p.name).sort();
const packageFacts = (w, name) => JSON.parse(fs.readFileSync(path.join(w.amHome, "coverage", "pending", name, "facts.json"), "utf8"));
const runFacts = (w) => packageFacts(w, `run-${w.e}`);
const readText = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
const codes = (batch) => batch.issues.map((i) => i.code);
/** What record.mjs would write without evidence: the same computation, serialized. */
const legacyLedger = (w) => serializeLedger(computeRecord(w.repo, w.state).after);
/** Makes the ledger write fail the way a full or read-only disk does: `audits/` refuses new files. The old ledger stays readable. */
const lockAudits = (w) => fs.chmodSync(path.join(w.repo, "audits"), 0o555);
const unlockAudits = (w) => fs.chmodSync(path.join(w.repo, "audits"), 0o755);
const recoverCli = (w, args) => spawnSync(process.execPath, [path.join(SKILL, "evidence.mjs"), ...args], { cwd: w.root, env: w.env, encoding: "utf8" });
/** A ledger finalized by another run: valid, with one read entry no run of this world credits. */
function otherLedger(w) {
  const l = JSON.parse(legacyLedger(w));
  l.runs = { "20261201T000000-0000000": { date: "2026-12-01", commit: "0000000", dirty: false } };
  return serializeLedger(l);
}

// ---- identity and binding ------------------------------------------------------------------------------------------------------------------------------

test("two runs claimed in the same second in separate states get different evidence ids", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evidence-id-")));
  try {
    const a = evidenceIdOf(path.join(dir, "a"));
    const b = evidenceIdOf(path.join(dir, "b"));
    assert.match(a, UUID);
    assert.match(b, UUID);
    assert.notEqual(a, b);
    assert.equal(evidenceIdOf(path.join(dir, "a")), a, "the id is written once and kept");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dry-run: record --dry-run publishes nothing, writes no journal and no ledger", (t) => {
  const w = world(t);
  const r = finalize(w, { dryRun: true });
  assert.equal(r.code, 0);
  assert.equal(fs.existsSync(path.join(w.state, "publication.json")), false);
  assert.equal(fs.existsSync(path.join(w.amHome, "coverage")), false);
  assert.equal(fs.existsSync(w.ledgerFile), false);
});

test("successful report: one run package with ledger written and preview available; snapshot first; journal settled; ledger, stdout, grades as before", (t) => {
  const w = world(t);
  const expected = legacyLedger(w);
  const grades = readText(path.join(w.state, "grades.json"));
  const report = readText(w.md);
  const preview = path.join(w.amHome, "coverage", "previews", `${w.e}.json`);
  let previewFirst = null;
  const r = finalize(w, { hooks: { beforeStage: () => (previewFirst = fs.existsSync(preview) && pendingNames(w).length === 0) } });
  assert.equal(r.code, 0);
  assert.equal(r.err, "");
  assert.match(r.out, /^ledger: 3 read, 0 listed, 0 changed-not-read\nverify: node \S*verify-preview\.mjs \. --evidence [0-9a-f-]{36}\n$/);
  assert.equal(readText(w.ledgerFile), expected, "the ledger bytes are what record.mjs wrote before evidence");
  assert.equal(readText(path.join(w.state, "grades.json")), grades);
  assert.equal(readText(w.md), report);
  assert.equal(previewFirst, true, "the preview snapshot is written before the run package");
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  const facts = runFacts(w);
  assert.doesNotThrow(() => validateBatch(facts));
  const run = facts.runs[0];
  assert.equal(run.e, w.e);
  assert.equal(run.ledger_status, "written");
  assert.equal(run.ledger_digest, digestOf(expected));
  assert.equal(run.preview_status, "available");
  assert.match(run.attempt_digest, /^[0-9a-f]{64}$/);
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
  assert.ok(fs.existsSync(path.join(w.state, "preview.json")));
  const scoped = facts.files.filter((f) => facts.decisions.some((d) => d.phase === "actual" && d.file_id === f.file_id));
  assert.ok(scoped.length > 0, "the scoped files are in the package");
  for (const row of scoped) assert.equal(row.version_state, "confirmed");
  assert.deepEqual(codes(facts), []);
  assert.doesNotMatch(JSON.stringify(facts), new RegExp(w.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "no absolute path in the package");
  assert.equal((fs.statSync(preview).mode & 0o777).toString(8), "600");
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: true }, "a settled publication lets step 7 delete the state");
  assert.deepEqual(fs.readdirSync(w.repo).sort(), [".git", "audits", "package.json", "src"], "no new permanent file in the audited checkout");
  assert.deepEqual(fs.readdirSync(path.join(w.repo, "audits")).sort(), [path.basename(w.json), path.basename(w.md), "coverage.json"].sort());
});

test("record.mjs with an empty AM_HOME stages the package under ~/.audit-manager, not in a coverage/ folder where it was started", (t) => {
  const w = world(t); // its AM_HOME is <HOME>/.audit-manager, so the child's default is the same folder
  const r = spawnSync(process.execPath, [path.join(SKILL, "record.mjs"), w.repo, "--state", w.state], { cwd: w.root, env: { ...w.env, AM_HOME: "" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  assert.equal(fs.existsSync(path.join(w.root, "coverage")), false);
});

test("rerun of a settled finalization is a no-op: same exit and stdout, nothing restaged, the ledger untouched", (t) => {
  const w = world(t);
  const first = finalize(w);
  const ledger = readText(w.ledgerFile);
  const staged = fs.statSync(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json")).mtimeMs;
  const second = finalize(w);
  assert.deepEqual(second, first);
  assert.equal(readText(w.ledgerFile), ledger);
  assert.equal(fs.statSync(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json")).mtimeMs, staged);
});

test("report binding: no report-path.txt, a report whose run.json names another evidence id or run id, or a renamed report publish nothing", (t) => {
  const cases = {
    "no report-path.txt": (w) => fs.rmSync(path.join(w.state, "report-path.txt")),
    "another run's evidence id (a duplicated timestamp)": (w) => {
      const run = JSON.parse(readText(w.json));
      run.evidenceId = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
      fs.writeFileSync(w.json, `${JSON.stringify(run, null, 2)}\n`);
    },
    "another run id": (w) => {
      const run = JSON.parse(readText(w.json));
      run.runId = "20261201T000000-0000000";
      fs.writeFileSync(w.json, `${JSON.stringify(run, null, 2)}\n`);
    },
    "renamed report": (w) => {
      fs.renameSync(w.md, w.md.replace(/\.md$/, "-moved.md"));
      fs.renameSync(w.json, w.json.replace(/\.json$/, "-moved.json"));
    },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const w = world(t, { name: label.replace(/\W+/g, "-") });
    mutate(w);
    const expected = legacyLedger(w);
    const r = finalize(w);
    assert.equal(r.code, 0, label);
    assert.match(r.err, /^evidence: not published: /, label);
    assert.equal(readText(w.ledgerFile), expected, `${label}: the ledger is written as before`);
    assert.equal(fs.existsSync(path.join(w.state, "publication.json")), false, label);
    assert.deepEqual(pendingNames(w), [], label);
  }
});

test("boundReport: the sibling .json must carry the evidence id and the run id", (t) => {
  const w = world(t);
  const runId = JSON.parse(readText(w.json)).runId;
  assert.deepEqual(boundReport(w.state, { e: w.e, runId }), { ok: true, md: w.md, json: w.json });
  assert.equal(boundReport(w.state, { e: w.e, runId: "other" }).ok, false);
  assert.equal(boundReport(w.state, { e: "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b", runId }).ok, false);
});

test("quick and imported runs produce no evidence", (t) => {
  const w = world(t, { tier: "quick" });
  const r = finalize(w);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(readText(w.json)).evidenceId, undefined, "a quick run.json has no evidence id");
  assert.equal(fs.existsSync(path.join(w.state, "publication.json")), false);
  assert.equal(fs.existsSync(path.join(w.amHome, "coverage")), false);

  // An imported run has no state at all: import-legacy writes run.json files only, never an evidence id.
  const legacy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evidence-legacy-")));
  t.after(() => fs.rmSync(legacy, { recursive: true, force: true }));
  fs.mkdirSync(path.join(legacy, "audits"));
  fs.copyFileSync(path.join(SKILL, "test", "fixture-legacy", "bullets-heading.md"), path.join(legacy, "audits", "2026-08-27-audit.md"));
  const imported = spawnSync(process.execPath, [path.join(SKILL, "import-legacy.mjs"), "--repo", legacy, "--write", "--no-register"], { env: w.env, encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  const records = fs.readdirSync(path.join(legacy, "audits")).filter((f) => f.endsWith(".json"));
  assert.equal(records.length, 1);
  assert.equal(JSON.parse(readText(path.join(legacy, "audits", records[0]))).evidenceId, undefined);
  assert.equal(fs.existsSync(path.join(w.amHome, "coverage")), false);
});

// ---- the join ------------------------------------------------------------------------------------------------------------------------------------------

test("join: one Read showing lines 1 and 50 of a 100-line file is 2 observed lines and 50 ledger lines, with no discrepancy", (t) => {
  const w = world(t, { reads: [{ rel: "src/a.js", offset: 1, limit: 50, only: [1, 50] }, { rel: "src/b.js" }, { rel: "src/c.js" }] });
  assert.equal(finalize(w).code, 0);
  const facts = runFacts(w);
  const a = facts.files.find((f) => f.path === "src/a.js").file_id;
  const observed = facts.spans.filter((s) => s.file_id === a).reduce((n, s) => n + s.hi - s.lo + 1, 0);
  assert.equal(observed, 2);
  const decision = facts.decisions.find((d) => d.phase === "actual" && d.file_id === a);
  assert.equal(decision.ledger_lines, 50);
  assert.equal(decision.expected_disposition, "read");
  assert.equal(decision.resulting_kind, "read");
  assert.equal(decision.exception_code, null);
  assert.deepEqual(codes(facts).filter((c) => c.startsWith("ledger_")), []);
});

test("join: a paired attempt is one agent row with each read once, and reports the shard of every half that was accepted", (t) => {
  const w = world(t, { dims: ["architecture", "bugs"] });
  const pair = (...more) => {
    w.node("attempt.mjs", ["--state", w.state, "--agent", AGENT, "--role", "auditor", "--attempt", "1", "--dim", "architecture+bugs", "--repo", w.repo, ...more]);
    return baseBatch(batchArgs(w));
  };
  const status = (batch) => Object.fromEntries(batch.shards.filter((s) => s.phase === "actual").map((s) => [s.dim, s.status]));
  const both = pair("--accepted");
  assert.deepEqual(both.agents.map((a) => [a.dim, a.pair_dim, a.pair_accepted]), [["architecture", "bugs", true]]);
  assert.equal(both.events.filter((e) => e.tool_kind === "read").length, READS.length);
  assert.equal(both.spans.length, READS.length);
  assert.deepEqual(status(both), { architecture: "reported", bugs: "reported" });
  assert.deepEqual(codes(both).filter((c) => c.startsWith("evidence_")), []);
  assert.doesNotThrow(() => validateBatch(both));

  const file = path.join(w.state, "attempts", `${AGENT}.json`);
  const saved = JSON.parse(readText(file));
  fs.writeFileSync(file, JSON.stringify({ ...saved, agent: { ...saved.agent, pair_accepted: false } }));
  const half = baseBatch(batchArgs(w));
  assert.deepEqual(status(half), { architecture: "reported", bugs: "dispatched" });
  assert.deepEqual(half.issues.filter((i) => i.code === "evidence_missing").map((i) => i.dim), ["bugs"]);
});

test("join: a credited outcome altered after the fact is detected as ledger_outcome_mismatch", (t) => {
  const w = world(t);
  const c = computeRecord(w.repo, w.state);
  const plan = readPlan(w.state);
  const args = { ...c, state: w.state, repoRoot: w.repo, dryRunStats: c.stats, versions: versionCheck(w.repo, plan.facts.files, c.scope) };
  assert.deepEqual(codes(baseBatch(args)).filter((x) => x === "ledger_outcome_mismatch"), []);
  const after = structuredClone(c.after);
  after.entries["src/b.js"].bugs.kind = "listed";
  const altered = baseBatch({ ...args, after });
  const b = altered.files.find((f) => f.path === "src/b.js").file_id;
  assert.ok(altered.issues.some((i) => i.code === "ledger_outcome_mismatch" && i.file_id === b));
});

test("join: decisions keep the expected disposition, exception and the dispatched shard; the journaled batch with its ledger outcome validates", (t) => {
  const w = world(t, { reads: [{ rel: "src/a.js", offset: 1, limit: 10 }, { rel: "src/b.js" }, { rel: "src/c.js" }] });
  const journaled = JSON.parse(JSON.stringify(baseBatch(batchArgs(w)))); // publication.json holds the base batch between the two calls
  const batch = withOutcome(journaled, { ledgerStatus: "written", ledgerDigest: "0".repeat(64), preview: null });
  assert.doesNotThrow(() => validateBatch(batch));
  const a = batch.files.find((f) => f.path === "src/a.js").file_id;
  const d = batch.decisions.find((x) => x.phase === "actual" && x.file_id === a);
  assert.equal(d.ledger_lines, 10);
  assert.equal(d.expected_disposition, "listed");
  assert.equal(d.exception_code, "below_threshold");
  assert.equal(batch.shards.find((s) => s.phase === "actual").status, "reported");
  assert.equal(batch.agents.length, 1);
});

/** baseBatch's arguments for a finished run, as record.mjs passes them, with `over` replacing any of them. */
const batchArgs = (w, over = {}) => {
  const c = computeRecord(w.repo, w.state);
  return { ...c, state: w.state, repoRoot: w.repo, dryRunStats: c.stats, ...over };
};
const fileId = (batch, rel) => batch.files.find((f) => f.path === rel).file_id;
const actualDecision = (batch, rel) => batch.decisions.find((d) => d.phase === "actual" && d.file_id === fileId(batch, rel));

test("join: a file that earned no read credit says why — each exception, and the one that wins when two hold", (t) => {
  const w = world(t);
  const args = batchArgs(w);
  const rel = "src/a.js";
  const credited = args.entries[rel].bugs;
  /** The exception of src/a.js after `edit` changed a copy of the arguments in which it was credited nothing (`listed`: credited as listed only). */
  const exception = (edit = () => {}, { listed = false } = {}) => {
    const a = structuredClone(args);
    for (const table of [a.entries, a.after.entries]) {
      if (listed) table[rel].bugs.kind = "listed";
      else delete table[rel];
    }
    a.versions = Object.fromEntries(Object.keys(FILES).map((p) => [p, { state: "confirmed", code: null }]));
    edit(a);
    return actualDecision(baseBatch(a), rel).exception_code;
  };
  const defer = (a) => (a.scope.dims.bugs.deferred = [rel]);
  const change = (a) => (a.versions[rel] = { state: "uncertain", code: "version_changed" });
  const noSpans = (a) => a.spansByDim.delete("bugs");
  const unreported = (a) => (a.reportedShards = new Map([["bugs", new Set([1])]]));
  const prior = (over = {}) => (a) => (a.prior = { ...structuredClone(a.after), entries: { [rel]: { bugs: { ...credited, run: "earlier", ...over } } } });
  const all = (...edits) => (a) => edits.forEach((edit) => edit(a));

  assert.equal(exception(), "below_threshold");
  assert.equal(exception(defer), "deferred");
  assert.equal(exception(change), "version_changed");
  assert.equal(exception(noSpans), "no_spans");
  assert.equal(exception(unreported), "shard_unreported");
  assert.equal(exception((a) => (a.reportedShards = new Map([["bugs", new Set([0])]]))), "below_threshold", "its shard (index 0) reported");
  assert.equal(exception(prior()), "prior_read_kept");
  assert.equal(exception(prior({ kind: "listed" })), "below_threshold", "a prior listing is not a read");
  assert.equal(exception(prior({ v: "0".repeat(40) })), "below_threshold", "a prior read of other bytes no longer counts");
  assert.equal(exception(prior({ tpl: "0".repeat(64) })), "below_threshold", "a prior read under another template no longer counts");
  assert.equal(exception(prior({ tier: "quick" })), "below_threshold", "a quick read does not satisfy a deep run");

  const linesOf = (n) => (a) => (a.scope.lines[rel] = n);
  assert.equal(exception(linesOf(2 * SHARD_TARGET_LINES + 1), { listed: true }), "huge_file");
  assert.equal(exception(linesOf(2 * SHARD_TARGET_LINES), { listed: true }), "below_threshold", "twice the shard target is not yet huge");

  assert.equal(exception(all(defer, change, noSpans, unreported, prior())), "deferred");
  assert.equal(exception(all(change, noSpans, unreported, prior())), "version_changed");
  assert.equal(exception(all(noSpans, unreported, prior())), "no_spans");
  assert.equal(exception(all(unreported, prior())), "shard_unreported");
});

test("join: a listed file of a grep dimension is grep_non_hit unless the grep hit it; in security an unmatched one is below_threshold", (t) => {
  const w = world(t, { dims: ["bugs", "db", "security"], extra: { "src/hit.js": "export const q = `SELECT x FROM y`;\n" } });
  const args = batchArgs(w);
  const plan = readPlan(w.state).facts;
  const ids = new Map(plan.files.map((f) => [f.file_id, f.path]));
  /** The exception of `dim`'s first planned file, listed below threshold, when the census's hits for `dim` are `hits`. */
  const exception = (dim, hits) => {
    const a = structuredClone(args);
    const rel = ids.get(plan.decisions.find((d) => d.dim === dim).file_id);
    const listed = { ...args.entries["src/a.js"].bugs, tpl: args.scope.tpl[dim], kind: "listed" };
    for (const table of [a.entries, a.after.entries]) table[rel] = { ...table[rel], [dim]: listed };
    a.spansByDim.set(dim, new Map());
    a.scope.dims[dim].hits = hits === "it" ? [rel] : hits;
    const batch = baseBatch(a);
    return batch.decisions.find((d) => d.dim === dim && d.file_id === fileId(batch, rel)).exception_code;
  };
  assert.equal(exception("db", []), "grep_non_hit");
  assert.equal(exception("db", "it"), "below_threshold");
  assert.equal(exception("security", []), "below_threshold");
});

test("join: a sampled file nobody reached keeps its prior read: the exception is prior_read_kept and the ledger row counts as retained", (t) => {
  const w = world(t, { reads: [{ rel: "src/b.js" }, { rel: "src/c.js" }] });
  const rel = "src/a.js";
  // The first audit planned a.js as unread. Make it a sample with a valid review from an earlier run.
  const file = path.join(w.state, "scope.json");
  const scope = JSON.parse(fs.readFileSync(file, "utf8"));
  const bugs = scope.dims.bugs;
  assert.ok(bugs.unread.includes(rel), "fixture: a.js was planned");
  scope.dims.bugs = { ...bugs, unread: bugs.unread.filter((f) => f !== rel), sample: [rel] };
  fs.writeFileSync(file, JSON.stringify(scope));
  const prior = { v: scope.versions[rel], tier: "deep", date: "2026-11-01", run: "earlier", tpl: scope.tpl.bugs, kind: "read" };
  const runs = { earlier: { date: "2026-11-01", commit: null, dirty: false } };
  fs.writeFileSync(path.join(w.repo, "audits", "coverage.json"), serializeLedger({ schema: 1, scope: ".", lastFull: null, runs, entries: { [rel]: { bugs: prior } } }));

  const args = batchArgs(w);
  assert.deepEqual(args.after.entries[rel].bugs, prior);
  const batch = baseBatch(args);
  const d = actualDecision(batch, rel);
  assert.deepEqual([d.exception_code, d.expected_disposition, d.resulting_kind, d.resulting_run], ["prior_read_kept", "retained", "read", "earlier"]);
  assert.deepEqual(batch.issues.filter((x) => x.code === "ledger_outcome_mismatch"), []);
});

test("join: an uncredited file whose ledger row is the prior one is retained; a changed, missing or own-run row is a mismatch", (t) => {
  const w = world(t);
  const args = batchArgs(w);
  const rel = "src/a.js";
  const earlier = { ...args.entries[rel].bugs, run: "earlier" };
  /** src/a.js's decision and whether it is a mismatch, for the credit, the row the run writes and the row before it (null: none). */
  const outcome = (credited, written, before) => {
    const a = structuredClone(args);
    const put = (entries, row) => (row ? (entries[rel] = { bugs: row }) : delete entries[rel]);
    put(a.entries, credited);
    put(a.after.entries, written);
    a.prior = { ...structuredClone(args.after), entries: before ? { [rel]: { bugs: before } } : {} };
    const batch = baseBatch(a);
    const d = actualDecision(batch, rel);
    const mismatch = batch.issues.filter((i) => i.code === "ledger_outcome_mismatch");
    assert.ok(mismatch.every((i) => i.file_id === d.file_id && i.dim === "bugs" && i.phase === "actual"));
    return [d.expected_disposition, d.resulting_kind, d.resulting_run, mismatch.length];
  };
  const own = args.entries[rel].bugs;
  assert.deepEqual(outcome(null, earlier, earlier), ["retained", "read", "earlier", 0]);
  assert.deepEqual(outcome(null, null, earlier), ["absent", null, null, 0]);
  assert.deepEqual(outcome(null, { ...earlier, kind: "listed" }, earlier), ["retained", "listed", "earlier", 1]);
  assert.deepEqual(outcome(null, own, own), ["retained", "read", own.run, 1], "a row of this run that nothing credited");
  assert.deepEqual(outcome(own, null, null), ["read", null, null, 1], "a credit the ledger does not hold");
  assert.deepEqual(outcome(own, earlier, earlier), ["read", "read", "earlier", 1], "a credit written under another run");
});

test("join: a read credit its spans do not support is ledger_credit_unsupported", (t) => {
  const w = world(t);
  const args = batchArgs(w);
  const unsupported = (spans) => {
    const spansByDim = structuredClone(args.spansByDim);
    if (spans) spansByDim.get("bugs").get("src/a.js").spans = spans;
    else spansByDim.get("bugs").delete("src/a.js");
    const batch = baseBatch({ ...args, spansByDim });
    return batch.issues.filter((i) => i.code === "ledger_credit_unsupported").map((i) => [i.phase, i.dim, i.file_id === fileId(batch, "src/a.js")]);
  };
  assert.deepEqual(unsupported([[1, 50]]), [], "half of the 100 lines is enough");
  assert.deepEqual(unsupported([[1, 49]]), [["actual", "bugs", true]]);
  assert.deepEqual(unsupported(null), [["actual", "bugs", true]], "no spans of the file at all");
});

test("no staged plan: plan_missing is recorded and the run and files come from scope.json", (t) => {
  const w = world(t);
  fs.rmSync(path.join(w.state, "plan.json"));
  const args = batchArgs(w);
  const batch = baseBatch(args);
  assert.deepEqual(codes(batch).filter((c) => c === "plan_missing"), ["plan_missing"]);
  const { versions, lines: counts } = args.scope;
  assert.deepEqual(batch.files, ["src/a.js", "src/b.js", "src/c.js"].map((rel, i) => ({
    file_id: i + 1, path: rel, version: versions[rel], byte_sha256: null, lines: counts[rel], inventory_state: "scoped", version_state: "unmeasured",
  })));
  assert.deepEqual([batch.dimensions, batch.decisions, batch.shards, batch.assignments], [[], [], [], []]);
  const run = (over) => baseBatch({ ...args, scope: { ...args.scope, ...over } }).runs[0];
  const { scope, run_id, commit_sha, dirty, git_mode, captured_at, actual_inputs } = batch.runs[0];
  assert.deepEqual({ scope, run_id, commit_sha, dirty, git_mode, captured_at, actual_inputs }, {
    scope: ".", run_id: args.scope.runId, commit_sha: args.scope.commit, dirty: false, git_mode: "git", captured_at: null, actual_inputs: null,
  });
  assert.equal(run({ git: false }).git_mode, "snapshot");
  const bare = run({ git: undefined, dirty: undefined, commit: undefined, scopePath: undefined });
  assert.deepEqual([bare.git_mode, bare.dirty, bare.commit_sha, bare.scope], [null, null, null, "."], "what an older scope.json does not say is null");
  assert.deepEqual(baseBatch({ ...args, scope: { ...args.scope, versions: { "src/b.js": null, "src/a.js": null }, lines: undefined } }).files
    .map((f) => [f.path, f.version, f.lines]), [["src/a.js", null, null], ["src/b.js", null, null]]);
  assert.doesNotThrow(() => validateBatch(withOutcome(batch, { ledgerStatus: "written", ledgerDigest: "0".repeat(64), preview: null })));
});

test("no dispatch facts: the gap is an issue, the dimension has no dispatch state and the shards stay as planned", (t) => {
  const w = world(t);
  const planned = readPlan(w.state).facts.shards;
  assert.equal(planned[0].status, "planned");
  const file = path.join(w.state, "dispatch-facts.json");
  const facts = JSON.parse(readText(file));

  fs.rmSync(file);
  const none = baseBatch(batchArgs(w));
  assert.deepEqual(none.issues.map(({ code, phase, dim, k }) => ({ code, phase, dim, k })), [{ code: "dispatch_facts_missing", phase: null, dim: null, k: null }]);
  assert.deepEqual(none.dimensions.map((d) => d.dispatch_state), [null]);
  assert.deepEqual(none.shards, planned);

  fs.writeFileSync(file, JSON.stringify({ ...facts, dispatches: {} }));
  const other = baseBatch(batchArgs(w));
  assert.deepEqual(other.dimensions.map((d) => d.dispatch_state), [null], "a dimension the dispatch never named");
  assert.deepEqual(other.shards, planned);
});

test("a shard is dispatched until an accepted auditor attempt with a transcript reports it", (t) => {
  const w = world(t);
  const file = path.join(w.state, "attempts", `${AGENT}.json`);
  const attempt = JSON.parse(readText(file));
  const shard = (agent) => {
    fs.writeFileSync(file, JSON.stringify({ ...attempt, agent: { ...attempt.agent, ...agent } }));
    const batch = baseBatch(batchArgs(w));
    return [batch.shards[0].status, codes(batch).filter((c) => c.startsWith("evidence_"))];
  };
  assert.deepEqual(shard({}), ["reported", []]);
  assert.deepEqual(shard({ accepted: false }), ["dispatched", ["evidence_missing"]]);
  assert.deepEqual(shard({ role: "skeptic" }), ["dispatched", ["evidence_missing"]]);
  assert.deepEqual(shard({ status: "unavailable" }), ["dispatched", ["evidence_unavailable"]]);
});

test("issues found at dispatch and in an attempt reach the batch as actual-phase issues, numbered in order", (t) => {
  const w = world(t);
  fs.appendFileSync(path.join(w.state, "dispatch-bugs.md"), "\nedited by hand\n");
  w.node("dispatch.mjs", ["--state", w.state]);
  const file = path.join(w.state, "attempts", `${AGENT}.json`);
  const attempt = JSON.parse(readText(file));
  const found = { k: null, file_id: null, agent_id: AGENT, count: 2 };
  attempt.issues = [{ ...found, code: "dimension_wide", dim: "bugs" }, { ...found, code: "agent_wide", dim: null }];
  fs.writeFileSync(file, JSON.stringify(attempt));
  const batch = baseBatch(batchArgs(w));
  assert.deepEqual(batch.issues, [
    { phase: "actual", dim: "bugs", k: 1, file_id: null, agent_id: null, count: null, code: "dispatch_edited", ordinal: 1 },
    { ...found, phase: "actual", dim: "bugs", code: "dimension_wide", ordinal: 2 },
    { ...found, phase: null, dim: null, code: "agent_wide", ordinal: 3 },
  ]);
});

test("dry-run stats: a missing or changed dry-run coverage-stats.json is recorded before the real finalization overwrites it", (t) => {
  const missing = world(t, { name: "missing" });
  fs.rmSync(path.join(missing.state, "coverage-stats.json"));
  finalize(missing);
  assert.ok(codes(runFacts(missing)).includes("dry_run_stats_missing"));

  const changed = world(t, { name: "changed" });
  const file = path.join(changed.state, "coverage-stats.json");
  const stats = JSON.parse(readText(file));
  stats.bugs.read += 1;
  fs.writeFileSync(file, JSON.stringify(stats));
  finalize(changed);
  assert.ok(codes(runFacts(changed)).includes("dry_run_stats_changed"));
  assert.equal(JSON.parse(readText(file)).bugs.read, stats.bugs.read - 1, "coverage-stats.json then holds the real finalization's numbers");
});

test("version_state: one file edited and one deleted of three → two uncertain rows with distinct codes and one confirmed", (t) => {
  const w = world(t);
  const scope = JSON.parse(readText(path.join(w.state, "scope.json")));
  fs.appendFileSync(path.join(w.repo, "src/a.js"), "// edited\n");
  fs.rmSync(path.join(w.repo, "src/b.js"));
  const files = readPlan(w.state).facts.files.filter((f) => f.path.startsWith("src/"));
  const got = versionCheck(w.repo, files, scope);
  assert.deepEqual(got["src/a.js"], { state: "uncertain", code: "version_changed" });
  assert.deepEqual(got["src/b.js"], { state: "uncertain", code: "version_missing" });
  assert.deepEqual(got["src/c.js"], { state: "confirmed", code: null });
});

// ---- outcomes --------------------------------------------------------------------------------------------------------------------------------------------

test("skipped ledger: a dimension without a ledger stages ledger_status skipped, preview skipped, and writes no ledger", (t) => {
  const w = world(t);
  const file = path.join(w.state, "scope.json");
  const scope = JSON.parse(readText(file));
  scope.dims.bugs.ledger = false;
  fs.writeFileSync(file, JSON.stringify(scope));
  const r = finalize(w);
  assert.equal(r.code, 0);
  assert.equal(fs.existsSync(w.ledgerFile), false);
  const facts = runFacts(w);
  assert.equal(facts.runs[0].ledger_status, "skipped");
  assert.equal(facts.runs[0].ledger_digest, null);
  assert.equal(facts.runs[0].preview_status, "skipped");
  const actual = facts.decisions.filter((d) => d.phase === "actual");
  assert.ok(actual.length > 0, "the actual decisions are kept when the ledger is off");
  assert.ok(actual.every((d) => d.exception_code === "ledger_off"));
});

test("failed write with a valid old ledger: exit 1 as before, old ledger kept, failed package staged, recovery journal holds both texts", (t) => {
  const w = world(t);
  const old = otherLedger(w);
  fs.writeFileSync(w.ledgerFile, old);
  const c = computeRecord(w.repo, w.state);
  const intended = serializeLedger(c.after);
  lockAudits(w);
  const r = finalize(w);
  assert.equal(r.code, 1);
  assert.match(r.out, /^verify: no preview to verify for evidence /, "no ledger line, as before; only the verification line");
  assert.match(r.err, /recover-ledger/);
  assert.equal(readText(w.ledgerFile), old);
  const facts = runFacts(w);
  assert.equal(facts.runs[0].ledger_status, "failed");
  assert.equal(facts.runs[0].ledger_digest, null);
  assert.equal(facts.runs[0].preview_status, "withheld");
  assert.equal(fs.existsSync(path.join(w.amHome, "coverage", "previews", `${w.e}.json`)), false, "no preview from a ledger that was not written");
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  assert.equal(rec.prior, old);
  assert.equal(rec.intended, intended);
  assert.equal((fs.statSync(recoveryDir(w.amHome, w.e)).mode & 0o777).toString(8), "700");
  assert.equal(journalStateOf(w.state).journal.stage, "settled");

  // Process restart: a rerun keeps exit 1 and stages nothing new. Cleanup then deletes the state; the recovery journal outside it survives.
  const again = finalize(w);
  assert.equal(again.code, 1);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: true });
  assert.ok(recoveryStateOf(w.amHome, w.e).journal, "the recovery journal outlives the state");
  const s = statusOf(w.amHome, w.e);
  assert.deepEqual(s.recovery, [w.e]);
});

test("recover-ledger: under the destination claim it writes the intended ledger, stages upgrade-<e>-1 and retires the journal; a second run finds nothing", (t) => {
  const w = world(t);
  lockAudits(w);
  assert.equal(finalize(w).code, 1);
  unlockAudits(w);
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  const r = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readText(w.ledgerFile), rec.intended);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`, `upgrade-${w.e}-1`]);
  assert.deepEqual(packageFacts(w, `upgrade-${w.e}-1`), {
    attempt: 1, attempt_digest: rec.attemptDigest, e: w.e, ledger_digest: digestOf(rec.intended), ledger_status: "written",
  });
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true });
  assert.equal(fs.readdirSync(path.join(w.amHome, "claims")).filter((n) => n.startsWith("dest-")).length, 0, "the recovery claim is released");

  // A delayed rerun of the original finalization cannot downgrade the recovery: it restages nothing and leaves the written ledger alone.
  finalize(w);
  assert.equal(readText(w.ledgerFile), rec.intended);
  const second = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /no recovery journal/);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`, `upgrade-${w.e}-1`]);
});

test("recover-ledger refusals keep the recovery journal and the ledger: conflicting bytes, another checkout, a removed worktree, a busy claim", (t) => {
  const w = world(t);
  lockAudits(w);
  finalize(w);
  unlockAudits(w);
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  const keep = () => assert.deepEqual(recoveryStateOf(w.amHome, w.e).journal, rec);

  // Conflicting bytes: another run's ledger landed meanwhile.
  const other = otherLedger(w);
  fs.writeFileSync(w.ledgerFile, other);
  let r = recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  assert.equal(r.ok, false);
  assert.match(r.message, /neither this run's prior nor its intended/);
  assert.equal(readText(w.ledgerFile), other);
  keep();
  fs.rmSync(w.ledgerFile);

  // Another checkout of the same files, and a removed worktree.
  const copy = path.join(w.root, "copy");
  fs.cpSync(w.repo, copy, { recursive: true });
  r = recoverLedger({ home: w.amHome, e: w.e, repo: copy, ppid: 101, readProc, startedAt: STARTED });
  assert.equal(r.ok, false);
  assert.match(r.message, /not the checkout/);
  r = recoverLedger({ home: w.amHome, e: w.e, repo: path.join(w.root, "gone"), ppid: 101, readProc, startedAt: STARTED });
  assert.deepEqual(r, { ok: false, message: "the checkout does not exist; the journal is kept" });
  keep();

  // The report of another run carrying this id is refused; a renamed report of this run still resolves.
  const run = JSON.parse(readText(w.json));
  fs.writeFileSync(w.json, `${JSON.stringify({ ...run, runId: "20261201T000000-0000000" }, null, 2)}\n`);
  r = recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  assert.equal(r.ok, false);
  assert.match(r.message, /no report in audits/);
  fs.rmSync(w.json);
  fs.writeFileSync(w.json.replace(/-audit\.json$/, "-audit-2.json"), `${JSON.stringify(run, null, 2)}\n`);

  // A live session holds the destination.
  const held = claimRecovery({ home: w.amHome, destination: w.repo, e: w.e, ppid: 300, readProc, startedAt: STARTED });
  assert.ok(held.ok);
  r = recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  assert.equal(r.ok, false);
  assert.match(r.message, /claimed by another session/);
  assert.equal(fs.existsSync(w.ledgerFile), false);
  keep();
  fs.rmSync(path.join(w.amHome, "claims"), { recursive: true });

  // Matching recovery: the renamed report resolves and the write goes through.
  r = recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  assert.equal(r.ok, true, r.message);
  assert.equal(readText(w.ledgerFile), rec.intended);
});

test("recover-ledger while audits/ still cannot be written: refused with the cause, the journal kept, and a retry after the fix succeeds", (t) => {
  const w = world(t);
  lockAudits(w);
  assert.equal(finalize(w).code, 1);
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  const recover = () => recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  const r = recover();
  assert.equal(r.ok, false);
  assert.match(r.message, /^the ledger was not written: .*EACCES.*; the journal is kept$/);
  const cli = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /^evidence: the ledger was not written: .*; the journal is kept\n$/, "one line, no stack trace");
  assert.equal(fs.existsSync(w.ledgerFile), false);
  assert.deepEqual(recoveryStateOf(w.amHome, w.e).journal, rec);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`], "no upgrade is staged");

  unlockAudits(w);
  const again = recover();
  assert.equal(again.ok, true, again.message);
  assert.equal(readText(w.ledgerFile), rec.intended);
});

test("recover-ledger: a recovery journal whose texts or facts no longer match its digests writes nothing, stages nothing and is kept", (t) => {
  const w = world(t);
  const old = otherLedger(w);
  fs.writeFileSync(w.ledgerFile, old);
  lockAudits(w);
  assert.equal(finalize(w).code, 1);
  unlockAudits(w);
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  const recover = (hooks) => recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED, hooks });
  // The last one is consistent in itself (text and digest changed together): only the attempt digest still tells.
  const damages = {
    intended: { intended: rec.intended.slice(0, -2) },
    prior: { prior: `${rec.prior} ` },
    "dispatch digest": { dispatchDigest: "0".repeat(64) },
    "intended with its digest": { intended: "{}\n", intendedDigest: digestOf("{}\n") },
  };
  for (const [what, damage] of Object.entries(damages)) {
    writeRecovery(w.amHome, w.e, { ...rec, ...damage });
    const damaged = recoveryStateOf(w.amHome, w.e).journal;
    const r = recover();
    assert.equal(r.ok, false, what);
    assert.match(r.message, /digests do not hold/, what);
    assert.equal(readText(w.ledgerFile), old, `${what}: the good ledger was replaced`);
    assert.deepEqual(recoveryStateOf(w.amHome, w.e).journal, damaged, `${what}: the journal is kept`);
    assert.deepEqual(pendingNames(w), [`run-${w.e}`], what);
  }
  writeRecovery(w.amHome, w.e, rec);
  // Whole journal, but the ledger on disk is not what was written: refused before anything is staged.
  const torn = recover({ afterLedger: () => fs.writeFileSync(w.ledgerFile, "{}\n") });
  assert.equal(torn.ok, false);
  assert.match(torn.message, /did not read back/);
  assert.deepEqual(recoveryStateOf(w.amHome, w.e).journal, rec);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  fs.writeFileSync(w.ledgerFile, old);
  assert.equal(recover().ok, true, "the undamaged journal recovers");
  assert.equal(readText(w.ledgerFile), rec.intended);
});

test("recover-ledger: an upgrade that cannot be staged keeps the journal with the ledger written, and the next run stages attempt 2", (t) => {
  const w = world(t);
  lockAudits(w);
  assert.equal(finalize(w).code, 1);
  unlockAudits(w);
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  const recover = () => recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  const pending = path.join(w.amHome, "coverage", "pending");
  fs.renameSync(pending, `${pending}-aside`);
  fs.writeFileSync(pending, "not a directory");
  const failed = recover();
  assert.equal(failed.ok, false);
  assert.match(failed.message, /the ledger is written but the upgrade was not staged .*run recover-ledger again$/);
  assert.equal(readText(w.ledgerFile), rec.intended);
  assert.deepEqual(recoveryStateOf(w.amHome, w.e).journal, { ...rec, upgrades: 1 }, "the journal stays, with the attempt counted");

  fs.rmSync(pending);
  fs.renameSync(`${pending}-aside`, pending);
  const again = recover();
  assert.equal(again.ok, true, again.message);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`, `upgrade-${w.e}-2`]);
  assert.equal(packageFacts(w, `upgrade-${w.e}-2`).attempt, 2);
  assert.equal(readText(w.ledgerFile), rec.intended);
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true });
});

test("recover-ledger: the ledger already holding the intended bytes is confirmed, not rewritten, and still upgrades", (t) => {
  const w = world(t);
  lockAudits(w);
  finalize(w);
  unlockAudits(w);
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  fs.writeFileSync(w.ledgerFile, rec.intended);
  const before = fs.statSync(w.ledgerFile).mtimeMs;
  const r = recoverLedger({ home: w.amHome, e: w.e, repo: w.repo, ppid: 101, readProc, startedAt: STARTED });
  assert.equal(r.ok, true, r.message);
  assert.equal(fs.statSync(w.ledgerFile).mtimeMs, before);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`, `upgrade-${w.e}-1`]);
});

test("failed preview: the ledger is written, the package says preview failed, exit 0, no snapshot", (t) => {
  const w = world(t);
  const c = computeRecord(w.repo, w.state);
  let calls = 0;
  const preview = () => {
    calls += 1;
    throw new Error("planner down\n  at a private place");
  };
  const r = direct(w, { preview });
  assert.equal(r.exit, 0);
  assert.equal(readText(w.ledgerFile), serializeLedger(c.after));
  const facts = runFacts(w);
  assert.equal(facts.runs[0].ledger_status, "written");
  assert.equal(facts.runs[0].preview_status, "failed");
  assert.ok(codes(facts).includes("preview_failed"));
  assert.equal(fs.existsSync(path.join(w.amHome, "coverage", "previews", `${w.e}.json`)), false);

  // The cause is told once per call, on a rerun too, and stays private: the state's journal and stderr hold it, nothing staged for the board does.
  const cause = "evidence: the next-plan preview could not be computed (planner down); it is not retried for this run";
  assert.deepEqual(r.warnings, [cause]);
  assert.deepEqual(direct(w, { preview }).warnings, [cause]);
  assert.equal(calls, 1, "a rerun never computes it again");
  assert.match(r.verify, /: the next-run preview could not be computed; the cause is in the "evidence:" line on stderr$/);
  const coverage = path.join(w.amHome, "coverage");
  const files = fs.readdirSync(coverage, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name));
  assert.ok(files.length > 0);
  for (const f of files) assert.ok(!fs.readFileSync(f, "utf8").includes("planner down"), f);
});

test("a preview that throws something other than an Error, or an empty message, still leaves one readable line", (t) => {
  for (const [thrown, said] of [["just text", "just text"], [new Error(""), "no message"], [undefined, "no message"]]) {
    const w = world(t);
    assert.deepEqual(direct(w, { preview: () => { throw thrown; } }).warnings, [
      `evidence: the next-plan preview could not be computed (${said}); it is not retried for this run`,
    ]);
  }
});

test("board stopped: the package waits in pending/, status reads it from the files, and cleanup is allowed", (t) => {
  const w = world(t);
  finalize(w);
  finalize(w);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  const r = recoverCli(w, ["status", w.e]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^pending  run-${w.e} staged `, "m"));
  const none = recoverCli(w, ["status", "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b"]);
  assert.equal(none.stdout, "nothing pending\n");
  assert.equal(recoverCli(w, []).status, 2);
  assert.equal(recoverCli(w, ["status", "not-a-uuid"]).status, 2);
});

test("status sweeps what crashed runs left and names a staging directory too young to remove", (t) => {
  const w = world(t);
  const pending = path.join(w.amHome, "coverage", "pending");
  const [old, young] = [".staging-old", ".staging-young"].map((n) => path.join(pending, n));
  for (const d of [old, young]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const past = new Date(Date.now() - 2 * 60 * 60_000);
  fs.utimesSync(old, past, past);
  const r = recoverCli(w, ["status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "stale-staging .staging-young\n");
  assert.deepEqual([old, young].map((d) => fs.existsSync(d)), [false, true]);
  assert.equal(recoverCli(w, ["status", w.e]).stdout, "nothing pending\n", "a query for one run names only that run");
});

test("conflicting UUID: other facts already pending under run-<e> → conflict, both kept, the state is unpublished and cleanup refuses", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("beforeStage") }), /crash at beforeStage/);
  const j = journalStateOf(w.state).journal;
  const forged = structuredClone(j.base);
  forged.runs[0].dirty = true;
  forged.runs[0].ledger_status = "written";
  forged.runs[0].preview_status = "withheld";
  stagePackage(w.amHome, { kind: "run", name: `run-${w.e}`, projectKey: j.projectKey, scope: j.scopePath, facts: forged });
  const theirs = readText(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json"));
  const r = finalize(w);
  assert.equal(r.code, 0, "the ledger was written; a staging conflict does not change the exit");
  assert.match(r.err, /evidence: not staged/);
  assert.equal(readText(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json")), theirs);
  assert.equal(journalStateOf(w.state).journal.stage, "recovery");
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: false, reason: "unpublished" });
  assert.ok(fs.existsSync(w.state), "step 7 never erases the last durable copy");
});

// ---- crashes and resume ----------------------------------------------------------------------------------------------------------------------------------

test("crash after the journal, before the ledger: the rerun writes the intended ledger once and publishes", (t) => {
  for (const at of ["afterJournal", "beforeLedger"]) {
    const w = world(t, { name: at });
    const expected = legacyLedger(w);
    assert.throws(() => finalize(w, { hooks: crash(at) }), new RegExp(`crash at ${at}`));
    assert.equal(fs.existsSync(w.ledgerFile), false, `${at}: nothing written yet`);
    assert.equal(journalStateOf(w.state).journal.stage, "intended");
    assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: false, reason: "unpublished" });
    const r = finalize(w);
    assert.equal(r.code, 0, at);
    assert.equal(readText(w.ledgerFile), expected);
    assert.equal(runFacts(w).runs[0].ledger_status, "written");
  }
});

test("crash after the ledger replacement: the rerun sees the intended bytes, skips the write and publishes from the frozen facts", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("afterLedger") }));
  const written = readText(w.ledgerFile);
  const mtime = fs.statSync(w.ledgerFile).mtimeMs;
  const journal = journalStateOf(w.state).journal;
  const r = finalize(w);
  assert.equal(r.code, 0);
  assert.equal(readText(w.ledgerFile), written);
  assert.equal(fs.statSync(w.ledgerFile).mtimeMs, mtime, "a written ledger is never rewritten");
  const facts = runFacts(w);
  assert.equal(facts.runs[0].ledger_status, "written");
  assert.equal(facts.runs[0].input_digest, journal.base.runs[0].input_digest, "facts frozen before the ledger");
  assert.equal(facts.runs[0].preview_status, "available");
});

test("crash after the ledger, then the checkout drifts: the preview is not reconstructed (stale) and a version gap is recorded", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("afterLedger") }));
  fs.appendFileSync(path.join(w.repo, "src/c.js"), "// edited after the ledger\n");
  const r = finalize(w);
  assert.equal(r.code, 0);
  const facts = runFacts(w);
  assert.equal(facts.runs[0].preview_status, "stale");
  assert.ok(codes(facts).includes("preview_withheld"));
  assert.equal(fs.existsSync(path.join(w.amHome, "coverage", "previews", `${w.e}.json`)), false);
});

test("checkout drift on retry: another ledger replaced ours before the write → conflict, exit 1, both kept, preview withheld", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("beforeLedger") }));
  const other = otherLedger(w);
  fs.writeFileSync(w.ledgerFile, other);
  const intended = journalStateOf(w.state).journal.intended;
  const r = finalize(w);
  assert.equal(r.code, 1);
  assert.match(r.err, /neither this run's prior nor its intended ledger/);
  assert.equal(readText(w.ledgerFile), other);
  assert.equal(journalStateOf(w.state).journal.intended, intended, "the journal keeps the intended ledger");
  const facts = runFacts(w);
  assert.equal(facts.runs[0].ledger_status, "conflict");
  assert.equal(facts.runs[0].preview_status, "withheld");
  // Both sides are preserved: the other ledger on disk, and ours in the recovery journal that outlives the state.
  const rec = recoveryStateOf(w.amHome, w.e).journal;
  assert.equal(rec.outcome, "conflict");
  assert.equal(rec.intended, intended);
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
  assert.match(recoverCli(w, ["status", w.e]).stdout, new RegExp(`^recovery ${w.e}: it can no longer be applied \\(audits/coverage\\.json has moved on\\)`, "m"));
  fs.rmSync(w.ledgerFile); // the prior state again: no ledger
  assert.match(recoverCli(w, ["status", w.e]).stdout, new RegExp(`^recovery ${w.e}: another ledger was on disk; run: `, "m"));
});

test("restart guard: an attempt that differs only in dispatch facts or only in a captured transcript is refused; journal and ledger untouched", (t) => {
  const cases = {
    dispatch: (w) => fs.appendFileSync(path.join(w.state, "dispatch-facts.json"), " "),
    transcript: (w) => {
      const dir = path.join(w.state, "attempts");
      const file = path.join(dir, fs.readdirSync(dir)[0]);
      const a = JSON.parse(readText(file));
      a.agent.output_tokens = (a.agent.output_tokens ?? 0) + 1;
      fs.writeFileSync(file, JSON.stringify(a));
    },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const w = world(t, { name: label });
    assert.throws(() => finalize(w, { hooks: crash("beforeLedger") }));
    const journal = readText(path.join(w.state, "publication.json"));
    mutate(w);
    const r = finalize(w);
    assert.equal(r.code, 1, label);
    assert.match(r.err, /refused to resume/, label);
    assert.ok(r.err.includes(`abandon --state ${w.state} --token "$TOKEN"`), `${label}: the refusal names the way out`);
    assert.equal(readText(path.join(w.state, "publication.json")), journal, label);
    assert.equal(fs.existsSync(w.ledgerFile), false, label);
    assert.deepEqual(pendingNames(w), [], label);

    // The way out: abandon keeps the unwritten ledger texts in the recovery journal, settles the journal and stages nothing.
    const out = recoverCli(w, ["abandon", "--state", w.state, "--token", w.token]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(journalStateOf(w.state).journal.stage, "settled");
    assert.equal(journalStateOf(w.state).journal.abandoned, true);
    const rec = recoveryStateOf(w.amHome, w.e).journal;
    assert.equal(rec.outcome, "abandoned");
    assert.equal(rec.intended, JSON.parse(journal).intended);
    assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: true }, label);
    const again = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readText(w.ledgerFile), rec.intended, `${label}: the kept ledger can still be written`);
    assert.deepEqual(pendingNames(w), [], `${label}: no upgrade for a run that was never staged`);
  }
});

/** Changes the dispatch facts so the restart guard refuses the resume (one of the two states `abandon` is for). */
const refuseResume = (w) => fs.appendFileSync(path.join(w.state, "dispatch-facts.json"), " ");

test("restart guard: the abandon command it prints single-quotes a state path a shell would expand or split", (t) => {
  const w = world(t, { name: "run $(touch INJECTED)" });
  assert.throws(() => finalize(w, { hooks: crash("beforeLedger") }));
  refuseResume(w);
  const r = finalize(w);
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(` abandon --state '${w.state}' --token "$TOKEN"`), r.err);
});

test("abandon: a run whose ledger is already written settles with no recovery journal; a settled or missing journal is refused", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("afterLedger") }));
  refuseResume(w);
  const claim = { state: w.state, home: w.amHome, token: w.token };
  assert.deepEqual(abandonPublication(claim), { ok: true, message: "publication abandoned; nothing staged" });
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true });
  assert.equal(abandonPublication(claim).ok, false);
  const r = finalize(w);
  assert.equal(r.code, 0, `a settled, abandoned journal reruns as a no-op: ${r.err}`);
  assert.deepEqual(pendingNames(w), []);
  assert.equal(abandonPublication({ ...claim, state: path.join(w.root, "nowhere") }).ok, false);
});

test("abandon: an unreadable state claim is reported as such, not as a claim this session does not hold", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("afterLedger") }));
  refuseResume(w);
  const claims = path.join(w.amHome, "claims");
  const file = fs.readdirSync(claims).find((n) => /^state-[0-9a-f]+\.json$/.test(n));
  fs.writeFileSync(path.join(claims, file), "{not json");
  const journal = readText(path.join(w.state, "publication.json"));
  const r = abandonPublication({ state: w.state, home: w.amHome, token: w.token });
  assert.equal(r.ok, false);
  assert.match(r.message, /could not check the state claim \(unreadable claim file/);
  assert.doesNotMatch(r.message, /does not hold/);
  assert.equal(readText(path.join(w.state, "publication.json")), journal);
});

test("abandon: a healthy resumable journal is refused and left byte for byte as it was", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("afterLedger") }));
  const journal = readText(path.join(w.state, "publication.json"));
  const r = abandonPublication({ state: w.state, home: w.amHome, token: w.token });
  assert.equal(r.ok, false);
  assert.match(r.message, /would resume|not refused/);
  assert.equal(readText(path.join(w.state, "publication.json")), journal);
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true });
  const cli = recoverCli(w, ["abandon", "--state", w.state, "--token", w.token]);
  assert.equal(cli.status, 1);
  assert.equal(readText(path.join(w.state, "publication.json")), journal);
  assert.equal(finalize(w).code, 0, "the healthy journal still resumes and settles");
});

/** Stops before staging, then breaks the frozen base the way no rerun can repair: every later stage fails with EVIDENCE_INVALID. */
function poisonBase(w) {
  assert.throws(() => finalize(w, { hooks: crash("beforeStage") }));
  const j = journalStateOf(w.state).journal;
  const base = structuredClone(j.base);
  base.runs[0].scope = "elsewhere";
  saveJournal(w.state, { ...j, base });
}

test("abandon: a publication whose staging fails the same way on every rerun settles, stages nothing and lets cleanup delete the state", (t) => {
  const w = world(t);
  poisonBase(w);
  for (let i = 0; i < 2; i++) {
    assert.match(finalize(w).err, /evidence: not staged/);
    const j = journalStateOf(w.state).journal;
    assert.equal(j.stage, "recovery");
    assert.equal(j.lastPublish.status, "failed");
    assert.match(j.lastPublish.error, /another scope/);
    assert.ok(!Number.isNaN(Date.parse(j.lastPublish.at)));
  }
  const r = recoverCli(w, ["abandon", "--state", w.state, "--token", w.token]);
  assert.equal(r.status, 0, r.stderr);
  const j = journalStateOf(w.state).journal;
  assert.equal(j.stage, "settled");
  assert.equal(j.abandoned, true);
  assert.deepEqual(pendingNames(w), []);
  const cleanup = spawnSync(process.execPath, [path.join(SKILL, "state-owner.mjs"), "cleanup", "--state", w.state, "--token", w.token], { cwd: w.root, env: w.env, encoding: "utf8" });
  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.equal(fs.existsSync(w.state), false);
});

test("abandon: a staging conflict is a way in too, and the settled journal of a good run records its staging", (t) => {
  const w = world(t);
  assert.equal(finalize(w).code, 0);
  assert.equal(journalStateOf(w.state).journal.lastPublish.status, "staged");
  assert.equal(journalStateOf(w.state).journal.lastPublish.error, null);
  const j = journalStateOf(w.state).journal;
  saveJournal(w.state, { ...j, stage: "recovery", lastPublish: { ...j.lastPublish, status: "conflict", error: "other facts" } });
  assert.equal(abandonPublication({ state: w.state, home: w.amHome, token: w.token }).ok, true);
});

test("abandon: a recovery journal that does not say why staging stopped is refused, naming the record.mjs re-run that records it", (t) => {
  const w = world(t);
  poisonBase(w);
  finalize(w);
  const { lastPublish, ...before } = journalStateOf(w.state).journal;
  assert.ok(lastPublish);
  saveJournal(w.state, before);
  const journal = readText(path.join(w.state, "publication.json"));
  const r = abandonPublication({ state: w.state, home: w.amHome, token: w.token });
  assert.equal(r.ok, false);
  assert.match(r.message, /re-run record\.mjs once/);
  assert.equal(readText(path.join(w.state, "publication.json")), journal);
});

test("abandon: a run already staged, waiting only for its recovery journal, is refused, also after a later staging failure; a rerun then settles it", (t) => {
  const w = world(t);
  const coverage = path.join(w.amHome, "coverage");
  lockAudits(w);
  fs.mkdirSync(coverage, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(coverage, "recovery"), "not a directory");
  finalize(w);
  const claim = { state: w.state, home: w.amHome, token: w.token };
  const refused = () => {
    assert.equal(journalStateOf(w.state).journal.lastPublish.status, "staged");
    const r = abandonPublication(claim);
    assert.equal(r.ok, false);
    assert.match(r.message, /already staged/);
    assert.equal(journalStateOf(w.state).journal.stage, "recovery");
  };
  refused();
  // The ingester applied the package, then pending/ became unusable: the run is still stored, so the staging it had stands.
  fs.rmSync(path.join(coverage, "pending"), { recursive: true });
  fs.writeFileSync(path.join(coverage, "pending"), "not a directory");
  finalize(w);
  refused();
  fs.rmSync(path.join(coverage, "recovery"));
  finalize(w);
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
  assert.equal(recoveryStateOf(w.amHome, w.e).journal.outcome, "failed", "recover-ledger still stages the upgrade the stored run needs");
});

test("abandon: needs the state claim — no token, a wrong token or a released claim refuses and changes nothing", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("beforeLedger") }));
  refuseResume(w);
  const journal = readText(path.join(w.state, "publication.json"));
  for (const token of [undefined, "", "0".repeat(32)]) {
    const r = abandonPublication({ state: w.state, home: w.amHome, token });
    assert.equal(r.ok, false, `token ${JSON.stringify(token)}`);
    assert.match(r.message, /claim/);
  }
  assert.equal(recoverCli(w, ["abandon", "--state", w.state]).status, 2, "the CLI requires --token");
  assert.equal(recoverCli(w, ["abandon", "--state", w.state, "--token", "0".repeat(32)]).status, 1);
  assert.equal(readText(path.join(w.state, "publication.json")), journal);
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true });
  // A state nobody claimed (the claim was released) is refused even with the right-looking token.
  assert.equal(releaseRun({ home: w.amHome, state: w.state, token: w.token }).ok, true);
  assert.equal(abandonPublication({ state: w.state, home: w.amHome, token: w.token }).ok, false);
  assert.equal(readText(path.join(w.state, "publication.json")), journal);
});

test("abandon after a failed ledger whose recovery journal is written: the outcome becomes abandoned and recover-ledger stages no upgrade", (t) => {
  const w = world(t);
  lockAudits(w);
  assert.throws(() => finalize(w, { hooks: crash("beforeStage") }));
  assert.equal(recoveryStateOf(w.amHome, w.e).journal.outcome, "failed");
  assert.equal(journalStateOf(w.state).journal.recovery, "written");
  refuseResume(w);
  const r = recoverCli(w, ["abandon", "--state", w.state, "--token", w.token]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(recoveryStateOf(w.amHome, w.e).journal.outcome, "abandoned");
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
  assert.deepEqual(pendingNames(w), []);
  unlockAudits(w);
  const again = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readText(w.ledgerFile), journalStateOf(w.state).journal.intended);
  assert.deepEqual(pendingNames(w), [], "no upgrade for a run that was never staged");
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true }, "the recovery journal is retired");
});

test("interrupted after staging, before the journal settles: the restage is unchanged while pending, staged once ingested; one package each time", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("afterStage") }));
  assert.equal(journalStateOf(w.state).journal.stage, "previewed");
  const facts = readText(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json"));
  const j = journalStateOf(w.state).journal;
  assert.equal(publishEvidence({ state: w.state, home: w.amHome, journal: j }).status, "unchanged");
  // The ingester applied it and removed the package; the same facts are staged again and the ingester applies them as an identical no-op.
  fs.rmSync(path.join(w.amHome, "coverage", "pending", `run-${w.e}`), { recursive: true });
  const r = direct(w);
  assert.equal(r.exit, 0);
  assert.equal(r.publication.status, "staged");
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  assert.equal(readText(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json")), facts);
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
});

test("failed staging: the ledger is written, the journal moves to recovery, cleanup refuses; a rerun restages and settles", (t) => {
  const w = world(t);
  const pending = path.join(w.amHome, "coverage", "pending");
  fs.mkdirSync(path.dirname(pending), { recursive: true, mode: 0o700 });
  fs.writeFileSync(pending, "not a directory");
  const r = finalize(w);
  assert.equal(r.code, 0);
  assert.match(r.err, /evidence: not staged/);
  assert.equal(journalStateOf(w.state).journal.stage, "recovery");
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: false, reason: "unpublished" });
  fs.rmSync(pending);
  const ledger = readText(w.ledgerFile);
  assert.equal(finalize(w).code, 0);
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
  assert.equal(readText(w.ledgerFile), ledger);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
});

test("staging alone never touches the ledger", (t) => {
  const w = world(t);
  assert.throws(() => finalize(w, { hooks: crash("beforeStage") }));
  const ledger = readText(w.ledgerFile);
  const mtime = fs.statSync(w.ledgerFile).mtimeMs;
  assert.equal(publishEvidence({ state: w.state, home: w.amHome, journal: journalStateOf(w.state).journal }).status, "staged");
  assert.equal(readText(w.ledgerFile), ledger);
  assert.equal(fs.statSync(w.ledgerFile).mtimeMs, mtime);
});

test("upgradeProblem: exactly { e, attempt, attempt_digest, ledger_status, ledger_digest } matching the package name; a digest only with written", () => {
  const e = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
  const ok = { e, attempt: 1, attempt_digest: "a".repeat(64), ledger_status: "written", ledger_digest: "b".repeat(64) };
  assert.equal(upgradeProblem(ok, { e, attempt: 1 }), null);
  assert.equal(upgradeProblem({ ...ok, ledger_status: "failed", ledger_digest: null }, { e, attempt: 1 }), null);
  for (const bad of [
    { ...ok, attempt: 2 }, { ...ok, e: "11111111-1111-4111-8111-111111111111" }, { ...ok, extra: 1 }, { ...ok, attempt_digest: "x" },
    { ...ok, ledger_status: "done" }, { ...ok, ledger_digest: null }, { ...ok, ledger_status: "failed" },
  ]) assert.notEqual(upgradeProblem(bad, { e, attempt: 1 }), null, JSON.stringify(bad));
});

// ---- fix round 1 ------------------------------------------------------------------------------------------------------------------------------------------

test("a recovery journal that cannot be written keeps the publication unsettled; a rerun writes it and only then settles", (t) => {
  const w = world(t);
  const intended = legacyLedger(w);
  lockAudits(w);
  fs.mkdirSync(path.join(w.amHome, "coverage"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(w.amHome, "coverage", "recovery"), "not a directory");
  const r = finalize(w);
  assert.equal(r.code, 1);
  assert.match(r.err, /recovery journal was not written/);
  assert.equal(journalStateOf(w.state).journal.stage, "recovery");
  assert.equal(journalStateOf(w.state).journal.recovery, "missing");
  assert.deepEqual(pendingNames(w), [`run-${w.e}`], "the run package is staged all the same");
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: false, reason: "unpublished" });
  assert.equal(journalStateOf(w.state).journal.intended, intended, "the state keeps the only copy");

  fs.rmSync(path.join(w.amHome, "coverage", "recovery"));
  const again = finalize(w);
  assert.equal(again.code, 1, "the ledger write still failed: the exit is unchanged");
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
  assert.equal(recoveryStateOf(w.amHome, w.e).journal.intended, intended);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: true });
});

test("recover-ledger CLI with AM_HOME unset uses ~/.audit-manager (HOME is a tmpdir here) and finishes the write", (t) => {
  const w = world(t);
  assert.equal(w.amHome, path.join(w.home, ".audit-manager"), "fixture: the world's AM_HOME is the default under HOME");
  lockAudits(w);
  assert.equal(finalize(w).code, 1);
  unlockAudits(w);
  const env = { ...w.env };
  delete env.AM_HOME;
  const r = spawnSync(process.execPath, [path.join(SKILL, "evidence.mjs"), "recover-ledger", w.e, "--repo", w.repo], { cwd: w.root, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ledger written; upgrade-/);
  assert.equal(readText(w.ledgerFile), journalStateOf(w.state).journal.intended);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`, `upgrade-${w.e}-1`]);
  const status = spawnSync(process.execPath, [path.join(SKILL, "evidence.mjs"), "status"], { cwd: w.root, env, encoding: "utf8" });
  assert.match(status.stdout, new RegExp(`^pending  upgrade-${w.e}-1 `, "m"));
});

test("a resumed preview plans from the journal's frozen intended ledger and equals the crash-free run's preview", (t) => {
  const w = world(t);
  const backup = path.join(w.root, "state-backup");
  fs.cpSync(w.state, backup, { recursive: true });
  assert.equal(finalize(w, { now: NOW }).code, 0);
  const clean = readText(previewFile(w));
  assert.ok(clean, "fixture: the crash-free run wrote a preview");

  fs.rmSync(w.state, { recursive: true });
  fs.cpSync(backup, w.state, { recursive: true });
  fs.rmSync(w.ledgerFile);
  fs.rmSync(path.join(w.amHome, "coverage"), { recursive: true });
  assert.throws(() => finalize(w, { now: NOW, hooks: crash("afterLedger") }));
  assert.equal(finalize(w, { now: NOW }).code, 0);
  assert.equal(readText(previewFile(w)), clean);

  // The planner is handed the frozen ledger even when the caller's own `after` is something else entirely.
  fs.rmSync(w.state, { recursive: true });
  fs.cpSync(backup, w.state, { recursive: true });
  fs.rmSync(w.ledgerFile);
  fs.rmSync(path.join(w.amHome, "coverage"), { recursive: true });
  assert.throws(() => finalize(w, { now: NOW, hooks: crash("afterLedger") }));
  let seen = null;
  const c = computeRecord(w.repo, w.state);
  const spy = (ledger) => {
    seen = ledger;
    return previewFor({ repoRoot: w.repo, state: w.state, scope: c.scope, after: ledger, now: NOW });
  };
  direct(w, { after: { schema: 1, entries: {} }, preview: spy });
  assert.equal(stableJson(seen), stableJson(JSON.parse(journalStateOf(w.state).journal.intended)));
});

test("a preview row naming a file the preview does not list is dropped with preview_row_unmapped, never attached by number", (t) => {
  const w = world(t);
  const c = computeRecord(w.repo, w.state);
  fs.writeFileSync(w.ledgerFile, serializeLedger(c.after));
  const versions = versionCheck(w.repo, readPlan(w.state).facts.files, c.scope);
  const base = baseBatch({ ...c, state: w.state, repoRoot: w.repo, dryRunStats: c.stats, versions });
  const preview = previewFor({ repoRoot: w.repo, state: w.state, scope: c.scope, after: c.after, now: NOW });
  const table = ["decisions", "shards", "assignments"].find((k) => preview[k].some((row) => Number.isInteger(row.file_id)));
  assert.ok(table, `fixture: the preview has a file-keyed row (${preview.status})`);
  // Prefer an id this run's own files use but the preview does not list: attaching it by number would land the row on another path.
  const foreign = base.files.find((f) => !preview.files.some((p) => p.file_id === f.file_id))?.file_id ?? 999;
  const rogue = { ...preview[table].find((row) => Number.isInteger(row.file_id)), file_id: foreign };
  const batch = withOutcome(base, { ledgerStatus: "written", ledgerDigest: "0".repeat(64), preview: { ...preview, [table]: [...preview[table], rogue] } });
  const next = batch[table].filter((d) => d.phase === "next");
  assert.equal(next.length, preview[table].length, "the rogue row is dropped");
  const paths = new Map(batch.files.map((f) => [f.file_id, f.path]));
  const listed = new Map(preview.files.map((f) => [f.file_id, f.path]));
  for (const [i, d] of next.entries()) assert.equal(paths.get(d.file_id), listed.get(preview[table][i].file_id), "every kept row keeps its path");
  assert.equal(batch.issues.filter((i) => i.code === "preview_row_unmapped").length, 1);
  assert.equal(batch.issues.find((i) => i.code === "preview_row_unmapped").dim, rogue.dim ?? null);
  assert.doesNotThrow(() => validateBatch(batch));
});

test("an unavailable preview adds each of its reasons as a next-phase issue and no rows", (t) => {
  const w = world(t);
  const base = baseBatch(batchArgs(w));
  const preview = { status: "unavailable", reasons: [{ code: "ledger_mismatch", dim: null }, { code: "dimension_missing", dim: "bugs" }, { code: "head_changed" }] };
  const batch = withOutcome(base, { ledgerStatus: "written", ledgerDigest: "0".repeat(64), preview });
  assert.deepEqual([batch.runs[0].preview_status, batch.runs[0].next_inputs], ["unavailable", null]);
  assert.deepEqual(batch.issues.slice(base.issues.length).map(({ code, phase, dim, ordinal }) => [code, phase, dim, ordinal - base.issues.length]), [
    ["ledger_mismatch", "next", null, 1], ["dimension_missing", "next", "bugs", 2], ["head_changed", "next", null, 3],
  ]);
  for (const table of ["files", "dimensions", "decisions", "shards", "assignments"]) assert.deepEqual(batch[table], base[table], table);
  assert.doesNotThrow(() => validateBatch(batch));
});

test("a preview naming an absolute location is withheld: no snapshot, preview failed; publishEvidence refuses such a snapshot", (t) => {
  const w = world(t);
  const c = computeRecord(w.repo, w.state);
  fs.writeFileSync(w.ledgerFile, serializeLedger(c.after));
  const real = previewFor({ repoRoot: w.repo, state: w.state, scope: c.scope, after: c.after, now: NOW });
  fs.rmSync(w.ledgerFile);
  const evil = { ...real, files: [...real.files, { file_id: 999, path: path.join(w.repo, "src/a.js") }] };
  const r = direct(w, { preview: () => evil });
  assert.equal(r.exit, 0);
  const said = ["evidence: the next-plan preview named an absolute location; it was withheld"];
  assert.deepEqual(r.warnings, said);
  assert.deepEqual(direct(w, { preview: () => evil }).warnings, said, "a rerun says it again");
  assert.match(r.verify, /: the next-run preview was withheld because it named an absolute location$/);
  assert.equal(fs.existsSync(previewFile(w)), false);
  assert.equal(fs.existsSync(path.join(w.state, "preview.json")), false);
  const facts = runFacts(w);
  assert.equal(facts.runs[0].preview_status, "failed");
  assert.ok(codes(facts).includes("preview_failed"));

  const forged = { ...journalStateOf(w.state).journal, preview: evil };
  const out = publishEvidence({ state: w.state, home: w.amHome, journal: forged });
  assert.equal(out.status, "failed");
  assert.equal(fs.existsSync(previewFile(w)), false);
});

// ---- linkRound: an /improve round's link to the evidence of the audit it used (spec §3.3 step 5, §3.4 rounds) ----

const LOOP = "20261204T090000-docs-abc1234";
const E_LINK = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
const REPO_LINK = "/repos/demo";
const link = (over = {}) => ({ repo: REPO_LINK, scope: ".", e: E_LINK, loopId: LOOP, n: 1, reused: false, final: false, sessionId: "sess-audit", ...over });
const linkHome = (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-link-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
const readFacts = (home, name) => JSON.parse(fs.readFileSync(path.join(home, "coverage", "pending", name, "facts.json"), "utf8"));

test("linkRound stages round-<loopId>-<n> with the loop id, round, evidence id, reused, final and session, and nothing else", (t) => {
  const home = linkHome(t);
  assert.equal(linkRound({ home, ...link() }), undefined);
  const { pending } = listPackages(home);
  assert.deepEqual(pending.map((p) => [p.name, p.kind]), [[`round-${LOOP}-1`, "round"]]);
  assert.deepEqual(readFacts(home, `round-${LOOP}-1`), { loop_id: LOOP, n: 1, e: E_LINK, reused: false, final: false, session_id: "sess-audit" });
  const manifest = JSON.parse(fs.readFileSync(path.join(home, "coverage", "pending", `round-${LOOP}-1`, "manifest.json"), "utf8"));
  assert.equal(manifest.projectKey, projectKey(REPO_LINK, "."));
  assert.doesNotMatch(JSON.stringify(manifest) + JSON.stringify(readFacts(home, `round-${LOOP}-1`)), /\/repos\/demo/, "no path reaches the package");
});

test("a missing session id is stored as null; reused and final round trip", (t) => {
  const home = linkHome(t);
  linkRound({ home, ...link({ n: 4, reused: true, final: true, sessionId: undefined }) });
  assert.deepEqual(readFacts(home, `round-${LOOP}-4`), { loop_id: LOOP, n: 4, e: E_LINK, reused: true, final: true, session_id: null });
});

test("one report reused by a later round: two round packages, one evidence id, and no run package", (t) => {
  const home = linkHome(t);
  linkRound({ home, ...link({ n: 1 }) });
  linkRound({ home, ...link({ n: 2, reused: true, sessionId: null }) });
  const { pending } = listPackages(home);
  assert.deepEqual(pending.map((p) => p.name).sort(), [`round-${LOOP}-1`, `round-${LOOP}-2`]);
  assert.deepEqual(new Set(pending.map((p) => readFacts(home, p.name).e)), new Set([E_LINK]));
});

test("an identical restage is a no-op; other facts under a pending name throw EVIDENCE_CONFLICT and keep the first", (t) => {
  const home = linkHome(t);
  linkRound({ home, ...link() });
  const before = fs.readFileSync(path.join(home, "coverage", "pending", `round-${LOOP}-1`, "manifest.json"), "utf8");
  linkRound({ home, ...link() });
  assert.equal(fs.readFileSync(path.join(home, "coverage", "pending", `round-${LOOP}-1`, "manifest.json"), "utf8"), before);
  assert.throws(() => linkRound({ home, ...link({ sessionId: "other" }) }), (e) => e instanceof EvidenceError && e.code === "EVIDENCE_CONFLICT");
  assert.equal(readFacts(home, `round-${LOOP}-1`).session_id, "sess-audit");
});

test("linkRound refuses what the contract refuses: a non-UUID evidence id, a bad loop id, a round below 1, a non-boolean flag, a path as session id", (t) => {
  const home = linkHome(t);
  for (const bad of [{ e: "not-a-uuid" }, { loopId: "../x" }, { n: 0 }, { n: 1.5 }, { reused: "no" }, { final: 1 }, { sessionId: "/Users/me/.claude/s.jsonl" }, { repo: "relative/repo" }]) {
    assert.throws(() => linkRound({ home, ...link(bad) }), EvidenceError, JSON.stringify(bad));
  }
  assert.deepEqual(listPackages(home).pending, []);
});

test("parsePackageName reads round names and roundProblem names what is wrong with facts", () => {
  assert.deepEqual(parsePackageName("round", `round-${LOOP}-12`), { loopId: LOOP, n: 12 });
  assert.equal(parsePackageName("round", `round-${LOOP}-0`), null);
  assert.equal(parsePackageName("round", `round-${LOOP}`), null);
  const good = { loop_id: LOOP, n: 1, e: E_LINK, reused: false, final: false, session_id: null };
  const name = { loopId: LOOP, n: 1 };
  assert.equal(roundProblem(good, name), null);
  assert.match(roundProblem({ ...good, n: 2 }, name), /name/);
  assert.match(roundProblem({ ...good, extra: 1 }, name), /keys/);
  assert.match(roundProblem({ ...good, e: "x" }, name), /e /);
  assert.match(roundProblem({ ...good, reused: null }, name), /reused/);
  assert.match(roundProblem({ ...good, session_id: 5 }, name), /session_id/);
  assert.match(roundProblem(null, name), /object/);
});

test("--no-trace: a run with no trace.txt in its state is still captured and published like any other deep run", (t) => {
  const w = world(t);
  assert.equal(fs.existsSync(path.join(w.state, "trace.txt")), false, "fixture: --no-trace leaves no trace file");
  const r = finalize(w);
  assert.equal(r.code, 0);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  assert.equal(runFacts(w).runs[0].ledger_status, "written");
  assert.match(fs.readFileSync(path.join(SKILL, "SKILL.md"), "utf8"), /--no-trace`[^)]*evidence capture[^)]*unchanged/);
});

test("verificationLine: the exact command with the absolute skill directory, quoted so a space (or a quote or dollar) in it works", () => {
  const e = "123e4567-e89b-42d3-a456-426614174000";
  const ok = { e, settled: true, preview: { status: "available", plan: {}, next_inputs: "abc" }, previewStatus: null };
  assert.equal(verificationLine({ ...ok, skillDir: "/opt/my tools/audit" }), `verify: node '/opt/my tools/audit/verify-preview.mjs' . --evidence ${e}`);
  assert.equal(verificationLine({ ...ok, skillDir: '/o/a"b$c' }), `verify: node '/o/a"b$c/verify-preview.mjs' . --evidence ${e}`);
  assert.equal(verificationLine(ok), `verify: node ${path.join(fs.realpathSync(SKILL), "verify-preview.mjs")} . --evidence ${e}`, "default: the installed skill's real directory");
});

test("verificationLine: an abandoned publication with no preview says so, not that the ledger was not written", () => {
  const e = "11111111-1111-4111-8111-111111111111";
  const line = verificationLine({ e, settled: true, preview: null, previewStatus: null, abandoned: true });
  assert.match(line, /abandoned/);
  assert.doesNotMatch(line, /ledger was not written/);
});

test("an unreadable publication journal is never overwritten by a rerun, and statusOf rethrows a directory it cannot read", (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.state, "publication.json"), "{ truncated");
  const r = direct(w);
  assert.equal(r.exit, 1);
  assert.match(r.error, /cannot be read/);
  assert.equal(readText(path.join(w.state, "publication.json")), "{ truncated", "the damaged journal is kept as it was");
  assert.equal(fs.existsSync(w.ledgerFile), false, "no ledger was written");
  fs.mkdirSync(path.join(w.amHome, "coverage"), { recursive: true });
  fs.writeFileSync(path.join(w.amHome, "coverage", "recovery"), "not a directory");
  assert.throws(() => statusOf(w.amHome), (err) => err.code === "ENOTDIR");
});

/** A damaged recovery journal, by how it got that way; each `put` gets the journal's path. */
const DAMAGED = {
  "an empty file": (file) => fs.writeFileSync(file, ""),
  "cut-off JSON": (file) => fs.writeFileSync(file, readText(file).slice(0, 40)),
  "another version": (file) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(readText(file)), version: 2 })),
};
const recoveryFile = (w) => path.join(recoveryDir(w.amHome, w.e), "journal.json");

test("both journal readers tell a missing journal from a damaged one", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ev-readers-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const e = "123e4567-e89b-42d3-a456-426614174000";
  const readers = {
    journalStateOf: { dir: path.join(home, "state"), name: JOURNAL_FILE, read: (dir) => journalStateOf(dir), good: { version: 1, stage: "ledger" } },
    recoveryStateOf: { dir: recoveryDir(home, e), name: "journal.json", read: () => recoveryStateOf(home, e), good: { version: 1, e, intended: "{}" } },
  };
  for (const [reader, { dir, name, read, good }] of Object.entries(readers)) {
    const file = path.join(dir, name);
    const cases = [
      ["missing folder", () => fs.rmSync(dir, { recursive: true }), { absent: true }],
      ["missing file", () => {}, { absent: true }],
      ["empty file", () => fs.writeFileSync(file, ""), { unreadable: true }],
      ["cut-off JSON", () => fs.writeFileSync(file, JSON.stringify(good).slice(0, 12)), { unreadable: true }],
      ["JSON null", () => fs.writeFileSync(file, "null"), { unreadable: true }],
      ["another version", () => fs.writeFileSync(file, JSON.stringify({ ...good, version: 2 })), { unreadable: true }],
      ["a folder in place of the file", () => fs.mkdirSync(file), { unreadable: true }],
      ["a link in place of the file", () => { fs.writeFileSync(path.join(home, "real"), JSON.stringify(good)); fs.symlinkSync(path.join(home, "real"), file); }, { unreadable: true }],
      ["a valid journal", () => fs.writeFileSync(file, JSON.stringify(good)), { journal: good }],
    ];
    for (const [label, put, expected] of cases) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      put();
      assert.deepEqual(read(dir), expected, `${reader}: ${label}`);
    }
  }
  fs.writeFileSync(path.join(recoveryDir(home, e), "journal.json"), JSON.stringify({ version: 1, e: "another run" }));
  assert.deepEqual(recoveryStateOf(home, e), { unreadable: true }, "another evidence id");
});

test("recoveryStateOf refuses a linked coverage/, coverage/recovery/ or run folder", (t) => {
  for (const linked of ["coverage", "recovery", "run"]) {
    const w = world(t, { name: linked });
    const at = { coverage: path.join(w.amHome, "coverage"), recovery: path.join(w.amHome, "coverage", "recovery"), run: recoveryDir(w.amHome, w.e) }[linked];
    const file = recoveryFile(w);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, e: w.e, intended: "{}" }));
    assert.ok(recoveryStateOf(w.amHome, w.e).journal, `fixture: ${linked}`);
    const real = path.join(w.root, "elsewhere");
    fs.renameSync(at, real);
    fs.symlinkSync(real, at);
    assert.deepEqual(recoveryStateOf(w.amHome, w.e), { unreadable: true }, linked);
  }
});

test("a damaged recovery journal: recover-ledger and status say it cannot be read, name its folder and suggest no recovery", (t) => {
  for (const [label, damage] of Object.entries(DAMAGED)) {
    const w = world(t, { name: label.replace(/\W+/g, "-") });
    lockAudits(w);
    finalize(w);
    unlockAudits(w);
    damage(recoveryFile(w));
    const damaged = readText(recoveryFile(w));
    const folder = recoveryDir(w.amHome, w.e);
    const r = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
    assert.equal(r.status, 1, label);
    assert.equal(r.stderr, `evidence: the recovery journal for ${w.e} exists but cannot be read (damaged, linked or another version); it is kept: ${folder}\n`, label);
    const s = recoverCli(w, ["status", w.e]);
    assert.equal(s.status, 0, s.stderr);
    assert.match(s.stdout, new RegExp(`^recovery ${w.e}: its journal exists but cannot be read; look in ${folder}$`, "m"), label);
    assert.doesNotMatch(s.stdout, /recover-ledger/, label);
    assert.equal(readText(recoveryFile(w)), damaged, `${label}: kept as it was`);
  }
});

test("status: a recovery journal that can no longer be applied says why and when it goes, and suggests no recovery", (t) => {
  const causes = {
    "its checkout is gone": (w) => fs.rmSync(w.repo, { recursive: true }),
    "no report carries this run": (w) => fs.rmSync(w.json),
    "audits/coverage.json has moved on": (w) => fs.writeFileSync(w.ledgerFile, otherLedger(w)),
  };
  for (const [cause, spoil] of Object.entries(causes)) {
    const w = world(t, { name: cause.replace(/\W+/g, "-") });
    lockAudits(w);
    finalize(w);
    unlockAudits(w);
    assert.match(recoverCli(w, ["status", w.e]).stdout, /the ledger write failed; run: .*recover-ledger/, `fixture: ${cause}`);
    spoil(w);
    const s = recoverCli(w, ["status", w.e]);
    assert.equal(s.status, 0, s.stderr);
    assert.match(s.stdout, new RegExp(`^recovery ${w.e}: it can no longer be applied \\(${cause}\\); it is removed 30 days after it was written$`, "m"));
    assert.doesNotMatch(s.stdout, /recover-ledger/, cause);
    assert.ok(recoveryStateOf(w.amHome, w.e).journal, `${cause}: kept for now`);
  }
});

/** A run whose ledger write failed with its recovery journal written, stopped before staging, whose resume is refused: `abandon` may settle it. */
function abandonable(t, name) {
  const w = world(t, { name });
  lockAudits(w);
  assert.throws(() => finalize(w, { hooks: crash("beforeStage") }));
  unlockAudits(w);
  assert.equal(journalStateOf(w.state).journal.recovery, "written");
  refuseResume(w);
  return w;
}

test("abandon rebuilds a damaged recovery journal", (t) => {
  for (const [label, damage] of Object.entries({ ...DAMAGED, "a missing file": (file) => fs.rmSync(path.dirname(file), { recursive: true }) })) {
    const w = abandonable(t, label.replace(/\W+/g, "-"));
    damage(recoveryFile(w));
    const r = abandonPublication({ state: w.state, home: w.amHome, token: w.token });
    assert.equal(r.ok, true, `${label}: ${r.message}`);
    assert.match(r.message, /the ledger texts are kept: /, label);
    const j = journalStateOf(w.state).journal;
    const rec = recoveryStateOf(w.amHome, w.e).journal;
    assert.ok(rec, `${label}: the journal reads`);
    assert.equal(rec.outcome, "abandoned", label);
    assert.deepEqual([rec.prior, rec.intended], [j.prior, j.intended], label);
    assert.deepEqual([j.stage, j.recovery], ["settled", "written"], label);
    assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: true }, label);
    const again = recoverCli(w, ["recover-ledger", w.e, "--repo", w.repo]);
    assert.equal(again.status, 0, `${label}: ${again.stderr}`);
    assert.equal(readText(w.ledgerFile), j.intended, `${label}: the kept ledger can still be written`);
  }
});

test("abandon with no recovery journal and the intended ledger on disk writes none: there is nothing left to recover", (t) => {
  const w = abandonable(t, "recovered");
  fs.rmSync(recoveryDir(w.amHome, w.e), { recursive: true });
  fs.writeFileSync(w.ledgerFile, journalStateOf(w.state).journal.intended);
  assert.deepEqual(abandonPublication({ state: w.state, home: w.amHome, token: w.token }), { ok: true, message: "publication abandoned; nothing staged" });
  assert.deepEqual(recoveryStateOf(w.amHome, w.e), { absent: true });
  const j = journalStateOf(w.state).journal;
  assert.deepEqual([j.stage, j.recovery], ["settled", null]);
});

test("abandon keeps the state while a linked recovery folder stops the rebuild", (t) => {
  const w = abandonable(t, "linked");
  const real = path.join(w.root, "elsewhere");
  fs.renameSync(recoveryDir(w.amHome, w.e), real);
  fs.symlinkSync(real, recoveryDir(w.amHome, w.e));
  const before = readText(path.join(real, "journal.json"));
  const r = abandonPublication({ state: w.state, home: w.amHome, token: w.token });
  assert.equal(r.ok, false);
  assert.match(r.message, /^the recovery journal was not written \(.*\); the state is kept$/);
  assert.notEqual(journalStateOf(w.state).journal.stage, "settled");
  assert.equal(readText(path.join(real, "journal.json")), before);
  assert.deepEqual(cleanupState({ home: w.amHome, state: w.state, token: w.token }), { ok: false, reason: "unpublished" });
});

test("verificationLine: no usable preview prints the evidence id and the reason, never a command", () => {
  const e = "123e4567-e89b-42d3-a456-426614174000";
  const cases = [
    [{ settled: true, preview: null, previewStatus: "withheld" }, /^verify: no preview to verify for evidence \S+: the ledger was not written/],
    [{ settled: true, preview: null, previewStatus: "stale" }, /: the checkout changed between/],
    [{ settled: true, preview: null, previewStatus: "failed", previewFailure: { kind: "threw", message: "x" } }, /: the next-run preview could not be computed; the cause is in the "evidence:" line on stderr$/],
    [{ settled: true, preview: null, previewStatus: "failed", previewFailure: { kind: "withheld", message: "x" } }, /: the next-run preview was withheld because it named an absolute location$/],
    [{ settled: true, preview: null, previewStatus: "failed" }, /: the next-run preview could not be computed or was withheld$/], // a journal without the cause
    [{ settled: true, preview: { status: "unavailable", plan: null, next_inputs: null }, previewStatus: null }, /: the next-run preview was unavailable when it was taken$/],
    [{ settled: false, preview: { status: "available", plan: {}, next_inputs: "x" }, previewStatus: null }, /: the evidence publication is not settled yet/],
  ];
  for (const [args, pattern] of cases) {
    const line = verificationLine({ e, ...args });
    assert.match(line, pattern);
    assert.ok(line.includes(e));
    assert.ok(!line.includes("verify-preview.mjs"), line);
  }
});

test("record.mjs prints the verification line after the ledger line on a settled deep run, and the reason when the ledger write failed", (t) => {
  const w = world(t);
  const r = finalize(w);
  assert.equal(r.code, 0, r.err);
  const [ledger, verify, ...rest] = r.out.trimEnd().split("\n");
  assert.match(ledger, /^ledger: /);
  assert.equal(verify, `verify: node ${path.join(fs.realpathSync(SKILL), "verify-preview.mjs")} . --evidence ${w.e}`);
  assert.deepEqual(rest, []);
  assert.ok(!JSON.stringify(journalStateOf(w.state).journal).includes("verify-preview"), "never stored");
  assert.ok(!readText(path.join(w.amHome, "coverage", "pending", `run-${w.e}`, "facts.json")).includes("verify-preview"), "never in a package");

  const f = world(t, { name: "run-failed" });
  lockAudits(f);
  const bad = finalize(f);
  assert.equal(bad.code, 1);
  assert.match(bad.out, new RegExp(`^verify: no preview to verify for evidence ${f.e}: the ledger was not written`));
});

test("a journal save that fails at the rename leaves no temp file behind", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "ev-save-"));
  try {
    fs.mkdirSync(path.join(state, JOURNAL_FILE, "child"), { recursive: true }); // a non-empty directory where the journal goes: the rename fails
    assert.throws(() => saveJournal(state, { state: "intended" }));
    assert.deepEqual(fs.readdirSync(state).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("a script dimension: its row is census-only and census-filed with no decisions, and the batch keeps to the evidence schema", (t) => {
  const w = world(t, { dims: ["bugs", "dependencies"], extra: { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" } });
  const r = finalize(w);
  assert.equal(r.code, 0, r.err);
  const facts = runFacts(w);
  assert.doesNotThrow(() => validateBatch(facts));
  const row = facts.dimensions.find((d) => d.phase === "actual" && d.dim === "dependencies");
  assert.deepEqual([row.mode, row.reason, row.census_only, row.dispatch_state], ["full", "script_filed", true, "census_filed"]);
  assert.deepEqual(facts.decisions.filter((d) => d.dim === "dependencies"), []);
  assert.deepEqual(facts.issues.filter((i) => i.dim === "dependencies"), []);
  assert.deepEqual([facts.runs[0].ledger_status, facts.runs[0].preview_status], ["written", "available"]);
});

test("a repo holding a root ~notes.md still publishes: the package is pending, its files leave that one out, and the journal settles", (t) => {
  const w = world(t, { extra: { "~notes.md": "# scratch\n" } });
  const r = finalize(w);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(pendingNames(w), [`run-${w.e}`]);
  assert.deepEqual(runFacts(w).files.map((f) => f.path), ["package.json", "src/a.js", "src/b.js", "src/c.js"]);
  assert.equal(journalStateOf(w.state).journal.stage, "settled");
});
