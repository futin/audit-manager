import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { contentVersions, serializeLedger } from "../ledger.mjs";
import { applyRun, buildEntries, computeRecord, coverageStats, dimUniverse } from "../record.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECORD_CLI = path.join(__dirname, "..", "record.mjs");
const RUN = "20261130T090503-abc1234";

const dimOf = ({ changed = [], dependents = [], sample = [], skipped = [], hits = [], mode = "delta", reason, ledger = true, shards } = {}) => ({
  mode, ...(reason ? { reason } : {}), ledger, hits, changed, dependents, sample, skipped,
  shards: shards !== undefined ? shards : [[...changed, ...dependents, ...sample].sort()], sampleOldest: null,
});
/** A Scope over `lines` ({ rel: lineCount }); every file's version is "v:<rel>". */
function scopeOf(dims, lines) {
  return {
    runId: RUN, commit: "abc1234def", date: "2026-11-30", dirty: false, scopePath: ".",
    versions: Object.fromEntries(Object.keys(lines).map((rel) => [rel, `v:${rel}`])), bytes: Object.fromEntries(Object.keys(lines).map((r) => [r, 10])),
    lines, tpl: Object.fromEntries(Object.keys(dims).map((d) => [d, `t:${d}`])), dims,
  };
}
const current = (scope) => new Map(Object.entries(scope.versions));
const read = (a, b, okReads = 1, errored = 0) => ({ spans: a === null ? [] : [[a, b]], okReads, errored });
const spansOf = (obj) => new Map(Object.entries(obj).map(([dim, files]) => [dim, new Map(Object.entries(files))]));
const kinds = (entries) =>
  Object.fromEntries(Object.entries(entries).flatMap(([rel, byDim]) => Object.entries(byDim).map(([dim, e]) => [`${rel}#${dim}`, e.kind])));

test("50% of lines read → read; 49% → listed (sample bucket)", () => {
  const scope = scopeOf({ bugs: dimOf({ sample: ["x.ts", "y.ts"] }) }, { "x.ts": 100, "y.ts": 100 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "x.ts": read(1, 50), "y.ts": read(1, 49) } }), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(kinds(entries), { "x.ts#bugs": "read", "y.ts#bugs": "listed" });
  assert.deepEqual(entries["x.ts"].bugs, { v: "v:x.ts", tier: "deep", date: "2026-11-30", run: RUN, tpl: "t:bugs", kind: "read" });
});

test("listed from changed: no entry, except a grep dimension's non-hit file; listed from dependents or sample: entry", () => {
  const scope = scopeOf({
    bugs: dimOf({ changed: ["c.ts"], dependents: ["d.ts"], sample: ["s.ts"] }),
    db: dimOf({ changed: ["q.ts", "server/b.ts"], hits: ["q.ts"] }),
    security: dimOf({ changed: ["server/b.ts"] }),
  }, { "c.ts": 10, "d.ts": 10, "s.ts": 10, "q.ts": 1, "server/b.ts": 2 });
  const spansByDim = spansOf({ bugs: {}, db: { "q.ts": read(null, null, 0, 1) }, security: {} });
  const entries = buildEntries({ scope, spansByDim, tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(kinds(entries), { "d.ts#bugs": "listed", "s.ts#bugs": "listed", "server/b.ts#db": "listed" });
});

test("a ledger:false dimension gets no entries though its auditor read files; another dimension in the run does", () => {
  const scope = scopeOf({
    bugs: dimOf({ changed: ["x.ts"] }),
    security: dimOf({ mode: "full", reason: "census unavailable for security", ledger: false, shards: null }),
  }, { "x.ts": 10 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "x.ts": read(1, 10) }, security: { "x.ts": read(1, 10) } }), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(kinds(entries), { "x.ts#bugs": "read" });
});

test("empty file: a successful read → read; only errored reads → no entry", () => {
  const scope = scopeOf({ bugs: dimOf({ changed: ["e.ts", "f.ts"] }) }, { "e.ts": 0, "f.ts": 0 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "e.ts": read(null, null, 1, 0), "f.ts": read(null, null, 0, 1) } }), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(kinds(entries), { "e.ts#bugs": "read" });
});

test("quick tier: reads become read entries at tier quick; nothing listed", () => {
  const scope = scopeOf({ bugs: dimOf({ mode: "full", reason: "quick tier", shards: null }) }, { "x.ts": 10, "y.ts": 100 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "x.ts": read(1, 10), "y.ts": read(1, 10) } }), tier: "quick", currentVersions: current(scope) });
  assert.deepEqual(kinds(entries), { "x.ts#bugs": "read" });
  assert.equal(entries["x.ts"].bugs.tier, "quick");
});

test("a skipped file read ≥ 50% → read entry", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["k.ts"] }) }, { "k.ts": 10 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "k.ts": read(1, 5) } }), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(kinds(entries), { "k.ts#bugs": "read" });
});

test("a skipped file read < 50% → no entry: it is neither read nor dispatched, so it is not listed", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["k.ts"] }) }, { "k.ts": 10 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "k.ts": read(1, 4) } }), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(entries, {});
});

