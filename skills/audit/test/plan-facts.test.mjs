import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCensus } from "../census.mjs";
import { MAX_SHARDS, SHARD_TARGET_LINES } from "../budget.mjs";
import { DEPENDENTS_DIMENSIONS, DIMENSIONS, GREP_DIMENSIONS } from "../dimensions.mjs";
import { BATCH_TABLES, tableOf, validateBatch } from "../evidence-schema.mjs";
import { contentVersions, makeRunId, templateHash } from "../ledger.mjs";
import {
  budgetPolicy, capturePlan, censusOnlyOf, dispatchEntry, dispatchStates, evidenceIdOf, listIdentity, loadDispatch, planningDigest, planningInputs, readPlan,
  saveDispatch,
} from "../plan-facts.mjs";
import { computeScope } from "../scope-plan.mjs";
import { cliEnv } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCOPE_CLI = path.join(__dirname, "..", "scope.mjs");
const DISPATCH_CLI = path.join(__dirname, "..", "dispatch.mjs");
const DIM_MD = fs.readFileSync(path.join(__dirname, "..", "references", "dimensions.md"), "utf8");
const NOW = new Date("2026-11-30T09:05:03Z");
const LATER = new Date("2026-12-02T10:00:00Z");
// Every directory a test makes lives under one temporary root, removed at the end; AM_HOME points into it so nothing touches the real home.
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-plan-facts-root-")));
process.env.AM_HOME = path.join(ROOT, "am-home");
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const tmp = (prefix) => fs.mkdtempSync(path.join(ROOT, prefix));
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

const git = (dir, ...args) => execFileSync("git", [...GIT_ID, ...args], { cwd: dir, encoding: "utf8" }).trim();
function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}
function commitAll(dir) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "c");
  return git(dir, "rev-parse", "HEAD");
}
function makeRepo(files, { git: useGit = true } = {}) {
  const dir = fs.realpathSync(tmp("repo-"));
  write(dir, files);
  if (!useGit) return { dir, head: null };
  git(dir, "init", "-q");
  return { dir, head: commitAll(dir) };
}
function cover(dir, rels, dims, { run, tier = "deep", kind = "read", useGit = true } = {}) {
  const versions = contentVersions(dir, rels, { git: useGit });
  const entries = {};
  for (const rel of rels) {
    entries[rel] = {};
    for (const dim of dims) entries[rel][dim] = { v: versions.get(rel), tier, date: "2026-11-01", run, tpl: templateHash(DIM_MD, dim), kind };
  }
  return entries;
}
const ledgerOf = (runs, entries) => ({ ledger: { schema: 1, scope: ".", lastFull: null, runs, entries } });

const BASE = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
  "src/d.ts": "export const d = 4;\n",
  "src/a.test.ts": 'import { a } from "./a";\n',
  "docs/x.md": "See `src/a.ts`.\n",
  "README.md": "# r\n",
};

/** The same inputs through production `computeScope` and through `capturePlan`: both results. */
function both(dir, ledgerResult, opts = {}) {
  const args = {
    repoRoot: dir, census: opts.census ?? runCensus(dir), ledgerResult, tier: opts.tier ?? "deep", dims: opts.dims ?? DIMENSIONS, full: opts.full ?? false,
    dimensionsMd: DIM_MD, now: opts.now ?? NOW,
  };
  const plain = computeScope(args);
  const captured = capturePlan({ ...args, inventory: opts.inventory, testsOverride: opts.testsOverride });
  assert.deepEqual(captured.scope, plain, "instrumented scope differs from the uninstrumented one");
  return { plain, ...captured };
}
const rowsOf = (facts, dim) => {
  const path = new Map(facts.files.map((f) => [f.file_id, f.path]));
  return Object.fromEntries(facts.decisions.filter((d) => d.dim === dim).map((d) => [path.get(d.file_id), d]));
};

test("first run, full and a missing, invalid or foreign ledger: identical scope, and the full reason is a code on every row", () => {
  const { dir } = makeRepo(BASE);
  const cases = [
    [{ missing: true }, false, "no_ledger"], [{ missing: true }, true, "full_requested"], [{ unusable: "invalid JSON" }, false, "ledger_unreadable"],
    [{ unusable: "merge-conflict markers" }, false, "ledger_unreadable"], [{ unusable: "scope differs" }, false, "ledger_scope_differs"],
  ];
  const statusOf = { "invalid JSON": "invalid_json", "merge-conflict markers": "merge_conflict", "scope differs": "scope_differs" };
  for (const [ledgerResult, full, code] of cases) {
    const { facts } = both(dir, ledgerResult, { dims: ["bugs"], full });
    assert.equal(facts.run.ledger_status, ledgerResult.missing ? "missing" : statusOf[ledgerResult.unusable], `ledger_status for ${JSON.stringify(ledgerResult)}`);
    const rows = Object.values(rowsOf(facts, "bugs"));
    assert.ok(rows.length >= 3);
    for (const row of rows) assert.deepEqual([row.initial_reason, row.cause, row.bucket], [code, code, "unread"]);
    assert.equal(facts.dimensions[0].mode, "full");
    assert.equal(facts.dimensions[0].reason, code);
  }
  assert.equal(capturePlan({ repoRoot: dir, census: runCensus(dir), ledgerResult: { missing: true }, tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: NOW })
    .facts.run.ledger_status, "missing");
});

