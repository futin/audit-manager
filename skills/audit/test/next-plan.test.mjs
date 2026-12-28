import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { MAX_SHARDS } from "../budget.mjs";
import { runCensus } from "../census.mjs";
import { contentVersions, readLedger, serializeLedger, writeLedgerFile } from "../ledger.mjs";
import { comparePlans, normalizePlan, previewNext } from "../next-plan.mjs";
import { capturePlan } from "../plan-facts.mjs";
import { applyRun, buildEntries, dimUniverse } from "../record.mjs";
import { computeScope } from "../scope-plan.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIM_MD = fs.readFileSync(path.join(__dirname, "..", "references", "dimensions.md"), "utf8");
const NOW = new Date("2026-11-30T09:05:03Z");
const LATER = new Date("2026-12-02T10:00:00Z");
// Every directory a test makes lives under one temporary root, removed at the end; AM_HOME points into it so nothing touches the real home.
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-next-plan-root-")));
process.env.AM_HOME = path.join(ROOT, "am-home");
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const GIT_ENV = {
  ...process.env, GIT_AUTHOR_DATE: "2026-11-30T09:00:00Z", GIT_COMMITTER_DATE: "2026-11-30T09:00:00Z", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
// `git commit` starts a detached `git maintenance run --auto`, whose `.git/objects/maintenance.lock` comes and goes after the commit has returned. A test that
// hashes the whole checkout, `.git` included, would see it on one side only and fail on a loaded machine, so no fixture command starts one.
const git = (dir, ...args) => execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd: dir, encoding: "utf8", env: GIT_ENV }).trim();
const commitAll = (dir, msg = "c") => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
};
function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}
const hundred = (name) => Array.from({ length: 100 }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";
const ABCD = { "a.ts": hundred("a"), "b.ts": hundred("b"), "c.ts": hundred("c"), "d.ts": hundred("d") };
// Lines read by the first audit's auditor: a and b reach the half-read threshold, c falls just under it, d is dispatched and unread.
const READS = { "a.ts": [[1, 100]], "b.ts": [[1, 50]], "c.ts": [[1, 49]] };

/**
 * A repo plus its first audit: the real capture, the real ledger write (record.mjs's functions) and, in git, the commit of the audits/ folder.
 * Returns exactly what a finished run hands the preview.
 */
function firstAudit(files, { dims = ["bugs"], reads = READS, git: useGit = true, census, testsOverride, commitLedger = true, full = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, "repo-")));
  write(dir, files);
  if (useGit) {
    git(dir, "init", "-q");
    commitAll(dir, "init");
  }
  census ??= runCensus(dir);
  const inventory = { paths: Object.keys(files).sort(), status: "complete" };
  const captured = capturePlan({
    repoRoot: dir, census, ledgerResult: { missing: true }, tier: "deep", dims, full, dimensionsMd: DIM_MD, now: NOW, inventory, testsOverride,
  });
  const scope = { ...captured.scope, scopePath: "." };
  const spansByDim = new Map(dims.map((dim) => [dim, new Map(Object.entries(reads).map(([rel, spans]) => [rel, { spans, okReads: 1, errored: 0 }]))]));
  const entries = buildEntries({
    scope, spansByDim, tier: "deep", currentVersions: contentVersions(dir, Object.keys(scope.versions), { git: useGit }), reportedShards: new Map(), ledger: null,
  });
  const after = applyRun(null, entries, scope, { full: true, inScope: new Map(dims.map((dim) => [dim, dimUniverse(scope, dim)])) });
  writeLedgerFile(dir, serializeLedger(after));
  if (useGit && commitLedger) commitAll(dir, "audits");
  return { dir, scope, census, after, inventory, testsOverride, dims };
}
const preview = (env, over = {}) => previewNext({
  repoRoot: env.dir, scope: env.scope, census: env.census, inventory: env.inventory, after: env.after, dimensionsMd: DIM_MD, now: LATER, testsOverride: env.testsOverride,
  dims: env.dims, ...over,
});
const ledgerFile = (env) => path.join(env.dir, "audits", "coverage.json");
const reasons = (p) => p.reasons.map((r) => (r.dim ? `${r.code}:${r.dim}` : r.code));
const pathsOf = (p) => new Map(p.files.map((f) => [f.file_id, f.path]));
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}
function treeHash(dir) {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      const abs = path.join(d, e.name);
      h.update(path.relative(dir, abs));
      if (e.isDirectory()) walk(abs);
      else h.update(fs.readFileSync(abs));
    }
  };
  walk(dir);
  return h.digest("hex");
}