test("no spans for a dimension → none of its dispatched files get entries; a sharded dim records only reporting shards", () => {
  const scope = scopeOf({ bugs: dimOf({ sample: ["a.ts", "b.ts"], shards: [["a.ts"], ["b.ts"]] }) }, { "a.ts": 10, "b.ts": 10 });
  assert.deepEqual(buildEntries({ scope, spansByDim: new Map(), tier: "deep", currentVersions: current(scope) }), {});
  const partial = buildEntries({ scope, spansByDim: spansOf({ bugs: {} }), reportedShards: new Map([["bugs", new Set([0])]]), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual(kinds(partial), { "a.ts#bugs": "listed" });
});

test("a file edited mid-run (current version ≠ captured) gets no entry", () => {
  const scope = scopeOf({ bugs: dimOf({ sample: ["x.ts"] }) }, { "x.ts": 10 });
  const entries = buildEntries({ scope, spansByDim: spansOf({ bugs: { "x.ts": read(1, 10) } }), tier: "deep", currentVersions: new Map([["x.ts", "other"]]) });
  assert.deepEqual(entries, {});
});

const entry = (over = {}) => ({ v: "v1", tier: "deep", date: "2026-11-01", run: "R0", tpl: "t:bugs", kind: "read", ...over });
const ledgerOf = (entries, runs = { R0: { date: "2026-11-01", commit: "c0", dirty: false } }, lastFull = null) => ({ schema: 1, scope: ".", lastFull, runs, entries });
const inScopeOf = (obj) => new Map(Object.entries(obj).map(([dim, rels]) => [dim, new Set(rels)]));

// --- a dispatched file nobody read to threshold, by its bucket and prior entry --------------------------------------------------------------------------

/** The entries of a deep run in which `x.ts` (10 lines) sat in `bucket` of `dim` with `prior` in the ledger and only `lines` of it were read. */
function entriesAfter({ dim = "bugs", bucket = "sample", prior = null, lines = 4, over = {}, reportedShards } = {}) {
  const scope = scopeOf({ [dim]: dimOf({ [bucket]: ["x.ts"], ...over }) }, { "x.ts": 10 });
  const ledger = prior && ledgerOf({ "x.ts": { [dim]: prior } });
  return buildEntries({ scope, spansByDim: spansOf({ [dim]: { "x.ts": read(1, lines) } }), tier: "deep", currentVersions: current(scope), reportedShards, ledger });
}
const validPrior = (dim, over = {}) => entry({ v: "v:x.ts", tpl: `t:${dim}`, ...over });

test("a sampled file nobody reached keeps its valid review and its old date, in every dimension", () => {
  const scope = scopeOf({ architecture: dimOf({ sample: ["x.ts"] }), security: dimOf({ sample: ["x.ts"] }) }, { "x.ts": 10 });
  const priors = { architecture: validPrior("architecture", { date: "2026-10-05" }), security: validPrior("security", { date: "2026-11-02" }) };
  const ledger = ledgerOf({ "x.ts": priors });
  const spansByDim = spansOf({ architecture: { "x.ts": read(1, 4) }, security: {} });
  const entries = buildEntries({ scope, spansByDim, tier: "deep", currentVersions: current(scope), ledger });
  assert.deepEqual(entries, {});
  const after = applyRun(structuredClone(ledger), entries, scope, { full: false, inScope: inScopeOf({ architecture: ["x.ts"], security: ["x.ts"] }) });
  assert.deepEqual(after.entries["x.ts"], priors);
});

test("a sampled file nobody reached is listed when its prior review is not valid for this run", () => {
  for (const over of [{ v: "v:older" }, { tpl: "t:older" }, { tier: "quick" }]) {
    assert.deepEqual(kinds(entriesAfter({ prior: validPrior("bugs", over) })), { "x.ts#bugs": "listed" }, JSON.stringify(over));
  }
});

test("a sampled db non-hit whose prior entry is listed is listed again", () => {
  const e = entriesAfter({ dim: "db", prior: validPrior("db", { kind: "listed" }) })["x.ts"].db;
  assert.deepEqual([e.kind, e.date], ["listed", "2026-11-30"]);
});

test("an unreached dependent becomes listed although its prior review is valid: something it relies on changed", () => {
  assert.deepEqual(kinds(entriesAfter({ bucket: "dependents", prior: validPrior("bugs") })), { "x.ts#bugs": "listed" });
});

test("a sampled file read to threshold gets a read entry of this run although a valid one exists", () => {
  const e = entriesAfter({ prior: validPrior("bugs"), lines: 5 })["x.ts"].bugs;
  assert.deepEqual([e.kind, e.date, e.run], ["read", "2026-11-30", RUN]);
});

test("a sampled file in a shard that did not report gets no entry", () => {
  const over = { sample: ["x.ts", "z.ts"], shards: [["x.ts"], ["z.ts"]] };
  for (const prior of [null, validPrior("bugs")]) {
    const entries = entriesAfter({ prior, over, reportedShards: new Map([["bugs", new Set([1])]]) });
    assert.equal(entries["x.ts"], undefined);
  }
});

test("applyRun: untouched entries survive byte-identical; a security-only run updates only x.ts × security", () => {
  const before = ledgerOf({
    "x.ts": { bugs: entry({ tpl: "t:bugs" }), security: entry({ tpl: "t:security" }) },
    "y.ts": { bugs: entry({ tpl: "t:bugs" }), security: entry({ tpl: "t:security" }) },
  });
  const scope = scopeOf({ security: dimOf({ changed: ["x.ts"] }) }, { "x.ts": 10, "y.ts": 10 });
  const fresh = { "x.ts": { security: { v: "v:x.ts", tier: "deep", date: "2026-11-30", run: RUN, tpl: "t:security", kind: "read" } } };
  const after = applyRun(structuredClone(before), fresh, scope, { full: false, inScope: inScopeOf({ security: ["x.ts", "y.ts"] }) });
  assert.deepEqual(after.entries["x.ts"].security, fresh["x.ts"].security);
  assert.equal(JSON.stringify(after.entries["x.ts"].bugs), JSON.stringify(before.entries["x.ts"].bugs));
  assert.equal(JSON.stringify(after.entries["y.ts"]), JSON.stringify(before.entries["y.ts"]));
  assert.deepEqual(after.runs[RUN], { date: "2026-11-30", commit: "abc1234def", dirty: false });
  assert.ok(after.runs.R0);
});

test("applyRun: a ledger:false dimension's entries are neither written nor pruned", () => {
  const before = ledgerOf({ ".env": { security: entry({ tpl: "t:security" }) } });
  const scope = scopeOf({ security: dimOf({ mode: "full", reason: "census unavailable for security", ledger: false, shards: null }) }, {});
  const after = applyRun(structuredClone(before), {}, scope, { full: false, inScope: inScopeOf({ security: [] }) });
  assert.equal(serializeLedger(after), serializeLedger(before));
});

test("applyRun: a valid deep entry is kept when a quick run reads the same version", () => {
  const before = ledgerOf({ "x.ts": { bugs: entry({ v: "v:x.ts" }) } });
  const scope = scopeOf({ bugs: dimOf({ mode: "full", reason: "quick tier", shards: null }) }, { "x.ts": 10 });
  const fresh = { "x.ts": { bugs: { v: "v:x.ts", tier: "quick", date: "2026-11-30", run: RUN, tpl: "t:bugs", kind: "read" } } };
  const after = applyRun(structuredClone(before), fresh, scope, { full: false, inScope: inScopeOf({ bugs: ["x.ts"] }) });
  assert.deepEqual(after.entries["x.ts"].bugs, before.entries["x.ts"].bugs);
  assert.equal(after.lastFull, null);
});

test("applyRun: a quick run replaces a stale deep entry (the file changed since the deep read)", () => {
  const before = ledgerOf({ "x.ts": { bugs: entry({ v: "v-old" }) } });
  const scope = scopeOf({ bugs: dimOf({ mode: "full", reason: "quick tier", shards: null }) }, { "x.ts": 10 });
  const fresh = { "x.ts": { bugs: { v: "v:x.ts", tier: "quick", date: "2026-11-30", run: RUN, tpl: "t:bugs", kind: "read" } } };
  const after = applyRun(structuredClone(before), fresh, scope, { full: false, inScope: inScopeOf({ bugs: ["x.ts"] }) });
  assert.deepEqual(after.entries["x.ts"].bugs, fresh["x.ts"].bugs);
});

test("applyRun: out-of-scope files pruned for ledger:true dims only; unreferenced runs pruned", () => {
  const before = ledgerOf({ "gone.ts": { bugs: entry({ run: "R1" }), docs: entry({ tpl: "t:docs" }) }, "x.ts": { bugs: entry() } },
    { R0: { date: "2026-11-01", commit: "c0", dirty: false }, R1: { date: "2026-11-02", commit: "c1", dirty: false }, R9: { date: "2026-10-01", commit: "c9", dirty: false } });
  const scope = scopeOf({ bugs: dimOf({ skipped: ["x.ts"] }) }, { "x.ts": 10 });
  const after = applyRun(structuredClone(before), {}, scope, { full: false, inScope: inScopeOf({ bugs: ["x.ts"] }) });
  assert.deepEqual(Object.keys(after.entries["gone.ts"]), ["docs"]);
  assert.deepEqual(Object.keys(after.runs).sort(), ["R0"]);
});

test("applyRun: full → lastFull = scope date; delta → unchanged; null ledger → fresh ledger with scope's scopePath", () => {
  const scope = scopeOf({ bugs: dimOf({ changed: ["x.ts"] }) }, { "x.ts": 10 });
  const fresh = { "x.ts": { bugs: { v: "v:x.ts", tier: "deep", date: "2026-11-30", run: RUN, tpl: "t:bugs", kind: "read" } } };
  const inScope = inScopeOf({ bugs: ["x.ts"] });
  assert.equal(applyRun(ledgerOf({}, {}, "2026-10-01"), fresh, scope, { full: true, inScope }).lastFull, "2026-11-30");
  assert.equal(applyRun(ledgerOf({}, {}, "2026-10-01"), fresh, scope, { full: false, inScope }).lastFull, "2026-10-01");
  const made = applyRun(null, fresh, { ...scope, scopePath: "packages/api" }, { full: false, inScope });
  assert.deepEqual([made.schema, made.scope, made.lastFull], [1, "packages/api", null]);
  assert.deepEqual(Object.keys(made.runs), [RUN]);
});

test("applyRun: a non-git run stores its version snapshot", () => {
  const scope = { ...scopeOf({ bugs: dimOf({ changed: ["x.ts"] }) }, { "x.ts": 10 }), commit: null, runId: "20261130T090503-nogit" };
  const fresh = { "x.ts": { bugs: { v: "v:x.ts", tier: "deep", date: "2026-11-30", run: scope.runId, tpl: "t:bugs", kind: "read" } } };
  const made = applyRun(null, fresh, scope, { full: false, inScope: inScopeOf({ bugs: ["x.ts"] }) });
  assert.deepEqual(made.runs[scope.runId].snapshot, { "x.ts": "v:x.ts" });
});

// ── CLI ─────────────────────────────────────────────────────────────────────

/**
 * `git`: init the dir and use blob-sha versions (default); false leaves it a plain dir with raw sha1 versions. `scope` overrides header keys. `reason`
 * gives every dimension that reason and mode full (a quick-tier or `--full` run); omitted, both stay delta.
 */
function cliFixture({ git = true, scope: header = {}, reason } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-record-")));
  const files = {
    "src/x.ts": "x\n".repeat(100), "src/y.ts": "y\n".repeat(100), "src/z.ts": "z\n".repeat(4), "src/s.ts": "s\n".repeat(10),
    "server/b.ts": "b\nb\n", ".env": "K=1\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
  const v = contentVersions(dir, Object.keys(files), { git });
  const scope = {
    runId: RUN, commit: "abc1234def", date: "2026-11-30", dirty: false, scopePath: ".",
    versions: Object.fromEntries(v), bytes: Object.fromEntries(Object.entries(files).map(([r, t]) => [r, t.length])),
    lines: Object.fromEntries(Object.entries(files).map(([r, t]) => [r, t.split("\n").length - 1])), tpl: { bugs: "t:bugs", db: "t:db" },
    dims: {
      bugs: dimOf({ changed: ["src/x.ts", "src/y.ts"], dependents: ["src/z.ts"], skipped: ["src/s.ts"], ...(reason ? { mode: "full", reason } : {}) }),
      db: dimOf({ changed: [".env", "server/b.ts"], hits: [".env"], ...(reason ? { mode: "full", reason } : {}) }),
    },
    ...header,
  };
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-record-state-"));
  fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify(scope));
  fs.mkdirSync(path.join(state, "spans"));
  fs.writeFileSync(path.join(state, "spans", "a1.json"), JSON.stringify({ agentId: "a1", dim: "bugs", files: {
    "src/x.ts": read(1, 60), "src/y.ts": read(1, 10), "src/s.ts": read(1, 10),
  } }));
  fs.writeFileSync(path.join(state, "spans", "a2.json"), JSON.stringify({ agentId: "a2", dim: "db", files: {} }));
  return { dir, state, scope };
}
const runCli = (dir, state, ...extra) => spawnSync(process.execPath, [RECORD_CLI, dir, "--state", state, ...extra], { encoding: "utf8" });
const EXPECTED_STATS = {
  bugs: { dispatched: 3, read: 2, listed: 1, changedNotRead: 1, neverCovered: 1, oldestCoverage: "2026-11-30", readShare: 0.5 },
  db: { dispatched: 2, read: 0, listed: 1, changedNotRead: 1, neverCovered: 1, oldestCoverage: "2026-11-30", readShare: 0 },
};

test("CLI: writes coverage.json and coverage-stats.json with the per-dimension counts", () => {
  const { dir, state } = cliFixture();
  const r = runCli(dir, state);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "ledger: 2 read, 2 listed, 2 changed-not-read");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, "coverage-stats.json"), "utf8")), EXPECTED_STATS);
  const ledger = JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"));
  assert.deepEqual(kinds(ledger.entries), { "server/b.ts#db": "listed", "src/s.ts#bugs": "read", "src/x.ts#bugs": "read", "src/z.ts#bugs": "listed" });
  assert.deepEqual(Object.keys(ledger.runs), [RUN]);
});