test("a changed file, a stale rubric, a shallower tier, a listed file and a new file each get their own reason and cause", () => {
  const { dir, head } = makeRepo({ ...BASE, "src/e.ts": "export const e = 5;\n", "src/f.ts": "export const f = 6;\n" });
  const run = makeRunId(NOW, head);
  const entries = cover(dir, ["src/a.ts", "src/b.ts", "src/d.ts", "src/e.ts", "src/f.ts"], ["bugs"], { run });
  entries["src/b.ts"].bugs.tpl = "old-template";
  entries["src/e.ts"].bugs.tier = "quick";
  entries["src/f.ts"].bugs.kind = "listed";
  write(dir, { "src/d.ts": "export const d = 44;\n", "src/new.ts": "export const n = 0;\n" });
  commitAll(dir);
  const { facts } = both(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs"] });
  const rows = rowsOf(facts, "bugs");
  const at = (p) => [rows[p].initial_reason, rows[p].cause, rows[p].bucket];
  assert.deepEqual(at("src/d.ts"), ["content_change", "content_changed", "changed"]);
  assert.deepEqual(at("src/b.ts"), ["rubric_or_tier", "rubric", "stale"]);
  assert.deepEqual(at("src/e.ts"), ["rubric_or_tier", "tier", "stale"]);
  assert.deepEqual(at("src/f.ts"), ["listed", "listed_entry", "unread"]);
  assert.deepEqual(at("src/new.ts"), ["first_review", "no_entry", "unread"]);
  assert.deepEqual([rows["src/d.ts"].prior_kind, rows["src/d.ts"].prior_run, rows["src/d.ts"].prior_tier], ["read", run, "deep"]);
  assert.equal(rows["src/new.ts"].prior_run, null);
  assert.deepEqual([rows["src/d.ts"].prior_version, rows["src/d.ts"].prior_tpl], [entries["src/d.ts"].bugs.v, entries["src/d.ts"].bugs.tpl]);
  assert.equal(rows["src/b.ts"].prior_tpl, "old-template");
  assert.equal(rows["src/new.ts"].prior_version, null);
  assert.equal(rows["src/new.ts"].prior_tpl, null);
  const fileId = facts.decisions.find((d) => d === rows["src/d.ts"]).file_id;
  const fileVersion = facts.files.find((f) => f.file_id === fileId).version;
  assert.ok(fileVersion && fileVersion !== rows["src/d.ts"].prior_version, "the file row carries the current version, the decision row the prior one");
  assert.ok(["sample", "valid_skip"].includes(rows["src/a.ts"].initial_reason), "a valid review ends as a sample or a skip");
});

test("dependency edges: a known baseline names the changed dependency; a dirty baseline is unknown and the edge is conservative", () => {
  const { dir, head } = makeRepo(BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(BASE), ["bugs", "docs"], { run });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  const known = both(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs", "docs"] });
  let rows = rowsOf(known.facts, "bugs");
  assert.deepEqual([rows["src/b.ts"].initial_reason, rows["src/b.ts"].cause, rows["src/b.ts"].baseline_state, rows["src/b.ts"].bucket], ["changed_dependency", "edge_into_change", "known", "dependents"]);
  assert.equal(rowsOf(known.facts, "docs")["docs/x.md"].bucket, "dependents");
  assert.equal(rows["src/d.ts"].baseline_state, "known");

  const dirty = both(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: true } }, entries), { dims: ["bugs"] });
  rows = rowsOf(dirty.facts, "bugs");
  assert.deepEqual([rows["src/b.ts"].initial_reason, rows["src/b.ts"].cause, rows["src/b.ts"].baseline_state], ["unknown_baseline_edge", "no_baseline", "unknown"]);
  assert.equal(rows["src/d.ts"].baseline_state, "unknown", "a file with no edge still records that the baseline was unknown");
});

test("a dimension without dependents: the importer's row is a pool file's, with the baseline still recorded", () => {
  const { dir, head } = makeRepo(BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(BASE), ["architecture"], { run });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  for (const [dirty, state] of [[false, "known"], [true, "unknown"]]) {
    const { facts } = both(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty } }, entries), { dims: ["architecture"] });
    const row = rowsOf(facts, "architecture")["src/b.ts"];
    assert.equal(row.initial_reason, row.bucket === "sample" ? "sample" : "valid_skip");
    assert.deepEqual([row.cause, row.baseline_state, ["sample", "skipped"].includes(row.bucket)], [null, state, true]);
  }
});

test("docs freshness: a stale or over-budget planned doc is changed for docs_freshness; a current one follows the ledger", () => {
  const { dir, head } = makeRepo({ "docs/a.md": "# a\n", "docs/b.md": "# b\n", "docs/c.md": "# c\n", "src/x.ts": "export const x = 1;\n" });
  const run = makeRunId(NOW, head);
  const census = runCensus(dir);
  const state = { "docs/a.md": "stale", "docs/b.md": "current", "docs/c.md": "current" };
  for (const d of census.docs.docs) d.sync = { state: state[d.path] ?? "current", sources: [] };
  census.docs.docs.find((d) => d.path === "docs/c.md").overBudget = true;
  const { facts } = both(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, cover(dir, Object.keys(state), ["docs"], { run })), { census, dims: ["docs"] });
  const rows = rowsOf(facts, "docs");
  assert.deepEqual([rows["docs/a.md"].initial_reason, rows["docs/a.md"].cause, rows["docs/a.md"].bucket], ["docs_freshness", "not_current", "changed"]);
  assert.deepEqual([rows["docs/c.md"].initial_reason, rows["docs/c.md"].cause], ["docs_freshness", "over_budget"]);
  assert.ok(["sample", "valid_skip"].includes(rows["docs/b.md"].initial_reason));
  assert.equal(rows["docs/b.md"].prior_kind, "read");
});