test("hand-checked a/b/c/d: after the first full audit the next delta backfills c and d, samples a, skips b and charges 300 lines", () => {
  const env = firstAudit(ABCD);
  // The first audit's ledger: a and b read, c and d only listed.
  const kinds = Object.fromEntries(Object.entries(env.after.entries).map(([rel, byDim]) => [rel, byDim.bugs.kind]));
  assert.deepEqual(kinds, { "a.ts": "read", "b.ts": "read", "c.ts": "listed", "d.ts": "listed" });
  for (const input of [env.scope, env.census, env.after, env.inventory]) deepFreeze(input);

  const p = preview(env);
  assert.equal(p.status, "available");
  assert.deepEqual(p.reasons, []);
  assert.match(p.next_inputs, /^[0-9a-f]{64}$/);
  const plan = p.plan.dims.bugs;
  assert.equal(plan.mode, "delta");
  assert.deepEqual(plan.shards, [["a.ts", "c.ts", "d.ts"]]);
  assert.equal(plan.charged, 300);
  assert.deepEqual(plan.buckets, { changed: [], dependents: [], unread: ["c.ts", "d.ts"], stale: [], sample: ["a.ts"], deferred: [], skipped: ["b.ts"] });
  assert.deepEqual(plan.effective, { status: "active", shards: [["a.ts", "c.ts", "d.ts"]], charged: 300 });
  assert.deepEqual(Object.fromEntries(Object.entries(plan.files).map(([rel, f]) => [rel, [f.reason, f.bucket, f.units]])), {
    "a.ts": ["sample", "sample", 100], "b.ts": ["valid_skip", "skipped", 0], "c.ts": ["listed", "unread", 100], "d.ts": ["listed", "unread", 100],
  });

  // The rows are the schema's, in the `next` phase, and name files by the same ids the run's own file table uses.
  const byId = pathsOf(p);
  assert.ok(p.decisions.length === 4 && p.decisions.every((r) => r.phase === "next"));
  assert.ok([...p.dimensions, ...p.shards, ...p.assignments].every((r) => r.phase === "next"));
  assert.deepEqual(p.assignments.map((r) => [r.k, r.position, byId.get(r.file_id)]), [[1, 1, "a.ts"], [1, 2, "c.ts"], [1, 3, "d.ts"]]);
  assert.deepEqual(p.dimensions.map((r) => [r.dim, r.census_only, r.mode]), [["bugs", false, "delta"]]);
  const actual = capturePlan({
    repoRoot: env.dir, census: env.census, ledgerResult: { missing: true }, tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: NOW, inventory: env.inventory,
  });
  assert.deepEqual(p.files, actual.facts.files.map(({ file_id, path: rel }) => ({ file_id, path: rel })));
});

test("the preview is the plan an ordinary deep run computes from the written ledger, and a forced full actual plan cannot match it", () => {
  const env = firstAudit(ABCD);
  const p = preview(env);
  const ledgerResult = readLedger(ledgerFile(env), { scope: "." });
  const run = (full) => capturePlan({
    repoRoot: env.dir, census: env.census, ledgerResult, tier: "deep", dims: ["bugs"], full, dimensionsMd: DIM_MD, now: LATER, inventory: env.inventory,
  });
  const normal = run(false);
  assert.equal(normal.facts.actual_inputs, p.next_inputs, "a real ordinary run with the same inputs carries the preview's fingerprint");
  assert.deepEqual(comparePlans(p.plan, normalizePlan(normal.scope, normal.facts)), { equal: true, differences: [] });
  const forced = run(true);
  assert.notEqual(forced.facts.actual_inputs, p.next_inputs);
  const diff = comparePlans(p.plan, normalizePlan(forced.scope, forced.facts));
  assert.equal(diff.equal, false);
  assert.ok(diff.differences.some((d) => d.dim === "bugs" && d.field === "mode" && d.expected === "delta" && d.computed === "full"));
});