const EXPECTED_KINDS = { "server/b.ts#db": "listed", "src/s.ts#bugs": "read", "src/x.ts#bugs": "read", "src/z.ts#bugs": "listed" };

test("CLI: the run's tier and lastFull follow the dims' reasons — quick tier, --full (requested), and delta", () => {
  const PRIOR_FULL = "2026-10-01";
  const cases = [
    ["quick tier", "quick", PRIOR_FULL],
    ["requested", "deep", "2026-11-30"],
    [undefined, "deep", PRIOR_FULL],
  ];
  for (const [reason, tier, lastFull] of cases) {
    const { dir, state } = cliFixture({ reason });
    fs.mkdirSync(path.join(dir, "audits"));
    fs.writeFileSync(path.join(dir, "audits", "coverage.json"), serializeLedger(ledgerOf({}, {}, PRIOR_FULL)));
    const r = runCli(dir, state);
    assert.equal(r.status, 0, `${reason}: ${r.stderr}`);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"));
    const tiers = new Set(Object.values(ledger.entries).flatMap((byDim) => Object.values(byDim).map((e) => e.tier)));
    assert.deepEqual([...tiers], [tier], String(reason));
    assert.equal(ledger.lastFull, lastFull, String(reason));
  }
});

test("CLI: a git work tree with no commits (commit null, git true) records the same entries as a committed one", () => {
  const { dir, state } = cliFixture({ scope: { commit: null, git: true } });
  const r = runCli(dir, state);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "ledger: 2 read, 2 listed, 2 changed-not-read");
  assert.deepEqual(kinds(JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8")).entries), EXPECTED_KINDS);
});

test("CLI: a scope.json without the git key falls back to commit !== null (legacy no-commit run records nothing)", () => {
  const { dir, state } = cliFixture({ scope: { commit: null } });
  const r = runCli(dir, state, "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ledger: 0 read, 0 listed, /);
});

test("CLI: a non-git dir (commit null, git false) still records with raw sha1 versions", () => {
  const { dir, state } = cliFixture({ git: false, scope: { commit: null, git: false } });
  const r = runCli(dir, state);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "ledger: 2 read, 2 listed, 2 changed-not-read");
  assert.deepEqual(kinds(JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8")).entries), EXPECTED_KINDS);
});

test("CLI --dry-run: stats only; coverage.json absent, or byte-identical when it exists", () => {
  const { dir, state } = cliFixture();
  const r = runCli(dir, state, "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, "coverage-stats.json"), "utf8")), EXPECTED_STATS);
  assert.equal(fs.existsSync(path.join(dir, "audits", "coverage.json")), false);
  fs.mkdirSync(path.join(dir, "audits"));
  const text = serializeLedger(ledgerOf({ "src/x.ts": { docs: entry({ tpl: "t:docs" }) } }));
  fs.writeFileSync(path.join(dir, "audits", "coverage.json"), text);
  assert.equal(runCli(dir, state, "--dry-run").status, 0);
  assert.equal(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"), text);
});

test("CLI: a run where no dimension has a ledger (errors.walk) leaves coverage.json untouched", () => {
  const { dir, state, scope } = cliFixture();
  const off = (dim) => dimOf({ mode: "full", reason: `census unavailable for ${dim}`, ledger: false, shards: null });
  fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify({ ...scope, dims: { bugs: off("bugs"), db: off("db") } }));
  fs.mkdirSync(path.join(dir, "audits"));
  const file = path.join(dir, "audits", "coverage.json");
  const text = serializeLedger(ledgerOf({ ".env": { security: entry({ tpl: "t:security" }) } }));
  fs.writeFileSync(file, text);
  const mtime = fs.statSync(file).mtimeMs;
  const r = runCli(dir, state);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
});

test("CLI: spans named <dim>-<k>of<m> attribute coverage to that shard only", () => {
  const { dir, state, scope } = cliFixture();
  scope.dims.bugs = dimOf({ sample: ["src/s.ts", "src/z.ts"], shards: [["src/s.ts"], ["src/z.ts"]] });
  delete scope.dims.db;
  fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify(scope));
  fs.rmSync(path.join(state, "spans"), { recursive: true });
  fs.mkdirSync(path.join(state, "spans"));
  fs.writeFileSync(path.join(state, "spans", "a1.json"), JSON.stringify({ agentId: "a1", dim: "bugs-1of2", files: {} }));
  assert.equal(runCli(dir, state).status, 0);
  const ledger = JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"));
  assert.deepEqual(kinds(ledger.entries), { "src/s.ts#bugs": "listed" });
});

test("CLI: a bare-dim spans file beside a shard file lifts the shard limit, whichever file sorts first", () => {
  for (const [bareName, shardName] of [["a0.json", "a1.json"], ["b9.json", "a1.json"]]) {
    const { dir, state, scope } = cliFixture();
    scope.dims.bugs = dimOf({ sample: ["src/s.ts", "src/z.ts"], shards: [["src/s.ts"], ["src/z.ts"]] });
    delete scope.dims.db;
    fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify(scope));
    fs.rmSync(path.join(state, "spans"), { recursive: true });
    fs.mkdirSync(path.join(state, "spans"));
    fs.writeFileSync(path.join(state, "spans", shardName), JSON.stringify({ agentId: "a1", dim: "bugs-1of2", files: {} }));
    fs.writeFileSync(path.join(state, "spans", bareName), JSON.stringify({ agentId: "a0", dim: "bugs", files: {} }));
    assert.equal(runCli(dir, state).status, 0);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"));
    assert.deepEqual(kinds(ledger.entries), { "src/s.ts#bugs": "listed", "src/z.ts#bugs": "listed" }, `${bareName} + ${shardName}`);
  }
});

test("two auditors of one dimension reading halves of the same file are merged: spans joined, reads and errors summed, the file credited as read", () => {
  // Each half alone is under the 50% a `read` entry needs.
  const halves = [read(1, 30, 1, 1), read(31, 60, 2, 1)];
  for (const [first, second] of [halves, halves.toReversed()]) {
    const { dir, state, scope } = cliFixture();
    scope.dims.bugs = dimOf({ sample: ["src/x.ts", "src/z.ts"], shards: [["src/x.ts"], ["src/z.ts"]] });
    delete scope.dims.db;
    fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify(scope));
    fs.rmSync(path.join(state, "spans"), { recursive: true });
    fs.mkdirSync(path.join(state, "spans"));
    fs.writeFileSync(path.join(state, "spans", "a1.json"), JSON.stringify({ agentId: "a1", dim: "bugs-1of2", files: { "src/x.ts": first } }));
    fs.writeFileSync(path.join(state, "spans", "a2.json"), JSON.stringify({ agentId: "a2", dim: "bugs-2of2", files: { "src/x.ts": second } }));
    const { spansByDim, entries } = computeRecord(dir, state);
    assert.deepEqual(spansByDim.get("bugs").get("src/x.ts"), { spans: [...first.spans, ...second.spans], okReads: 3, errored: 2 });
    assert.deepEqual(kinds(entries), { "src/x.ts#bugs": "read", "src/z.ts#bugs": "listed" });
  }
});

test("CLI: an unknown flag → exit 2 with usage, writes nothing", () => {
  const { dir, state } = cliFixture();
  const r = runCli(dir, state, "--bogus=x");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: record\.mjs/);
  assert.ok(!fs.existsSync(path.join(state, "coverage-stats.json")));
});