test("shard-cap trimming: deferred files keep their pre-budget reason, carry no charge, and the shard union is exactly the selected files", () => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${String(i).padStart(2, "0")}.ts`, "x\n".repeat(1000)]));
  const { dir, head } = makeRepo(files);
  const entries = cover(dir, Object.keys(files), ["bugs"], { run: "prior" });
  for (const row of Object.values(entries)) row.bugs.tpl = "old";
  const { scope, facts } = both(dir, ledgerOf({ prior: { commit: head, dirty: false } }, entries), { dims: ["bugs"] });
  const rows = Object.values(rowsOf(facts, "bugs"));
  const deferred = rows.filter((r) => r.bucket === "deferred");
  assert.equal(deferred.length, 4);
  for (const row of deferred) assert.deepEqual([row.initial_reason, row.cause, row.budget_units], ["rubric_or_tier", "rubric", 0]);
  const selected = rows.filter((r) => ["stale", "unread", "changed", "dependents", "sample"].includes(r.bucket));
  assert.equal(selected.reduce((n, r) => n + r.budget_units, 0), 36000);
  assert.equal(facts.shards.length, MAX_SHARDS);
  assert.equal(facts.assignments.length, selected.length);
  const byId = new Map(facts.files.map((f) => [f.file_id, f.path]));
  assert.deepEqual(facts.assignments.map((a) => byId.get(a.file_id)).sort(), scope.dims.bugs.shards.flat().sort());
  // Every assignment sits at its 1-based place in its shard.
  facts.assignments.filter((a) => a.k === 2).forEach((a, i) => assert.equal(a.position, i + 1));
  assert.deepEqual(facts.dimensions[0], {
    phase: "actual", dim: "bugs", mode: "delta", reason: null, template_hash: scope.tpl.bugs, dispatch_state: null, target_lines: SHARD_TARGET_LINES, max_shards: MAX_SHARDS,
    sample_fraction: 0.15, reserve_lines: 6000, tests_override: null, census_only: false,
  });
});

test("grep dimensions: a zero-cost non-hit has units 0 and grep_hit false beside a charged hit; non-grep dimensions have grep_hit null", () => {
  const { dir } = makeRepo({ "a.ts": "const q = `SELECT x FROM y`;\n".repeat(7), "b.ts": "export const b = 1;\n".repeat(5), "c.ts": "export const c = 1;\n" });
  const { facts } = both(dir, { missing: true }, { dims: ["db", "security", "bugs"] });
  const db = rowsOf(facts, "db");
  assert.deepEqual([db["a.ts"].grep_hit, db["a.ts"].budget_units], [true, 7]);
  assert.deepEqual([db["b.ts"].grep_hit, db["b.ts"].budget_units, db["b.ts"].bucket], [false, 0, "unread"]);
  const sec = rowsOf(facts, "security");
  assert.deepEqual([sec["b.ts"].grep_hit, sec["b.ts"].budget_units], [null, 5], "security reads its whole scope, so an unmatched file costs its lines");
  assert.equal(rowsOf(facts, "bugs")["b.ts"].grep_hit, null);
  assert.equal(rowsOf(facts, "bugs")["b.ts"].budget_units, 5);
  const lines = Object.fromEntries(facts.files.map((f) => [f.path, f.lines]));
  assert.equal(lines["b.ts"], 5, "the file's full line count stays beside its zero charge");
});

test("empty dimensions and census-only: an unavailable or empty dimension has a row and no decisions; tests is census-only by the census rule and the override", () => {
  const { dir } = makeRepo({ "src/a.ts": "export const a = 1;\n", "README.md": "# r\n" });
  const census = runCensus(dir);
  const unavailable = { ...census, errors: { ...census.errors, db: "boom" } };
  const quick = both(dir, { missing: true }, { census: unavailable, dims: ["db", "tests", "bugs"], tier: "quick" });
  assert.deepEqual(quick.facts.decisions, []);
  assert.deepEqual(quick.facts.dimensions.map((d) => [d.dim, d.mode, d.reason, d.target_lines]), [["db", "full", "census_unavailable", null], ["tests", "full", "quick_tier", null], ["bugs", "full", "quick_tier", null]]);
  const deep = both(dir, { missing: true }, { census: unavailable, dims: ["db", "bugs"] });
  assert.equal(deep.facts.dimensions[0].reason, "census_unavailable");
  assert.equal(rowsOf(deep.facts, "db")["src/a.ts"], undefined);
  assert.equal(census.tests.testFileCount, 0);
  assert.deepEqual(census.tests.runners, []);
  assert.equal(censusOnlyOf(census, "tests", false), true);
  assert.equal(censusOnlyOf(census, "tests", true), false);
  assert.equal(censusOnlyOf(census, "tests", undefined), null);
  assert.equal(censusOnlyOf(census, "bugs", false), false);
  assert.equal(censusOnlyOf({ ...census, tests: { ...census.tests, runners: ["jest"] } }, "tests", false), false);
  assert.equal(censusOnlyOf({ ...census, errors: { tests: "x" } }, "tests", false), false);
  for (const [override, censusOnly, testsOverride] of [[false, true, false], [true, false, true], [undefined, null, null]]) {
    const r = both(dir, { missing: true }, { dims: ["tests", "bugs"], testsOverride: override });
    const [tests, bugs] = r.facts.dimensions;
    assert.deepEqual([tests.census_only, tests.tests_override, bugs.census_only, bugs.tests_override], [censusOnly, testsOverride, false, null]);
    assert.ok(Object.keys(rowsOf(r.facts, "tests")).length > 0, "the raw scheduler decisions are kept for a census-only dimension");
  }
});

test("unchanged resume: the same inputs give the same facts and digest; a moved clock changes only the run label, never the planning fingerprint", () => {
  const { dir, head } = makeRepo(BASE);
  const entries = cover(dir, Object.keys(BASE), ["bugs"], { run: "prior" });
  const ledger = ledgerOf({ prior: { commit: head, dirty: false } }, entries);
  const one = both(dir, ledger, { dims: ["bugs"] });
  assert.deepEqual(both(dir, ledger, { dims: ["bugs"] }).facts, one.facts);
  const later = both(dir, ledger, { dims: ["bugs"], now: LATER });
  assert.notEqual(later.scope.runId, one.scope.runId);
  assert.equal(later.facts.actual_inputs, one.facts.actual_inputs);
  assert.match(one.facts.actual_inputs, /^[0-9a-f]{64}$/);
  assert.equal(one.facts.run.actual_inputs, one.facts.actual_inputs);
});

test("the facts fit the evidence schema's row shapes once the run's own columns are added", () => {
  const { dir } = makeRepo(BASE);
  const { facts } = both(dir, { missing: true }, { dims: ["bugs", "docs"] });
  const e = "11111111-1111-4111-8111-111111111111";
  const batch = { runs: [{ e, run_id: "r", scope: ".", actual_inputs: facts.actual_inputs, inventory_status: facts.run.inventory_status, ledger_status: facts.run.ledger_status,
    dirty: facts.run.dirty, git_mode: facts.run.git_mode, commit_sha: facts.run.commit_sha, captured_at: facts.run.captured_at }] };
  for (const name of ["files", "dimensions", "decisions", "shards", "assignments"]) {
    assert.ok(BATCH_TABLES.includes(name));
    const known = new Set(tableOf(name).columns.map((c) => c.name));
    for (const row of facts[name]) for (const key of Object.keys(row)) assert.ok(known.has(key), `${name}.${key} is not a schema column`);
    batch[name] = facts[name];
  }
  const { rows } = validateBatch(batch);
  assert.equal(rows.files.length, facts.files.length);
  assert.equal(rows.decisions.length, facts.decisions.length);
});

test("files: scoped files carry the SHA-256 of the bytes the line count came from; outside, missing and unmeasured files are told apart", () => {
  const bytes = Buffer.from("line one\nline two\n");
  const { dir } = makeRepo({ "src/a.ts": bytes, "src/gone.ts": "x\n", "other/z.txt": "z\n" });
  const census = runCensus(dir);
  fs.rmSync(path.join(dir, "src/gone.ts"));
  const inventory = { paths: ["other/z.txt", "src/a.ts", "src/gone.ts"], status: "complete" };
  const { facts } = both(dir, { missing: true }, { census, dims: ["bugs"], inventory });
  const file = Object.fromEntries(facts.files.map((f) => [f.path, f]));
  assert.deepEqual(facts.files.map((f) => f.file_id), facts.files.map((_, i) => i + 1));
  assert.deepEqual([file["src/a.ts"].byte_sha256, file["src/a.ts"].lines, file["src/a.ts"].inventory_state, file["src/a.ts"].version_state],
    [crypto.createHash("sha256").update(bytes).digest("hex"), 2, "scoped", "measured"]);
  assert.deepEqual([file["src/gone.ts"].inventory_state, file["src/gone.ts"].version_state, file["src/gone.ts"].byte_sha256, file["src/gone.ts"].lines], ["missing", "missing", null, null]);
  assert.deepEqual([file["other/z.txt"].inventory_state, file["other/z.txt"].version_state, file["other/z.txt"].byte_sha256], ["outside", "unmeasured", null]);
  assert.equal(facts.run.inventory_status, "complete");
  assert.equal(both(dir, { missing: true }, { census, dims: ["bugs"] }).facts.run.inventory_status, "unavailable");
  const partial = both(dir, { missing: true }, { census, dims: ["bugs"], inventory: { paths: ["src/a.ts"], status: "partial" } });
  assert.equal(partial.facts.run.inventory_status, "partial");
});

test("model-facing census output is unchanged by the inventory callback and carries none of its paths", () => {
  const { dir } = makeRepo(BASE);
  const quiet = { ...runCensus(dir), generatedAt: "" };
  let seen = null;
  const loud = { ...runCensus(dir, { onInventory: (found) => { seen = found; } }), generatedAt: "" };
  assert.deepEqual(loud, quiet);
  assert.deepEqual(seen.paths, [...seen.paths].sort());
  assert.equal(seen.status, "complete");
  assert.ok(seen.paths.includes("README.md"));
  assert.ok(!JSON.stringify(loud).includes("inventory.json"));
});

test("guard: whatever a repo names its files, every path in a run's facts is one the evidence schema holds", () => {
  const refused = ["~notes.md", "~$budget.xlsx", "~old/a.md", "a\\b.md", "\\x", "file:x", "c:/x", "~main.js"];
  const { dir } = makeRepo({
    ...BASE, ...Object.fromEntries(refused.map((rel) => [rel, "x\n"])), "src/~x.md": "x\n", "docs/a..b": "x\n",
    "package.json": JSON.stringify({ main: "~main.js" }),
    "docs/.docs-sync.yml": "docs-sync-plan: 1\nlayout: as-is\ndocs:\n  - path: ~notes.md\n  - path: docs/x.md\n",
  });
  let inventory = null;
  const census = runCensus(dir, { onInventory: (found) => { inventory = found; } });
  assert.equal(census.docs.planError, undefined, "the plan is usable, so the docs scope comes from it");
  const { facts } = both(dir, { missing: true }, { census, inventory });
  const e = "11111111-1111-4111-8111-111111111111";
  // One file at a time, so a failure names every bad path.
  const problems = facts.files.flatMap((file) => {
    try {
      validateBatch({ runs: [{ e, run_id: "r", scope: "." }], files: [file] });
      return [];
    } catch (err) {
      return [`${file.path}: ${err.message}`];
    }
  });
  assert.deepEqual(problems, []);
  assert.ok(facts.files.some((f) => f.path === "src/~x.md"), "a ~ below the root is a normal name and stays");
  assert.ok(facts.files.some((f) => f.path === "docs/x.md"), "the other planned doc stays");
});

test("a docs decision's budget_units is the charge by size, a bugs decision's its lines; the file row keeps the real line count", () => {
  const text = `${"x".repeat(103)}\n`.repeat(100);
  const { dir } = makeRepo({ "docs/x.md": text, "src/a.ts": text });
  const { facts } = both(dir, { missing: true }, { dims: ["docs", "bugs"] });
  assert.equal(rowsOf(facts, "docs")["docs/x.md"].budget_units, 200);
  assert.equal(rowsOf(facts, "bugs")["src/a.ts"].budget_units, 100);
  assert.equal(facts.files.find((f) => f.path === "docs/x.md").lines, 100);
});

// ---- planning digest ------------------------------------------------------------------------------------------------------------------------------

function baseInputs() {
  return planningInputs({
    tier: "deep", full: false, dims: ["bugs", "docs"], testsOverride: null, censusOnly: { bugs: false, docs: false },
    scopeLists: { bugs: { files: ["a.ts", "b.ts"], hits: [] }, docs: { files: ["x.md"], hits: [] } }, docs: [{ path: "x.md", sync: "current", overBudget: false }, { path: "y.md", sync: "stale", overBudget: false }],
    versions: { "a.ts": "v1", "b.ts": "v2" }, lines: { "a.ts": 3, "b.ts": 4 }, templates: { bugs: "t1", docs: "t2" }, git: { inGit: true, dirty: false, tree: "tree1" },
    ledger: { status: "ok", digest: "l1" }, baseline: { r1: "known" },
  });
}

test("planningDigest: equal for equal inputs and for reordered sets, distinct for each changed planning input", () => {
  const base = planningDigest(baseInputs());
  assert.match(base, /^[0-9a-f]{64}$/);
  const shuffled = baseInputs();
  shuffled.dims.reverse();
  shuffled.docs.reverse();
  shuffled.scopeLists.bugs.files.reverse();
  shuffled.scopeLists.bugs.hits.reverse();
  assert.equal(planningDigest(shuffled), base);
  const changes = {
    tier: (i) => { i.tier = "quick"; }, full: (i) => { i.full = true; }, dims: (i) => { i.dims.push("tests"); }, testsOverride: (i) => { i.testsOverride = true; },
    censusOnly: (i) => { i.censusOnly.bugs = true; }, files: (i) => { i.scopeLists.bugs.files.push("c.ts"); }, hits: (i) => { i.scopeLists.bugs.hits.push("a.ts"); },
    unavailable: (i) => { i.scopeLists.docs = null; }, docFresh: (i) => { i.docs[0].sync = "stale"; }, docBudget: (i) => { i.docs[0].overBudget = true; },
    version: (i) => { i.versions["a.ts"] = "v9"; }, lines: (i) => { i.lines["a.ts"] = 99; }, template: (i) => { i.templates.bugs = "t9"; },
    dirty: (i) => { i.git.dirty = true; }, tree: (i) => { i.git.tree = "tree2"; }, ledgerStatus: (i) => { i.ledger.status = "missing"; },
    ledger: (i) => { i.ledger.digest = "l2"; }, baseline: (i) => { i.baseline.r1 = "unknown"; }, policy: (i) => { i.policy.maxShards = 5; },
    docsCharge: (i) => { i.policy.docsBytesPerLine = 60; },
    dependentsPolicy: (i) => { i.policy.dependentsDimensions = [...i.policy.dependentsDimensions, "security"]; },
    grepPolicy: (i) => { i.policy.grepDimensions = ["db", "runtime", "security"]; },
  };
  const seen = new Set([base]);
  for (const [name, change] of Object.entries(changes)) {
    const inputs = baseInputs();
    change(inputs);
    const digest = planningDigest(inputs);
    assert.ok(!seen.has(digest), `changing ${name} did not change the digest`);
    seen.add(digest);
  }
  assert.deepEqual(budgetPolicy(), baseInputs().policy);
  assert.deepEqual(budgetPolicy().dependentsDimensions, DEPENDENTS_DIMENSIONS);
  assert.equal(budgetPolicy().docsBytesPerLine, 52);
  assert.deepEqual(budgetPolicy().grepDimensions, GREP_DIMENSIONS);
});

test("a changed edit in the audited tree, the ledger or the dirty flag changes the captured fingerprint", () => {
  const { dir, head } = makeRepo(BASE);
  const entries = cover(dir, Object.keys(BASE), ["bugs"], { run: "prior" });
  const ledger = ledgerOf({ prior: { commit: head, dirty: false } }, entries);
  const digest = (l = ledger, opts = {}) => both(dir, l, { dims: ["bugs"], ...opts }).facts.actual_inputs;
  const first = digest();
  assert.equal(digest(), first);
  assert.notEqual(digest(ledgerOf({ prior: { commit: head, dirty: true } }, entries)), first);
  assert.notEqual(digest({ missing: true }), first);
  assert.notEqual(digest(ledger, { full: true }), first);
  assert.notEqual(digest(ledger, { tier: "quick" }), first);
  write(dir, { "src/d.ts": "export const d = 5;\n" });
  assert.notEqual(digest(), first);
  commitAll(dir);
  assert.notEqual(digest(), first);
});

// ---- the scope CLI, plan.json and the run identity ------------------------------------------------------------------------------------------------

function cli(args, env = {}) {
  return spawnSync(process.execPath, args, { encoding: "utf8", env: cliEnv({ AM_HOME: process.env.AM_HOME, ...env }) });
}

test("the scope CLI saves plan.json under the run's one evidence id before scope.json, replaces an interrupted plan, and a resume changes nothing", () => {
  const { dir } = makeRepo({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n", "README.md": "# r\n" });
  const state = tmp("audit-plan-state-");
  fs.writeFileSync(path.join(state, "manifest.json"), JSON.stringify({ testsOverride: false }));
  fs.writeFileSync(path.join(state, "plan.json"), "{ interrupted");
  const id = evidenceIdOf(state);
  assert.equal(readPlan(state), null, "a torn plan is no plan");
  const run = cli([SCOPE_CLI, dir, "--state", state, "--tier", "deep", "--dims", "tests,bugs"]);
  assert.equal(run.status, 0, run.stderr);
  const plan = readPlan(state);
  assert.equal(plan.e, id);
  assert.equal(fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim(), id);
  assert.equal(plan.facts.dimensions.find((d) => d.dim === "tests").tests_override, false);
  assert.equal(plan.facts.dimensions.find((d) => d.dim === "tests").census_only, true);
  assert.equal(plan.facts.run.inventory_status, "unavailable", "no inventory.json, no inventory");
  assert.deepEqual(plan.facts.run.scope, ".");
  const frozen = [fs.readFileSync(path.join(state, "plan.json"), "utf8"), fs.readFileSync(path.join(state, "scope.json"), "utf8")];
  write(dir, { "src/new.ts": "export const n = 1;\n" });
  assert.equal(cli([SCOPE_CLI, dir, "--state", state, "--tier", "deep", "--dims", "tests,bugs"]).status, 0);
  assert.deepEqual([fs.readFileSync(path.join(state, "plan.json"), "utf8"), fs.readFileSync(path.join(state, "scope.json"), "utf8")], frozen);
  assert.deepEqual(fs.readdirSync(state).filter((n) => n.endsWith(".tmp")), []);
  // A plan written for another evidence id is stale: it is never read back as this run's.
  fs.writeFileSync(path.join(state, "evidence-id.txt"), "22222222-2222-4222-8222-222222222222\n");
  assert.equal(readPlan(state), null);
});

test("evidence-id.txt is the one run identity: the claim creates it, the plan and the destination claim use it, a torn file is replaced", () => {
  const state = tmp("audit-plan-state-");
  fs.writeFileSync(path.join(state, "evidence-id.txt"), "not-a-uuid");
  const id = evidenceIdOf(state);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(evidenceIdOf(state), id);
  assert.ok(!fs.existsSync(path.join(state, "run-id.txt")));
});

test("the scope CLI reads inventory.json and the manifest's testsOverride, and the scope it writes is the uninstrumented one", () => {
  const { dir } = makeRepo(BASE);
  const state = tmp("audit-plan-state-");
  const censusRun = cli([path.join(__dirname, "..", "census.mjs"), dir, "--inventory-out", path.join(state, "inventory.json")]);
  assert.equal(censusRun.status, 0, censusRun.stderr);
  fs.writeFileSync(path.join(state, "census.json"), censusRun.stdout);
  assert.equal(JSON.parse(censusRun.stdout).inventory.fileCount, 6, "the public census is unchanged");
  assert.equal(fs.statSync(path.join(state, "inventory.json")).mode & 0o777, 0o600);
  assert.equal(cli([SCOPE_CLI, dir, "--state", state, "--tier", "deep", "--dims", "bugs"]).status, 0);
  const plan = readPlan(state);
  assert.equal(plan.facts.run.inventory_status, "complete");
  assert.equal(plan.facts.files.length, 6);
  assert.equal(plan.facts.dimensions[0].tests_override, null);
  const written = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  const census = JSON.parse(censusRun.stdout);
  const plain = computeScope({
    repoRoot: dir, census, ledgerResult: { missing: true }, tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: new Date(written.date + "T00:00:00Z"),
  });
  assert.deepEqual(written.dims, plain.dims);
  assert.deepEqual([written.versions, written.lines, written.bytes], [plain.versions, plain.lines, plain.bytes]);
});

// ---- dispatch facts -------------------------------------------------------------------------------------------------------------------------------

/** A deep state for `dims` over a fresh repo: manifest, census, the captured scope, routed priors and conventions. */
function dispatchState(files, dims, { census = {} } = {}) {
  const { dir } = makeRepo(files);
  const state = tmp("audit-plan-dispatch-");
  const { scope } = both(dir, { missing: true }, { dims });
  const write2 = (name, text) => fs.writeFileSync(path.join(state, name), typeof text === "string" ? text : JSON.stringify(text));
  write2("manifest.json", { repo: dir, tier: "deep", dimensions: dims });
  write2("census.json", census);
  write2("scope.json", scope);
  write2("priors-routed.json", []);
  write2("conventions.md", "- none\n");
  return { dir, state, scope, write2, run: (...extra) => cli([DISPATCH_CLI, "--state", state, ...extra]) };
}
const facts = (state) => loadDispatch(state);

test("dispatch facts: created files record digest, size, path count and list identity; the body is never stored", () => {
  const s = dispatchState(BASE, ["bugs", "docs"]);
  const run = s.run();
  assert.equal(run.status, 0, run.stderr);
  const f = facts(s.state);
  const bugs = f.dispatches["dispatch-bugs.md"];
  const bytes = fs.readFileSync(path.join(s.state, "dispatch-bugs.md"));
  assert.deepEqual(
    [bugs.state, bugs.dispatch_hash, bugs.dispatch_bytes, bugs.created_hash, bugs.path_count, bugs.list_digest],
    ["created", crypto.createHash("sha256").update(bytes).digest("hex"), bytes.length, crypto.createHash("sha256").update(bytes).digest("hex"), s.scope.dims.bugs.shards[0].length,
      listIdentity(s.scope.dims.bugs.shards[0])],
  );
  assert.deepEqual(f.issues, []);
  assert.deepEqual(f.dims, { bugs: "created", docs: "created" });
  assert.ok(!JSON.stringify(f).includes("Severity rubric"), "no dispatch body in the facts");
  assert.deepEqual(fs.readdirSync(s.state).filter((n) => n.endsWith(".tmp")), []);
});

test("dispatch facts on resume: an unchanged kept file is reused with its creation record; an edited sibling beside it is flagged and its bytes kept", () => {
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s${i}.ts`, "x\n".repeat(SHARD_TARGET_LINES / 2)]));
  const s = dispatchState(files, ["bugs"]);
  assert.equal(s.scope.dims.bugs.shards.length, 4);
  assert.equal(s.run().status, 0);
  const first = facts(s.state);
  const edited = path.join(s.state, "dispatch-bugs-2of4.md");
  fs.appendFileSync(edited, "\nan edit\n");
  const editedBytes = fs.readFileSync(edited);
  fs.rmSync(path.join(s.state, "dispatch-bugs-4of4.md"));
  const run = s.run();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /kept .*bugs-1of4\.md/);
  assert.match(run.stdout, /wrote .*bugs-4of4\.md/);
  assert.ok(fs.readFileSync(edited).equals(editedBytes), "kept bytes are preserved");
  const f = facts(s.state);
  const entry = (k) => f.dispatches[`dispatch-bugs-${k}of4.md`];
  assert.equal(entry(1).state, "reused");
  assert.equal(entry(1).created_hash, first.dispatches["dispatch-bugs-1of4.md"].created_hash);
  assert.equal(entry(4).state, "created");
  assert.equal(entry(2).state, "reused");
  assert.equal(entry(2).created_hash, first.dispatches["dispatch-bugs-2of4.md"].created_hash);
  assert.notEqual(entry(2).dispatch_hash, entry(2).created_hash);
  assert.deepEqual(f.issues, [{ code: "dispatch_edited", dim: "bugs", k: 2, m: 4 }]);
  assert.equal(f.dims.bugs, "mixed");
});