test("comparePlans names every difference with its dimension, path and both values", () => {
  const env = firstAudit(ABCD);
  const a = preview(env).plan;
  const b = structuredClone(a);
  b.dims.bugs.charged = 250;
  b.dims.bugs.shards = [["a.ts", "d.ts"]];
  b.dims.bugs.files["c.ts"].bucket = "deferred";
  const { equal, differences } = comparePlans(a, b);
  assert.equal(equal, false);
  assert.deepEqual(differences.map((d) => [d.dim, d.path, d.field]), [["bugs", null, "charged"], ["bugs", null, "shards"], ["bugs", "c.ts", "bucket"]]);
  assert.deepEqual(differences.find((d) => d.field === "charged"), { dim: "bugs", path: null, field: "charged", expected: 300, computed: 250 });
});

test("unknown baseline: a dirty prior run makes an importing file a conservative dependent, with the reason on the row", () => {
  const env = firstAudit({ ...ABCD, "e.ts": 'import { a0 } from "./a";\nexport const e = a0;\n' }, { reads: { ...READS, "e.ts": [[1, 2]] }, commitLedger: false });
  const run = Object.keys(env.after.runs)[0];
  env.after.runs[run].dirty = true;
  writeLedgerFile(env.dir, serializeLedger(env.after));
  commitAll(env.dir, "audits");
  const p = preview(env);
  assert.equal(p.status, "available");
  const rows = p.plan.dims.bugs.files;
  assert.deepEqual([rows["e.ts"].reason, rows["e.ts"].baseline, rows["e.ts"].bucket], ["unknown_baseline_edge", "unknown", "dependents"]);
  assert.equal(rows["b.ts"].baseline, "unknown");
});

test("unknown baseline: the previewed architecture plan has no dependents, where the bugs plan has the importing file", () => {
  const files = { ...ABCD, "e.ts": 'import { a0 } from "./a";\nexport const e = a0;\n' };
  const env = firstAudit(files, { dims: ["architecture", "bugs"], reads: { ...READS, "e.ts": [[1, 2]] }, commitLedger: false });
  env.after.runs[Object.keys(env.after.runs)[0]].dirty = true;
  writeLedgerFile(env.dir, serializeLedger(env.after));
  commitAll(env.dir, "audits");
  const p = preview(env);
  assert.equal(p.status, "available");
  assert.ok(p.plan.dims.bugs.buckets.dependents.includes("e.ts"));
  assert.deepEqual(p.plan.dims.architecture.buckets.dependents, []);
  const row = p.plan.dims.architecture.files["e.ts"];
  assert.deepEqual([["sample", "valid_skip"].includes(row.reason), row.baseline, ["sample", "skipped"].includes(row.bucket)], [true, "unknown", true]);
});

test("a non-Git snapshot keeps the actual baseline rules: the saved snapshot decides, and the preview is available", () => {
  const env = firstAudit(ABCD, { git: false });
  assert.equal(env.scope.git, false);
  assert.ok(Object.values(env.after.runs)[0].snapshot);
  const p = preview(env);
  assert.equal(p.status, "available");
  assert.deepEqual(p.plan.dims.bugs.shards, [["a.ts", "c.ts", "d.ts"]]);
  assert.equal(p.plan.dims.bugs.charged, 300);
  const stated = p.decisions.filter((r) => r.baseline_state !== null);
  assert.ok(stated.length > 0, "the non-Git path records a baseline state");
  assert.ok(stated.every((r) => r.baseline_state === "known"));
  write(env.dir, { "a.ts": hundred("z") });
  const drifted = preview(env);
  assert.deepEqual([drifted.status, reasons(drifted)], ["unavailable", ["content_changed"]], "a non-Git tree has no dirty flag");
});