test("dimUniverse: a quick-tier dim's own inScope; without it every captured file (pre-inScope scope.json)", () => {
  const quickDim = (over) => ({ ...dimOf({ mode: "full", reason: "quick tier", shards: null }), ...over });
  const lines = { "x.ts": 10, "y.ts": 10 };
  assert.deepEqual(dimUniverse(scopeOf({ bugs: quickDim({ inScope: ["x.ts"] }) }, lines), "bugs"), new Set(["x.ts"]));
  assert.deepEqual(dimUniverse(scopeOf({ bugs: quickDim({}) }, lines), "bugs"), new Set(["x.ts", "y.ts"]));
  const unavailable = { bugs: quickDim({ inScope: ["x.ts"] }), db: quickDim({ reason: "census unavailable for db" }) };
  assert.deepEqual(dimUniverse(scopeOf(unavailable, lines), "db"), new Set(), "a dimension the census could not list has no files, on a quick run too");
});

test("coverageStats on the quick tier counts each dimension over its own inScope", () => {
  const quickDim = (inScope) => ({ ...dimOf({ mode: "full", reason: "quick tier", shards: null }), inScope });
  const scope = scopeOf({ docs: quickDim(["a.md"]), bugs: quickDim(["a.md", "x.ts", "y.ts"]) }, { "a.md": 5, "x.ts": 10, "y.ts": 10 });
  const ledger = ledgerOf({ "a.md": { docs: entry({ tpl: "t:docs" }) } });
  const stats = coverageStats(scope, {}, ledger);
  assert.equal(stats.docs.dispatched, null);
  assert.equal(stats.docs.neverCovered, 0);
  assert.equal(stats.docs.readShare, 1);
  assert.equal(stats.bugs.neverCovered, 3);
  assert.equal(stats.bugs.readShare, 0);
});