test("a cached dispatch that does not match the frozen plan's list produces an issue", () => {
  const s = dispatchState(BASE, ["bugs"]);
  assert.equal(s.run().status, 0);
  const scope = JSON.parse(fs.readFileSync(path.join(s.state, "scope.json"), "utf8"));
  scope.dims.bugs.shards[0].reverse();
  fs.writeFileSync(path.join(s.state, "scope.json"), JSON.stringify(scope));
  assert.equal(s.run().status, 0);
  assert.deepEqual(facts(s.state).issues, [{ code: "dispatch_list_mismatch", dim: "bugs", k: 1, m: 1 }]);
});

test("a kept dispatch with no creation record (a legacy state) is flagged unverifiable and recorded as reused", () => {
  const s = dispatchState(BASE, ["bugs"]);
  assert.equal(s.run().status, 0);
  fs.rmSync(path.join(s.state, "dispatch-facts.json"));
  assert.equal(s.run().status, 0);
  const f = facts(s.state);
  assert.deepEqual(f.issues, [{ code: "dispatch_unverifiable", dim: "bugs", k: 1, m: 1 }]);
  const entry = f.dispatches["dispatch-bugs.md"];
  assert.deepEqual([entry.state, entry.created_hash, entry.list_digest, entry.dispatch_bytes > 0], ["reused", null, null, true]);
});