test("grep dimensions: a non-hit costs nothing and keeps its full line count, a hit is charged", () => {
  const files = { "x.ts": "const q = `SELECT x FROM y`;\n".repeat(7), "y.ts": "export const y = 1;\n".repeat(5), "z.ts": "export const z = 1;\n".repeat(3) };
  const env = firstAudit(files, { dims: ["db"], reads: { "x.ts": [[1, 3]] } });
  const p = preview(env);
  assert.equal(p.status, "available");
  const plan = p.plan.dims.db;
  const row = (rel) => [plan.files[rel].grep_hit, plan.files[rel].units, plan.files[rel].reason, plan.files[rel].bucket];
  // x is a hit read only 3 of 7 lines (listed again, charged its 7 lines); y and z are non-hits; the sample target is 15% of 8 lines, which y already exceeds.
  assert.deepEqual(row("x.ts"), [true, 7, "listed", "unread"]);
  assert.deepEqual(row("y.ts"), [false, 0, "sample", "sample"]);
  assert.deepEqual(row("z.ts"), [false, 0, "valid_skip", "skipped"]);
  assert.equal(plan.charged, 7);
  assert.deepEqual(plan.shards, [["x.ts", "y.ts"]]);
  const rec = new Map(p.dimensions.map((r) => [r.dim, r]));
  assert.equal(rec.get("db").mode, "delta");
  const lines = Object.fromEntries(Object.entries(files).map(([rel, text]) => [rel, text.split("\n").length - 1]));
  assert.deepEqual(lines, { "x.ts": 7, "y.ts": 5, "z.ts": 3 });
  // Fixture sanity (the preview's rows carry no line count): the first audit's scope holds each file's full line count, so a zero charge is not a missing size.
  assert.deepEqual(Object.fromEntries(env.scope.lines ? Object.entries(env.scope.lines) : []), lines, "the input scope keeps the full line count of each file");
});

test("unsynced docs: a stale or over-budget planned doc is re-read for docs freshness even when the ledger says it is valid", () => {
  const files = { "docs/a.md": "# a\n", "docs/b.md": "# b\n", "docs/c.md": "# c\n", "src/x.ts": "export const x = 1;\n" };
  const env = firstAudit(files, { dims: ["docs"], reads: { "docs/a.md": [[1, 1]], "docs/b.md": [[1, 1]], "docs/c.md": [[1, 1]] } });
  const fresh = runCensus(env.dir);
  const state = { "docs/a.md": "stale", "docs/b.md": "current", "docs/c.md": "current" };
  for (const d of fresh.docs.docs) d.sync = { state: state[d.path] ?? "current", sources: [] };
  fresh.docs.docs.find((d) => d.path === "docs/c.md").overBudget = true;
  const p = preview({ ...env, census: fresh });
  const rows = p.plan.dims.docs.files;
  assert.deepEqual([rows["docs/a.md"].reason, rows["docs/a.md"].cause, rows["docs/a.md"].bucket], ["docs_freshness", "not_current", "changed"]);
  assert.deepEqual([rows["docs/c.md"].reason, rows["docs/c.md"].cause], ["docs_freshness", "over_budget"]);
  assert.notEqual(rows["docs/b.md"].reason, "docs_freshness");
});