test("coverageStats: a quick-tier dim without inScope counts every captured version; a ledger:false dim gets every stat null", () => {
  const quick = { ...dimOf({ mode: "full", reason: "quick tier", shards: null }) };
  const scope = scopeOf({ bugs: quick, docs: quick, security: dimOf({ changed: ["x.ts"], ledger: false }) }, { "a.md": 5, "x.ts": 10, "y.ts": 10, "z.ts": 10 });
  const ledger = ledgerOf({
    "a.md": { docs: entry({ tpl: "t:docs" }), bugs: entry(), security: entry({ tpl: "t:security" }) },
    "x.ts": { bugs: entry({ kind: "listed" }), security: entry({ tpl: "t:security" }) },
  });
  const stats = coverageStats(scope, {}, ledger);
  assert.equal(stats.bugs.dispatched, null);
  assert.equal(stats.docs.dispatched, null);
  assert.equal(stats.bugs.neverCovered, 2);
  assert.equal(stats.bugs.readShare, 0.25);
  assert.equal(stats.docs.neverCovered, 3);
  assert.equal(stats.docs.readShare, 0.25);
  assert.deepEqual(stats.security, {
    dispatched: null, read: null, listed: null, changedNotRead: null, neverCovered: null, oldestCoverage: null, readShare: null,
  });
});