test("missing and census-filed dispatches are recorded even when only some dimensions complete", () => {
  const s = dispatchState(BASE, ["bugs", "tests", "docs"]);
  const scope = JSON.parse(fs.readFileSync(path.join(s.state, "scope.json"), "utf8"));
  delete scope.dims.docs;
  s.write2("scope.json", scope);
  const run = s.run("--census-filed", "tests");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /dispatch: docs: missing from scope.json/);
  const f = facts(s.state);
  assert.deepEqual(f.missing, [{ dim: "docs" }]);
  assert.deepEqual(f.censusFiled, ["tests"]);
  assert.deepEqual(f.dims, { bugs: "created", docs: "missing", tests: "census_filed" });
  assert.deepEqual(Object.keys(f.dispatches), ["dispatch-bugs.md"]);
});

test("dispatchEntry and saveDispatch are pure bookkeeping: a created record is kept as is, and a save is whole", () => {
  const bytes = Buffer.from("body");
  const { entry, issues } = dispatchEntry({ previous: null, name: "dispatch-x.md", dim: "x", k: 1, m: 1, kept: false, bytes, list: "L", pathCount: 3 });
  assert.deepEqual(issues, []);
  assert.equal(entry.created_hash, entry.dispatch_hash);
  const kept = dispatchEntry({ previous: { dispatches: { "dispatch-x.md": entry } }, name: "dispatch-x.md", dim: "x", k: 1, m: 1, kept: true, bytes, list: "L", pathCount: 3 });
  assert.deepEqual(kept.issues, []);
  assert.deepEqual(kept.entry, { ...entry, state: "reused" });
  const state = tmp("audit-plan-save-");
  saveDispatch(state, { dispatches: { a: { dim: "x", state: "created" } }, missing: [], censusFiled: [] });
  assert.deepEqual(dispatchStates(loadDispatch(state)), { x: "created" });
  assert.equal(loadDispatch(path.join(state, "nowhere")), null);
});