test("excess budget: deferred files keep their pre-budget reason and no charge, and the shard union is the selected files", () => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${String(i).padStart(2, "0")}.ts`, "x\n".repeat(1000)]));
  const env = firstAudit(files, { reads: {} });
  const p = preview(env);
  const plan = p.plan.dims.bugs;
  // The first audit deferred four files, so they have no entry; 36 listed files do not leave room for them all again, and the never-reviewed four go first.
  assert.equal(plan.buckets.deferred.length, 4);
  assert.equal(plan.charged, 36000);
  assert.equal(plan.shards.length, MAX_SHARDS);
  for (const rel of plan.buckets.deferred) assert.deepEqual([plan.files[rel].reason, plan.files[rel].units, plan.files[rel].bucket], ["listed", 0, "deferred"]);
  const fresh = Object.entries(plan.files).filter(([, f]) => f.reason === "first_review");
  assert.equal(fresh.length, 4);
  for (const [, f] of fresh) assert.deepEqual([f.bucket, f.units], ["unread", 1000]);
  const selected = ["changed", "dependents", "unread", "stale", "sample"].flatMap((b) => plan.buckets[b]).sort();
  assert.deepEqual(plan.shards.flat().sort(), selected);
  assert.equal(p.assignments.length, selected.length);
});

test("a missing ledger is unavailable with a reason and no rows, never a confident 'everything skipped'", () => {
  const env = firstAudit(ABCD);
  fs.rmSync(ledgerFile(env));
  const p = preview(env);
  assert.deepEqual([p.status, reasons(p), p.next_inputs, p.plan], ["unavailable", ["ledger_missing"], null, null]);
  for (const table of ["dimensions", "decisions", "shards", "assignments"]) assert.deepEqual(p[table], []);
});

test("an unreadable ledger or one that differs from the intended bytes is unavailable", () => {
  const env = firstAudit(ABCD);
  fs.writeFileSync(ledgerFile(env), "{not json");
  assert.deepEqual(reasons(preview(env)), ["ledger_unreadable"]);
  fs.writeFileSync(ledgerFile(env), serializeLedger({ ...env.after, lastFull: "2020-01-01" }));
  const p = preview(env);
  assert.deepEqual([p.status, reasons(p), p.next_inputs], ["unavailable", ["ledger_mismatch"], null]);
});

test("missing dimensions are marked one by one: the others still plan", () => {
  const probe = fs.mkdtempSync(path.join(ROOT, "probe-"));
  write(probe, ABCD);
  const census = runCensus(probe);
  delete census.scope.security;
  const env = firstAudit(ABCD, { dims: ["bugs", "security"], census });
  const p = preview(env);
  assert.equal(p.status, "partial");
  assert.deepEqual(reasons(p), ["dimension_missing:security"]);
  assert.deepEqual(p.dims, { bugs: { status: "available", reason: null }, security: { status: "unavailable", reason: "dimension_missing" } });
  assert.deepEqual(Object.keys(p.plan.dims), ["bugs"]);
  assert.deepEqual(p.dimensions.map((r) => r.dim), ["bugs"]);
  assert.match(p.next_inputs, /^[0-9a-f]{64}$/);
});

test("changed content since the audit is drift: unavailable, no rows", () => {
  const env = firstAudit(ABCD);
  write(env.dir, { "a.ts": hundred("changed") });
  const p = preview(env);
  // The uncommitted edit also dirties the tree; both are named.
  assert.deepEqual([p.status, reasons(p), p.next_inputs, p.plan, p.decisions], ["unavailable", ["content_changed", "dirty_changed"], null, null, []]);
});

test("a HEAD move touching only audits/ keeps the fingerprint; one touching a scoped path changes it and is drift for the old scope", () => {
  const env = firstAudit(ABCD, { commitLedger: false });
  const before = preview(env);
  assert.equal(before.status, "available");
  commitAll(env.dir, "report");
  const afterReport = preview(env);
  assert.equal(afterReport.status, "available");
  assert.equal(afterReport.next_inputs, before.next_inputs, "committing the report is not drift");
  assert.deepEqual(afterReport.plan, before.plan);

  write(env.dir, { "d.ts": hundred("dd") });
  commitAll(env.dir, "scoped move");
  const moved = preview(env);
  assert.deepEqual([moved.status, reasons(moved), moved.next_inputs], ["unavailable", ["content_changed", "head_moved"], null]);
  // The same checkout audited at the new HEAD is a different input.
  const scope = { ...computeScope({
    repoRoot: env.dir, census: runCensus(env.dir), ledgerResult: { ledger: env.after }, tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: NOW,
  }), scopePath: "." };
  const next = preview({ ...env, scope, census: runCensus(env.dir) });
  assert.equal(next.status, "available");
  assert.notEqual(next.next_inputs, before.next_inputs);
});

test("a changed dirty flag is drift, an unchanged dirty tree is not", () => {
  const env = firstAudit(ABCD);
  write(env.dir, { "a.ts": `${hundred("a")}// wip\n` });
  const dirtyNow = preview(env);
  assert.deepEqual(new Set(reasons(dirtyNow)), new Set(["content_changed", "dirty_changed"]));
  // An audit taken on that dirty tree previews fine while the tree stays as it was.
  const env2 = firstAudit(ABCD, { commitLedger: false });
  write(env2.dir, { "a.ts": `${hundred("a")}// wip\n` });
  const dirty = { ...env2, scope: { ...computeScope({
    repoRoot: env2.dir, census: runCensus(env2.dir), ledgerResult: { ledger: env2.after }, tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: NOW,
  }), scopePath: "." }, census: runCensus(env2.dir) };
  assert.equal(dirty.scope.dirty, true);
  assert.equal(preview(dirty).status, "available");
});