test("coverageStats: oldestCoverage is the earliest date the dimension holds, wherever that entry sits", () => {
  const rels = ["a.ts", "b.ts", "c.ts"];
  const scope = scopeOf({ bugs: dimOf({ skipped: rels }) }, { "a.ts": 10, "b.ts": 10, "c.ts": 10 });
  // The oldest is neither the first nor the last entry, and another dimension's older date does not count.
  const ledger = ledgerOf({
    "a.ts": { bugs: entry({ date: "2026-11-15" }), security: entry({ date: "2026-09-01", tpl: "t:security" }) },
    "b.ts": { bugs: entry({ date: "2026-10-01" }) },
    "c.ts": { bugs: entry({ date: "2026-11-30" }) },
  });
  assert.equal(coverageStats(scope, {}, ledger).bugs.oldestCoverage, "2026-10-01");
});

test("applyRun on the quick tier prunes a dimension's entry on a file only another dimension's inScope holds", () => {
  const quickDim = (inScope) => ({ ...dimOf({ mode: "full", reason: "quick tier", shards: null }), inScope });
  const scope = scopeOf({ docs: quickDim(["a.md"]), bugs: quickDim(["a.md", "x.ts"]) }, { "a.md": 5, "x.ts": 10 });
  const before = ledgerOf({ "x.ts": { docs: entry({ tpl: "t:docs" }), bugs: entry() } });
  const inScope = new Map(Object.keys(scope.dims).map((dim) => [dim, dimUniverse(scope, dim)]));
  const after = applyRun(structuredClone(before), {}, scope, { full: false, inScope });
  assert.deepEqual(Object.keys(after.entries["x.ts"]), ["bugs"]);
});