test("dispatch facts describe this run's outputs only: removing a dimension's files so its shard count changes leaves no phantom shards", () => {
  const big = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s${i}.ts`, "x\n".repeat(SHARD_TARGET_LINES / 2)]));
  const s = dispatchState(big, ["bugs"]);
  assert.equal(s.run().status, 0);
  assert.equal(Object.keys(facts(s.state).dispatches).length, 4);
  // The documented recovery: drop the dimension's files, change the plan to one shard, re-run.
  for (const n of fs.readdirSync(s.state).filter((n) => /^dispatch-bugs.*\.md$/.test(n))) fs.rmSync(path.join(s.state, n));
  const scope = JSON.parse(fs.readFileSync(path.join(s.state, "scope.json"), "utf8"));
  scope.dims.bugs.shards = [scope.dims.bugs.shards.flat().slice(0, 2)];
  s.write2("scope.json", scope);
  assert.equal(s.run().status, 0);
  const f = facts(s.state);
  assert.deepEqual(Object.keys(f.dispatches), ["dispatch-bugs.md"]);
  assert.deepEqual([f.dispatches["dispatch-bugs.md"].m, f.dispatches["dispatch-bugs.md"].state], [1, "created"]);
  assert.deepEqual(f.dims, { bugs: "created" });
});

test("a dimension that fails on a rerun keeps none of its old entries beside the missing record", () => {
  const s = dispatchState(BASE, ["bugs", "docs"]);
  assert.equal(s.run().status, 0);
  const scope = JSON.parse(fs.readFileSync(path.join(s.state, "scope.json"), "utf8"));
  delete scope.dims.docs;
  s.write2("scope.json", scope);
  assert.equal(s.run().status, 1);
  const f = facts(s.state);
  assert.deepEqual(Object.keys(f.dispatches), ["dispatch-bugs.md"]);
  assert.deepEqual(f.missing, [{ dim: "docs" }]);
  assert.deepEqual(f.dims, { bugs: "reused", docs: "missing" });
});

test("dispatch-facts.json is bound to the evidence id: a file from another run is ignored, so its records never turn a kept file into a verified one", () => {
  const s = dispatchState(BASE, ["bugs"]);
  const id = evidenceIdOf(s.state);
  assert.equal(s.run().status, 0);
  assert.equal(facts(s.state).e, id);
  fs.writeFileSync(path.join(s.state, "evidence-id.txt"), "22222222-2222-4222-8222-222222222222\n");
  assert.equal(facts(s.state), null);
  assert.equal(s.run().status, 0);
  const f = facts(s.state);
  assert.deepEqual(f.issues, [{ code: "dispatch_unverifiable", dim: "bugs", k: 1, m: 1 }]);
  assert.equal(f.e, "22222222-2222-4222-8222-222222222222");
});

test("a script dimension is census-only with its own reason code, no decisions and no schedule", () => {
  const { dir } = makeRepo({ ...BASE, "package.json": "{}\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
  for (const [tier, reason] of [["deep", "script_filed"], ["quick", "quick_tier"]]) {
    const { facts } = both(dir, { missing: true }, { dims: ["dependencies", "bugs"], tier });
    const [deps, bugs] = facts.dimensions;
    assert.deepEqual([deps.dim, deps.mode, deps.reason, deps.census_only, deps.target_lines, bugs.census_only], ["dependencies", "full", reason, true, null, false]);
    assert.deepEqual(rowsOf(facts, "dependencies"), {});
    assert.ok(facts.files.some((f) => f.path === "package.json" && f.version_state === "measured"));
  }
});