test("a template that differs from the audit's marks that dimension unavailable, and only it", () => {
  const env = firstAudit(ABCD, { dims: ["bugs", "docs"], reads: { ...READS } });
  const edited = DIM_MD.replace("## bugs\n", "## bugs\nAn extra rubric line.\n");
  assert.notEqual(edited, DIM_MD);
  const p = preview(env, { dimensionsMd: edited });
  assert.deepEqual([p.status, reasons(p)], ["partial", ["template_mismatch:bugs"]]);
  assert.deepEqual(Object.keys(p.plan.dims), ["docs"]);
});

test("a ledger replaced by another writer before or during planning: unavailable, predicted rows discarded, status and reasons kept", () => {
  const before = firstAudit(ABCD);
  fs.writeFileSync(ledgerFile(before), serializeLedger({ ...before.after, lastFull: "2020-01-01" }));
  assert.deepEqual(reasons(preview(before)), ["ledger_mismatch"]);

  const env = firstAudit(ABCD, { dims: ["bugs", "docs"] });
  const docs = env.census.docs;
  let fired = 0;
  Object.defineProperty(env.census, "docs", {
    get() {
      if (fired++ === 0) fs.writeFileSync(ledgerFile(env), serializeLedger({ ...env.after, lastFull: "2020-01-01" }));
      return docs;
    },
  });
  const p = preview(env);
  assert.ok(fired > 0, "the replacement happened while the planner was running");
  assert.deepEqual([p.status, reasons(p), p.next_inputs, p.plan], ["unavailable", ["drift_during_planning"], null, null]);
  for (const table of ["dimensions", "decisions", "shards", "assignments"]) assert.deepEqual(p[table], []);
});

test("a checkout file edited while the planner runs is drift too", () => {
  const env = firstAudit(ABCD, { dims: ["bugs", "docs"] });
  const docs = env.census.docs;
  Object.defineProperty(env.census, "docs", { get() {
    fs.writeFileSync(path.join(env.dir, "a.ts"), hundred("mid"));
    return docs;
  } });
  const p = preview(env);
  assert.deepEqual([p.status, reasons(p), p.decisions], ["unavailable", ["drift_during_planning"], []]);
});

test("the saved tests override decides the effective forecast: legacy (absent) is unavailable beside raw shards, false suppresses, true keeps", () => {
  const files = { "src/a.ts": hundred("a"), "src/b.ts": hundred("b") };
  const results = {};
  for (const override of [undefined, false, true]) {
    const env = firstAudit(files, { dims: ["tests"], reads: {}, testsOverride: override });
    const p = preview(env);
    results[String(override)] = p;
    assert.ok(p.plan.dims.tests.shards.length > 0, "the raw scheduler shards are kept for comparison");
    assert.deepEqual(p.dimensions.map((r) => [r.census_only, r.tests_override]), [[override === undefined ? null : !override, override ?? null]]);
  }
  assert.equal(results.undefined.status, "partial");
  assert.deepEqual(reasons(results.undefined), ["tests_override_unknown:tests"]);
  assert.deepEqual(results.undefined.plan.dims.tests.effective, { status: "unavailable", shards: null, charged: null });
  assert.deepEqual(results.false.plan.dims.tests.effective, { status: "suppressed", shards: [], charged: 0 });
  assert.equal(results.false.status, "available");
  assert.equal(results.true.plan.dims.tests.effective.status, "active");
  assert.deepEqual(results.true.plan.dims.tests.effective.shards, results.true.plan.dims.tests.shards);
  // The override is a planning input: it is part of the fingerprint.
  assert.notEqual(results.false.next_inputs, results.true.next_inputs);
});

test("normalizePlan is stable: the same plan built twice, or with the facts' rows reordered, normalizes identically", () => {
  const env = firstAudit(ABCD);
  const run = () => capturePlan({
    repoRoot: env.dir, census: env.census, ledgerResult: readLedger(ledgerFile(env), { scope: "." }), tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD,
    now: LATER, inventory: env.inventory,
  });
  const one = run();
  const shuffled = { ...one.facts, decisions: [...one.facts.decisions].reverse(), files: [...one.facts.files].reverse(), dimensions: [...one.facts.dimensions].reverse() };
  const base = normalizePlan(one.scope, one.facts);
  assert.deepEqual(normalizePlan(run().scope, run().facts), base);
  assert.deepEqual(normalizePlan(one.scope, shuffled), base);
  assert.equal(JSON.stringify(normalizePlan(one.scope, shuffled)), JSON.stringify(base));
  // Run ids, dates and output names are not in it.
  assert.ok(!JSON.stringify(base).includes(one.scope.runId));
});