test("CLI: an audits/coverage.json that is a symlink is refused (exit 1) and its target is left untouched", () => {
  const { dir, state } = cliFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "audit-record-outside-"));
  const target = path.join(outside, ".zshrc");
  fs.writeFileSync(target, "export PATH=/usr/bin\n");
  fs.mkdirSync(path.join(dir, "audits"));
  fs.symlinkSync(target, path.join(dir, "audits", "coverage.json"));
  const r = runCli(dir, state);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audits\/coverage\.json is a symlink — refusing to write the ledger through it/);
  assert.equal(fs.readFileSync(target, "utf8"), "export PATH=/usr/bin\n");
});

test("CLI: an audits folder that is a symlink is refused (exit 1) and nothing is written into its target", () => {
  const { dir, state } = cliFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "audit-record-outside-"));
  fs.symlinkSync(outside, path.join(dir, "audits"));
  const r = runCli(dir, state);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audits is a symlink — refusing to write the ledger through it/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("CLI: an unusable ledger is replaced by a fresh one holding only this run — invalid JSON, conflict markers, unknown schema, other scope", () => {
  // A seeded ledger that applyRun would otherwise carry forward: an R0 run, a docs entry on src/y.ts and a lastFull.
  const seeded = (over = {}) => serializeLedger({ ...ledgerOf({ "src/y.ts": { docs: entry({ tpl: "t:docs" }) } }, undefined, "2026-10-01"), ...over });
  const valid = seeded();
  const cases = {
    "invalid JSON": valid.slice(0, -10),
    "merge-conflict markers": `<<<<<<< HEAD\n${valid}=======\n${valid}>>>>>>> other\n`,
    "schema 99": seeded({ schema: 99 }),
    "a ledger for packages/api": seeded({ scope: "packages/api" }),
  };
  for (const [name, text] of Object.entries(cases)) {
    const { dir, state } = cliFixture();
    fs.mkdirSync(path.join(dir, "audits"));
    fs.writeFileSync(path.join(dir, "audits", "coverage.json"), text);
    const r = runCli(dir, state);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"));
    assert.equal(ledger.schema, 1, name);
    assert.equal(ledger.scope, ".", name);
    assert.equal(ledger.lastFull, null, name);
    assert.deepEqual(Object.keys(ledger.runs), [RUN], name);
    assert.deepEqual(kinds(ledger.entries), EXPECTED_KINDS, name);
  }
});

test("budgeted dispatch keeps deferred, changed and stale reads, dates listed files and counts five buckets", () => {
  const d = {
    ...dimOf({ changed: ["c", "huge"], dependents: ["dep"], sample: ["s", "t"], shards: [["huge"], ["c", "dep", "s", "t", "u", "v", "w", "old"]] }),
    unread: ["u", "v", "w"], stale: ["old"], deferred: ["later"],
  };
  const scope = scopeOf({ bugs: d }, { c: 10, huge: 13000, dep: 10, s: 10, t: 10, u: 10, v: 10, w: 10, old: 10, later: 10 });
  const ledger = ledgerOf({
    c: { bugs: entry() }, huge: { bugs: entry() }, dep: { bugs: entry({ v: "v:dep" }) },
    old: { bugs: entry({ v: "v:old", tpl: "old" }) }, later: { bugs: entry() },
  });
  const before = structuredClone(ledger);
  const spansByDim = spansOf({ bugs: { u: read(1, 1), huge: read(1, 6000), later: read(1, 10) } });
  const fresh = buildEntries({ scope, ledger, spansByDim, tier: "deep", currentVersions: current(scope) });
  const after = applyRun(ledger, fresh, scope, { full: false, inScope: new Map([["bugs", dimUniverse(scope, "bugs")]]) });
  for (const f of ["later", "c", "old"]) {
    assert.equal(fresh[f], undefined);
    assert.deepEqual(after.entries[f], before.entries[f]);
  }
  for (const f of ["u", "dep", "huge"]) assert.deepEqual([fresh[f].bugs.kind, fresh[f].bugs.date], ["listed", scope.date]);
  const stats = coverageStats(scope, fresh, after).bugs;
  assert.equal(stats.dispatched, 9);
  assert.equal(stats.neverCovered, 0);
  assert.equal(stats.changedNotRead, 2);
});

test("a changed file over 2 × SHARD_TARGET_LINES (8,000) with no qualifying read is listed; one of exactly 8,000 lines is not recorded", () => {
  const d = dimOf({ changed: ["big", "edge"], shards: [["big"], ["edge"]] });
  const scope = scopeOf({ bugs: d }, { big: 8001, edge: 8000 });
  const ledger = ledgerOf({ big: { bugs: entry() }, edge: { bugs: entry() } });
  const fresh = buildEntries({ scope, ledger, spansByDim: spansOf({ bugs: {} }), tier: "deep", currentVersions: current(scope) });
  assert.deepEqual([fresh.big?.bugs.kind, fresh.big?.bugs.date], ["listed", scope.date]);
  assert.equal(fresh.edge, undefined);
});

for (const deferred of [[], ["later"]]) {
  test("requested full preserves valid reads and only advances lastFull without deferral: " + deferred.length, () => {
    const d = { ...dimOf({ mode: "full", reason: "requested", shards: [["x"], ["big"]] }), unread: ["x", "big"], deferred };
    const scope = scopeOf({ bugs: d }, { x: 100, big: 13000, later: 5 });
    const ledger = ledgerOf({ x: { bugs: entry({ v: "v:x" }) }, big: { bugs: entry({ v: "v:big" }) } }, undefined, "2026-10-01");
    const fresh = buildEntries({ scope, ledger, spansByDim: spansOf({ bugs: {} }), tier: "deep", currentVersions: current(scope) });
    assert.deepEqual(fresh, {});
    const after = applyRun(ledger, fresh, scope, { full: true, inScope: new Map([["bugs", dimUniverse(scope, "bugs")]]) });
    for (const f of ["x", "big"]) assert.deepEqual(after.entries[f].bugs, entry({ v: "v:" + f }));
    assert.equal(after.lastFull, deferred.length ? "2026-10-01" : scope.date);
  });
}

// ── script dimensions ───────────────────────────────────────────────────────

const MANIFESTS = ["apps/a/package.json", "apps/b/package.json", "package.json"];
const scriptDim = (reason = "script-filed") => ({ ...dimOf({ mode: "full", reason, ledger: false, shards: null }), inScope: MANIFESTS });
const SCRIPT_STATS = { dispatched: null, read: 3, listed: 0, changedNotRead: 0, neverCovered: 0, oldestCoverage: null, readShare: 1 };
/** `cliFixture` with a dependencies entry added, or as its only dimension. */
function withScriptDim(opts, { alone = false, reason } = {}) {
  const f = cliFixture(opts);
  const dims = { ...(alone ? {} : f.scope.dims), dependencies: scriptDim(reason) };
  fs.writeFileSync(path.join(f.state, "scope.json"), JSON.stringify({ ...f.scope, dims }));
  return f;
}
const readStats = (state) => JSON.parse(fs.readFileSync(path.join(state, "coverage-stats.json"), "utf8"));

test("script dimension: every manifest counts as read on either tier, and it never enters the ledger", () => {
  const { dir, state } = withScriptDim();
  const r = runCli(dir, state);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readStats(state), { ...EXPECTED_STATS, dependencies: SCRIPT_STATS });
  const ledger = JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8"));
  assert.deepEqual(kinds(ledger.entries), EXPECTED_KINDS);
  const scope = scopeOf({ dependencies: scriptDim("quick tier") }, {});
  assert.deepEqual(coverageStats(scope, {}, ledgerOf({})), { dependencies: SCRIPT_STATS });
  assert.deepEqual(dimUniverse(scopeOf({ dependencies: scriptDim() }, { "x.ts": 1 }), "dependencies"), new Set(MANIFESTS));
});

test("script dimension whose census scope is unavailable gets every stat null, like any other", () => {
  const off = dimOf({ mode: "full", reason: "census unavailable for dependencies", ledger: false, shards: null });
  const stats = coverageStats(scopeOf({ dependencies: off }, {}), {}, ledgerOf({}));
  assert.deepEqual([stats.dependencies.read, stats.dependencies.readShare], [null, null]);
});

test("CLI: a run of only a script dimension leaves audits/coverage.json alone, absent or present", () => {
  for (const text of [null, serializeLedger(ledgerOf({ ".env": { security: entry({ tpl: "t:security" }) } }))]) {
    const { dir, state } = withScriptDim({}, { alone: true });
    const file = path.join(dir, "audits", "coverage.json");
    if (text !== null) {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, text);
    }
    const r = runCli(dir, state);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, text);
    assert.deepEqual(readStats(state), { dependencies: SCRIPT_STATS });
  }
});

test("a full run stays full beside a script dimension; a run of only a script dimension is not one", () => {
  const { dir, state } = withScriptDim({ reason: "requested" });
  assert.equal(runCli(dir, state).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8")).lastFull, "2026-11-30");
  const alone = withScriptDim({}, { alone: true });
  assert.equal(computeRecord(alone.dir, alone.state).after.lastFull, null);
});

test("the tier of a run of only a script dimension is read from its reason", () => {
  for (const [reason, tier] of [["quick tier", "quick"], ["script-filed", "deep"]]) {
    const { dir, state } = withScriptDim({}, { alone: true, reason });
    assert.equal(computeRecord(dir, state).tier, tier);
  }
});