test("the preview launches no agent, writes nothing in the checkout, reads no state and does not touch its inputs or GIT_OPTIONAL_LOCKS", () => {
  const env = firstAudit(ABCD);
  const bin = fs.mkdtempSync(path.join(ROOT, "bin-"));
  const marker = path.join(bin, "launched");
  for (const name of ["claude", "codex"]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> "${marker}"\n`, { mode: 0o755 });
  }
  const snapshot = structuredClone({ scope: env.scope, census: env.census, after: env.after, inventory: env.inventory });
  const tree = treeHash(env.dir);
  // A home of its own, so an AM_HOME another test created cannot hide a write here.
  const saved = { PATH: process.env.PATH, locks: process.env.GIT_OPTIONAL_LOCKS, home: process.env.AM_HOME };
  const home = path.join(ROOT, "am-home-untouched");
  assert.equal(fs.existsSync(home), false);
  process.env.AM_HOME = home;
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.GIT_OPTIONAL_LOCKS = "1";
  let p;
  let locksAfter;
  try {
    p = preview(env);
    locksAfter = process.env.GIT_OPTIONAL_LOCKS;
    // The other branch of the restore: a variable that was unset comes back unset.
    delete process.env.GIT_OPTIONAL_LOCKS;
    preview(env);
    assert.equal("GIT_OPTIONAL_LOCKS" in process.env, false, "an unset variable stays unset");
  } finally {
    process.env.PATH = saved.PATH;
    process.env.AM_HOME = saved.home;
    if (saved.locks === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = saved.locks;
  }
  assert.equal(p.status, "available");
  assert.equal(fs.existsSync(marker), false, "no agent process was started");
  assert.equal(treeHash(env.dir), tree, "no file in the checkout, .git included, changed");
  assert.equal(fs.existsSync(home), false, "no state or registry was created");
  assert.equal(locksAfter, "1", "a saved value is put back");
  assert.deepEqual({ scope: env.scope, census: env.census, after: env.after, inventory: env.inventory }, snapshot);
});

test("the preview ignores a cached plan in a state directory and leaves the state directory as it found it", () => {
  const env = firstAudit(ABCD);
  const clean = preview(env);
  const saved = process.env.AM_HOME;
  const home = path.join(ROOT, "am-home-poisoned");
  const state = path.join(home, "state", "run-1");
  fs.mkdirSync(state, { recursive: true });
  for (const name of ["plan.json", "next-plan.json", "plan-facts.json", "scope.json"]) fs.writeFileSync(path.join(state, name), JSON.stringify({ version: 1, poisoned: true, plan: { dims: {} } }));
  const planted = treeHash(home);
  process.env.AM_HOME = home;
  let p;
  try {
    p = preview(env);
  } finally {
    process.env.AM_HOME = saved;
  }
  assert.deepEqual(p, clean, "the cached plan is not consulted");
  assert.equal(treeHash(home), planted, "the state directory is not written");
});

test("the preview forces Git to take no optional locks for its calls", () => {
  const env = firstAudit(ABCD);
  const bin = fs.mkdtempSync(path.join(ROOT, "gitbin-"));
  const log = path.join(bin, "locks.log");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$GIT_OPTIONAL_LOCKS" >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  const savedLocks = process.env.GIT_OPTIONAL_LOCKS;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  // "1" going in, so only the preview's own override can make the shim log "0".
  process.env.GIT_OPTIONAL_LOCKS = "1";
  try {
    assert.equal(preview(env).status, "available");
  } finally {
    process.env.PATH = savedPath;
    if (savedLocks === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = savedLocks;
  }
  const seen = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.ok(seen.length > 3);
  assert.deepEqual([...new Set(seen)], ["0"]);
});

test("comparePlans compares the seven buckets themselves, not only the per-file decisions", () => {
  const a = preview(firstAudit(ABCD)).plan;
  const b = structuredClone(a);
  b.dims.bugs.buckets.sample = ["a.ts", "b.ts"];
  const { differences } = comparePlans(a, b);
  assert.deepEqual(differences, [{ dim: "bugs", path: null, field: "buckets", expected: a.dims.bugs.buckets, computed: b.dims.bugs.buckets }]);
});

test("a file added to the checkout while the planner runs is drift: the path inventory is rechecked", () => {
  const env = firstAudit(ABCD, { dims: ["bugs", "docs"] });
  const docs = env.census.docs;
  Object.defineProperty(env.census, "docs", { get() {
    write(env.dir, { "late.txt": "new\n" });
    return docs;
  } });
  const p = preview(env);
  assert.deepEqual([p.status, reasons(p), p.decisions], ["unavailable", ["drift_during_planning"], []]);
});

test("a dimensions.md re-read around planning that changed under the planner is drift", () => {
  const env = firstAudit(ABCD, { dims: ["bugs", "docs"] });
  const edited = DIM_MD.replace("## bugs\n", "## bugs\nAn extra rubric line.\n");
  let reads = 0;
  const p = preview(env, { dimensionsMd: () => (++reads >= 3 ? edited : DIM_MD) });
  assert.ok(reads >= 3);
  assert.deepEqual([p.status, reasons(p)], ["unavailable", ["drift_during_planning"]]);
  assert.equal(preview(env, { dimensionsMd: () => DIM_MD }).status, "available");
});

test("every dimension marked: the status is unavailable and each dimension keeps its own reason", () => {
  const probe = fs.mkdtempSync(path.join(ROOT, "probe-"));
  write(probe, ABCD);
  const census = runCensus(probe);
  delete census.scope.security;
  const env = firstAudit(ABCD, { dims: ["bugs", "security"], census });
  const edited = DIM_MD.replace("## bugs\n", "## bugs\nAn extra rubric line.\n");
  const p = preview(env, { dimensionsMd: edited });
  assert.deepEqual([p.status, p.next_inputs, p.plan], ["unavailable", null, null]);
  assert.deepEqual(p.dims, { bugs: { status: "unavailable", reason: "template_mismatch" }, security: { status: "unavailable", reason: "dimension_missing" } });
  assert.deepEqual(reasons(p), ["dimension_missing:security", "template_mismatch:bugs"]);
  for (const table of ["dimensions", "decisions", "shards", "assignments"]) assert.deepEqual(p[table], []);
});

test("a first run that was forced full (requested) previews the same ordinary delta as one that was full for lack of a ledger", () => {
  const ordinary = firstAudit(ABCD);
  const forced = firstAudit(ABCD, { full: true });
  assert.equal(forced.scope.dims.bugs.reason, "requested");
  assert.equal(ordinary.scope.dims.bugs.reason, "no coverage ledger");
  const a = preview(ordinary);
  const b = preview(forced);
  assert.equal(b.status, "available");
  assert.equal(b.plan.dims.bugs.mode, "delta");
  assert.deepEqual(b.plan.dims.bugs.shards, [["a.ts", "c.ts", "d.ts"]]);
  assert.equal(b.plan.dims.bugs.charged, 300);
  assert.deepEqual(comparePlans(a.plan, b.plan), { equal: true, differences: [] });
  // The forced run's own plan is the `full` input, never the preview's.
  const actual = capturePlan({
    repoRoot: forced.dir, census: forced.census, ledgerResult: { missing: true }, tier: "deep", dims: ["bugs"], full: true, dimensionsMd: DIM_MD, now: NOW,
    inventory: forced.inventory,
  });
  assert.notEqual(actual.facts.actual_inputs, b.next_inputs);
});

test("input drift after a forced-full first run still invalidates the preview", () => {
  const forced = firstAudit(ABCD, { full: true });
  write(forced.dir, { "b.ts": hundred("bb") });
  commitAll(forced.dir, "scoped change");
  const p = preview(forced);
  assert.deepEqual([p.status, reasons(p), p.next_inputs], ["unavailable", ["content_changed", "head_moved"], null]);
});

test("a script dimension beside docs: the preview is available, and nothing is scheduled for it", () => {
  const env = firstAudit({ "README.md": "# r\n", "package.json": "{}\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, {
    dims: ["docs", "dependencies"], reads: { "README.md": [[1, 1]] },
  });
  const p = preview(env);
  assert.deepEqual([p.status, p.reasons], ["available", []]);
  assert.deepEqual(p.dims.dependencies, { status: "available", reason: null });
  assert.deepEqual(p.plan.dims.dependencies.effective, { status: "suppressed", shards: [], charged: 0 });
});
