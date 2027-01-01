import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCensus } from "../census.mjs";
import { DEPENDENTS_DIMENSIONS, DIMENSIONS, isScriptDim, tierOf } from "../dimensions.mjs";
import { contentVersions, makeRunId, templateHash } from "../ledger.mjs";
import { computeScope, sampleOrder } from "../scope-plan.mjs";
import { makeTmpRepo } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCOPE_CLI = path.join(__dirname, "..", "scope.mjs");
const DIM_MD = fs.readFileSync(path.join(__dirname, "..", "references", "dimensions.md"), "utf8");
const NOW = new Date("2026-11-30T09:05:03Z");
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

function git(dir, ...args) {
  return execFileSync("git", [...GIT_ID, ...args], { cwd: dir, encoding: "utf8" }).trim();
}
function write(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}
function commitAll(dir, msg = "c") {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}
/** Fresh repo holding `files`; with git, committed. Returns { dir, head }. */
function makeRepo(files, { git: useGit = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-scope-")));
  write(dir, files);
  if (!useGit) return { dir, head: null };
  git(dir, "init", "-q");
  return { dir, head: commitAll(dir) };
}

/** Ledger entries covering `rels` × `dims` at their current content, all from `run`. */
function cover(dir, rels, dims, { run, tier = "deep", kind = "read", date = "2026-11-01", useGit = true } = {}) {
  const versions = contentVersions(dir, rels, { git: useGit });
  const entries = {};
  for (const rel of rels) {
    entries[rel] = {};
    for (const dim of dims) entries[rel][dim] = { v: versions.get(rel), tier, date, run, tpl: templateHash(DIM_MD, dim), kind };
  }
  return entries;
}
function mergeEntries(...parts) {
  const out = {};
  for (const part of parts) for (const [rel, byDim] of Object.entries(part)) out[rel] = { ...(out[rel] ?? {}), ...byDim };
  return out;
}
const ledgerOf = (runs, entries, scope = ".") => ({ ledger: { schema: 1, scope, lastFull: null, runs, entries } });

/** The dimensions an auditor reads for: the ones with buckets. */
const AUDITED = DIMENSIONS.filter((d) => !isScriptDim(d));
/** The audited dimensions that never get a `dependents` file. */
const NO_DEPENDENTS = ["architecture", "fe-be", "security"];

function scopeOf(dir, ledgerResult, opts = {}) {
  return computeScope({
    repoRoot: dir, census: opts.census ?? runCensus(dir), ledgerResult, tier: opts.tier ?? "deep", dims: opts.dims ?? DIMENSIONS,
    full: opts.full ?? false, dimensionsMd: opts.dimensionsMd ?? DIM_MD, now: NOW,
  });
}

const BASE = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
  "src/d.ts": "export const d = 4;\n",
  "src/a.test.ts": 'import { a } from "./a";\n',
  "docs/x.md": "See `src/a.ts`.\n",
  "README.md": "# r\n",
};

test("no ledger → every dim full with reason no coverage ledger, all scope in unread; full → requested", () => {
  const { dir } = makeRepo(BASE);
  const census = runCensus(dir);
  const s = scopeOf(dir, { missing: true }, { census });
  for (const dim of AUDITED) {
    assert.equal(s.dims[dim].mode, "full", dim);
    assert.equal(s.dims[dim].reason, "no coverage ledger", dim);
    assert.deepEqual(s.dims[dim].unread, census.scope[dim].files, dim);
    assert.deepEqual([s.dims[dim].dependents, s.dims[dim].sample, s.dims[dim].skipped], [[], [], []]);
  }
  const f = scopeOf(dir, ledgerOf({}, {}), { full: true, census });
  assert.equal(f.dims.bugs.reason, "requested");
  assert.equal(f.dims.bugs.mode, "full");
});

test("unusable ledger reasons", () => {
  const { dir } = makeRepo(BASE);
  assert.equal(scopeOf(dir, { unusable: "invalid JSON" }).dims.bugs.reason, "coverage ledger unreadable: invalid JSON");
  assert.equal(scopeOf(dir, { unusable: "scope differs" }).dims.bugs.reason, "coverage ledger scope differs");
});

test("census unavailable and quick tier shapes", () => {
  const { dir } = makeRepo(BASE);
  const census = runCensus(dir);
  const unavailable = (dim) => ({ mode: "full", reason: `census unavailable for ${dim}`, ledger: false, shards: null });
  const pick = (d) => ({ mode: d.mode, reason: d.reason, ledger: d.ledger, shards: d.shards });
  const sec = scopeOf(dir, { missing: true }, { census: { ...census, errors: { security: "boom" } } });
  assert.deepEqual(pick(sec.dims.security), unavailable("security"));
  assert.deepEqual([sec.dims.security.changed, sec.dims.security.sample], [[], []]);
  assert.equal(sec.dims.bugs.reason, "no coverage ledger");
  const db = scopeOf(dir, { missing: true }, { census: { ...census, errors: { db: "boom" } } });
  assert.deepEqual(pick(db.dims.db), unavailable("db"));
  assert.deepEqual(pick(db.dims.runtime), unavailable("runtime"));
  assert.equal(db.dims.security.ledger, true);
  const quick = scopeOf(dir, { missing: true }, { tier: "quick" });
  for (const dim of AUDITED) {
    assert.deepEqual(pick(quick.dims[dim]), { mode: "full", reason: "quick tier", ledger: true, shards: null }, dim);
    assert.deepEqual(quick.dims[dim].changed, [], dim);
    assert.deepEqual(quick.dims[dim].inScope, [...census.scope[dim].files].sort(), dim);
  }
  assert.notDeepEqual(quick.dims.docs.inScope, quick.dims.bugs.inScope);
  const deep = scopeOf(dir, { missing: true }, { census });
  for (const dim of AUDITED) assert.ok(!("inScope" in deep.dims[dim]), dim);
  assert.ok(!("inScope" in sec.dims.security));
});

test("each census error makes exactly its own dimensions unavailable: full, no ledger credit, no shards", () => {
  const { dir, head } = makeRepo(BASE);
  const census = runCensus(dir);
  const run = makeRunId(NOW, head);
  // Everything is covered, so a dimension that lost its row would come out as an ordinary delta.
  const ledger = ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, cover(dir, Object.keys(BASE), AUDITED, { run }));
  const rows = {
    walk: DIMENSIONS, inventory: DIMENSIONS, boundary: ["fe-be"], db: ["db", "runtime"], meta: ["runtime"], tests: ["tests"], docs: ["docs"],
    security: ["security"], deadCode: [],
  };
  for (const [key, expected] of Object.entries(rows)) {
    const { dims } = scopeOf(dir, ledger, { census: { ...census, errors: { [key]: "boom" } } });
    const off = DIMENSIONS.filter((dim) => dims[dim].reason === `census unavailable for ${dim}`);
    assert.deepEqual(off, DIMENSIONS.filter((dim) => expected.includes(dim)), key);
    for (const dim of off) assert.deepEqual([dims[dim].mode, dims[dim].ledger, dims[dim].shards], ["full", false, null], `${key}: ${dim}`);
    for (const dim of AUDITED.filter((d) => !off.includes(d))) assert.equal(dims[dim].mode, "delta", `${key}: ${dim}`);
  }
});

test("an unstaged deletion is in no dimension's buckets or shards and not in versions", () => {
  const { dir, head } = makeRepo(BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(BASE), DIMENSIONS, { run });
  fs.rmSync(path.join(dir, "src", "d.ts"));
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries));
  for (const dim of AUDITED) {
    const d = s.dims[dim];
    for (const key of ["changed", "dependents", "unread", "stale", "sample", "skipped", "deferred"]) assert.ok(!d[key].includes("src/d.ts"), `${dim}.${key}`);
    assert.ok(!(d.shards ?? []).flat().includes("src/d.ts"), `${dim}.shards`);
  }
  assert.ok(!("src/d.ts" in s.versions));
  assert.ok(s.dims.bugs.skipped.includes("src/a.ts") || s.dims.bugs.sample.includes("src/a.ts") || s.dims.bugs.dependents.includes("src/a.ts"));
});

test("a tracked file with a newline in its name does not stop the scope: it is left out, its neighbour is planned", () => {
  const { dir } = makeRepo({ "docs/a\nb.md": "x\n", "docs/c.md": "x\n" });
  const s = scopeOf(dir, { missing: true }, { dims: ["docs"] });
  assert.deepEqual(s.versions, { "docs/c.md": "587be6b4c3f93f93c489c0111bba5596147a26cb" });
});

test("only edited reads are changed, new files are unread and old templates or quick reads are stale", () => {
  const { dir, head } = makeRepo({ ...BASE, "src/e.ts": "export const e = 5;\n" });
  const run = makeRunId(NOW, head);
  const entries = mergeEntries(
    cover(dir, ["src/a.ts", "src/b.ts", "src/d.ts"], ["bugs"], { run }),
    cover(dir, ["src/e.ts"], ["bugs"], { run, tier: "quick" }),
  );
  entries["src/b.ts"].bugs.tpl = "stale-template";
  write(dir, { "src/d.ts": "export const d = 44;\n", "src/new.ts": "export const n = 0;\n" });
  commitAll(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs"] });
  assert.equal(s.dims.bugs.mode, "delta");
  assert.deepEqual(s.dims.bugs.changed, ["src/d.ts"]);
  assert.deepEqual(s.dims.bugs.unread, ["src/new.ts"]);
  assert.deepEqual(s.dims.bugs.stale, ["src/b.ts", "src/e.ts"]);
  assert.ok(!s.dims.bugs.changed.includes("src/a.ts"));
});

test("dependents: importer, paired test, doc naming the file — cross-dimension", () => {
  const { dir, head } = makeRepo(BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(BASE), DIMENSIONS, { run });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries));
  assert.deepEqual(s.dims.bugs.changed, ["src/a.ts"]);
  assert.deepEqual(s.dims.bugs.dependents, ["src/b.ts"]);
  assert.deepEqual(s.dims.docs.dependents, ["docs/x.md"]);
  assert.ok(s.dims.tests.dependents.includes("src/a.test.ts"));
  assert.ok(!s.dims.bugs.dependents.includes("src/d.ts"));
});

test("DEPENDENTS_DIMENSIONS: every audited dimension but architecture, fe-be and security, in DIMENSIONS order", () => {
  assert.deepEqual(DEPENDENTS_DIMENSIONS, ["db", "runtime", "tests", "docs", "bugs"]);
  assert.deepEqual(DEPENDENTS_DIMENSIONS, AUDITED.filter((d) => !NO_DEPENDENTS.includes(d)));
});

/** BASE with a React manifest in src/, which puts a.ts and its importer b.ts in fe-be's scope too: none of the three passes for having no files. */
const FE_BASE = { ...BASE, "src/package.json": '{ "dependencies": { "react": "19.0.0" } }\n' };

test("no dependents for architecture, fe-be and security: an importer of a changed file is sampled or skipped, the changed file is still read", () => {
  const { dir, head } = makeRepo(FE_BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(FE_BASE), DIMENSIONS, { run });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  const census = runCensus(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { census });
  assert.deepEqual(s.dims.bugs.dependents, ["src/b.ts"]);
  for (const dim of NO_DEPENDENTS) {
    const d = s.dims[dim];
    assert.equal(d.mode, "delta", dim);
    assert.deepEqual(d.dependents, [], dim);
    for (const rel of ["src/a.ts", "src/b.ts"]) assert.ok(census.scope[dim].files.includes(rel), `${dim} has ${rel} in scope`);
    assert.ok(d.changed.includes("src/a.ts"), dim);
    assert.ok([...d.sample, ...d.skipped].includes("src/b.ts"), dim);
    for (const bucket of ["changed", "unread", "stale", "deferred"]) assert.ok(!d[bucket].includes("src/b.ts"), `${dim}.${bucket}`);
  }
});

test("no dependents for architecture, fe-be and security on an unknown baseline either; bugs still takes every file with an edge", () => {
  const { dir, head } = makeRepo(FE_BASE);
  const run = "20261101T000000-x";
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: true } }, cover(dir, Object.keys(FE_BASE), DIMENSIONS, { run })));
  assert.deepEqual(s.dims.bugs.dependents, ["src/a.ts", "src/b.ts"]);
  for (const dim of NO_DEPENDENTS) {
    assert.equal(s.dims[dim].mode, "delta", dim);
    assert.deepEqual(s.dims[dim].dependents, [], dim);
    assert.ok([...s.dims[dim].sample, ...s.dims[dim].skipped].includes("src/b.ts"), dim);
  }
});

test("architecture alone: an importer of a changed file waits its turn in the sample, oldest review first", () => {
  const hundred = "// filler\n".repeat(99);
  const files = { "src/a.ts": "export const a = 1;\n", "src/b.ts": `import { a } from "./a";\n${hundred}`, "src/c.ts": `import { a } from "./a";\n${hundred}` };
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  const entries = mergeEntries(
    cover(dir, ["src/a.ts", "src/b.ts"], ["architecture"], { run, date: "2026-11-01" }), cover(dir, ["src/c.ts"], ["architecture"], { run, date: "2026-10-01" }),
  );
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  const d = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["architecture"] }).dims.architecture;
  assert.deepEqual([d.changed, d.dependents, d.sample, d.skipped], [["src/a.ts"], [], ["src/c.ts"], ["src/b.ts"]]);
  assert.equal(d.sampleOldest, "2026-10-01");
});

test("dependents: an uncommitted edit to a tracked file, staged or not, and an untracked file each make a dependent", () => {
  const files = { ...BASE, "src/c.ts": 'import { d } from "./d";\n', "src/w.ts": 'import { late } from "./late";\n' };
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(files), ["bugs"], { run });
  write(dir, { "src/a.ts": "export const a = 2;\n", "src/d.ts": "export const d = 5;\n", "src/late.ts": "export const late = 1;\n" });
  git(dir, "add", "src/d.ts");
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs"] });
  assert.equal(s.commit, head, "nothing was committed");
  assert.deepEqual(s.dims.bugs.changed, ["src/a.ts", "src/d.ts"]);
  // The census lists tracked files only, so late.ts itself is in no bucket; the file that imports it still is.
  assert.deepEqual(s.dims.bugs.unread, []);
  assert.deepEqual(s.dims.bugs.dependents, ["src/b.ts", "src/c.ts", "src/w.ts"]);
});

test("dependents: an importer that names a dotted file without its extension", () => {
  const files = {
    ...BASE,
    "src/agents.client.ts": "export const client = 1;\n",
    "src/agents.module.ts": 'import { client } from "./agents.client";\nexport const m = client;\n',
  };
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(files), ["bugs"], { run });
  write(dir, { "src/agents.client.ts": "export const client = 2;\n" });
  commitAll(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs"] });
  assert.deepEqual(s.dims.bugs.changed, ["src/agents.client.ts"]);
  assert.ok(s.dims.bugs.dependents.includes("src/agents.module.ts"), JSON.stringify(s.dims.bugs));
});

test("dependents: an importer whose only edge is `..`, the parent folder's index file", () => {
  const files = { ...BASE, "src/index.ts": "export const i = 1;\n", "src/deep/x.ts": 'import { i } from "..";\nexport const x = i;\n' };
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(files), ["bugs"], { run });
  write(dir, { "src/index.ts": "export const i = 2;\n" });
  commitAll(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs"] });
  assert.deepEqual(s.dims.bugs.changed, ["src/index.ts"]);
  assert.deepEqual(s.dims.bugs.dependents, ["src/deep/x.ts"]);
});

test("dependents: a doc naming a deleted file, and a doc naming a renamed-away file", () => {
  const files = { ...BASE, "src/gone.ts": "export const g = 1;\n", "docs/y.md": "Uses `src/gone.ts`.\n", "docs/ü file.md": "# u\n", "docs/z.md": "See [u](<ü file.md>).\n" };
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(files), ["docs"], { run });
  fs.rmSync(path.join(dir, "src", "gone.ts"));
  git(dir, "mv", "docs/ü file.md", "docs/u.md");
  commitAll(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["docs"] });
  assert.ok(s.dims.docs.dependents.includes("docs/y.md"), JSON.stringify(s.dims.docs));
  assert.ok(s.dims.docs.dependents.includes("docs/z.md"), JSON.stringify(s.dims.docs));
  assert.ok(s.dims.docs.unread.includes("docs/u.md"));
});

test("dependents: a doc's root-relative link is an edge; a mailto: link is not", () => {
  const files = { ...BASE, "docs/r.md": "See [a](/src/a.ts).\n", "docs/m.md": "[mail](mailto:src/a.ts)\n" };
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(files), ["docs"], { run });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["docs"] });
  assert.ok(s.dims.docs.dependents.includes("docs/r.md"), JSON.stringify(s.dims.docs));
  assert.ok(!s.dims.docs.dependents.includes("docs/m.md"), JSON.stringify(s.dims.docs));
  assert.ok(!s.dims.docs.changed.includes("docs/m.md"), JSON.stringify(s.dims.docs));
});

test("dependents use each dependent's own coverage commit", () => {
  const files = { "src/a.ts": "export const a = 1;\n", "src/b.ts": 'import { a } from "./a";\n', "src/c.ts": 'import { a } from "./a";\n', "src/d.ts": "export const d = 4;\n" };
  const { dir, head: c1 } = makeRepo(files);
  const r1 = makeRunId(new Date("2026-11-01T00:00:00Z"), c1);
  const e1 = cover(dir, ["src/b.ts", "src/d.ts"], ["bugs"], { run: r1 });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  const c2 = commitAll(dir);
  const r2 = makeRunId(new Date("2026-11-02T00:00:00Z"), c2);
  const e2 = cover(dir, ["src/a.ts", "src/c.ts"], ["bugs"], { run: r2, date: "2026-11-02" });
  const runs = { [r1]: { date: "2026-11-01", commit: c1, dirty: false }, [r2]: { date: "2026-11-02", commit: c2, dirty: false } };
  const s = scopeOf(dir, ledgerOf(runs, mergeEntries(e1, e2)), { dims: ["bugs"] });
  assert.deepEqual(s.dims.bugs.changed, []);
  assert.deepEqual(s.dims.bugs.dependents, ["src/b.ts"]);
  assert.ok([...s.dims.bugs.sample, ...s.dims.bugs.skipped].includes("src/c.ts"));
  assert.ok([...s.dims.bugs.sample, ...s.dims.bugs.skipped].includes("src/d.ts"));
});

test("a ledger row whose commit is a git option plans like an unknown commit and writes nothing", () => {
  const { dir } = makeRepo(BASE);
  const victim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "scope-victim-")), "victim.txt");
  write(path.dirname(victim), { "victim.txt": "keep me\n" });
  const run = "20261101T000000-x";
  const entries = cover(dir, Object.keys(BASE), ["bugs"], { run });
  const plan = (commit) => scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit, dirty: false } }, entries), { dims: ["bugs"] }).dims.bugs;
  assert.deepEqual(plan(`--output=${victim}`), plan("deadbeef".repeat(5)));
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n");
});

test("unreachable coverage commit or a dirty run → the would-be dependent goes to dependents", () => {
  const { dir, head } = makeRepo(BASE);
  for (const row of [{ date: "2026-11-01", commit: "deadbeef".repeat(5), dirty: false }, { date: "2026-11-01", commit: head, dirty: true }]) {
    const run = "20261101T000000-x";
    const s = scopeOf(dir, ledgerOf({ [run]: row }, cover(dir, Object.keys(BASE), ["bugs"], { run })), { dims: ["bugs"] });
    assert.ok(s.dims.bugs.dependents.includes("src/b.ts"), JSON.stringify(row));
    assert.ok([...s.dims.bugs.sample, ...s.dims.bugs.skipped].includes("src/d.ts"), "a file with no dependency edge is not a would-be dependent");
  }
});

test("unknown baseline: a source and its test paired by name only (no import) both go to dependents", () => {
  const files = { ...BASE, "src/p.ts": "export const p = 1;\n", "src/p.test.ts": "// pairs by name only\n" };
  const { dir, head } = makeRepo(files);
  const run = "20261101T000000-x";
  const row = { date: "2026-11-01", commit: head, dirty: true };
  const s = scopeOf(dir, ledgerOf({ [run]: row }, cover(dir, Object.keys(files), ["tests"], { run })), { dims: ["tests"] });
  assert.ok(s.dims.tests.dependents.includes("src/p.ts"), JSON.stringify(s.dims.tests));
  assert.ok(s.dims.tests.dependents.includes("src/p.test.ts"), JSON.stringify(s.dims.tests));
  assert.ok(!s.dims.tests.dependents.includes("src/d.ts"), JSON.stringify(s.dims.tests));
});

test("non-git repo: dependents diff against the run's version snapshot", () => {
  const { dir } = makeRepo(BASE, { git: false });
  const run = makeRunId(NOW, null);
  const snapshot = Object.fromEntries(contentVersions(dir, Object.keys(BASE), { git: false }));
  const entries = cover(dir, Object.keys(BASE), ["bugs"], { run, useGit: false });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  const s = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: null, dirty: false, snapshot } }, entries), { dims: ["bugs"] });
  assert.equal(s.commit, null);
  assert.match(s.runId, /-nogit$/);
  assert.deepEqual(s.dims.bugs.changed, ["src/a.ts"]);
  assert.deepEqual(s.dims.bugs.dependents, ["src/b.ts"]);
});

test("git flag: true in a work tree with no commits and in a committed repo, false outside git", () => {
  const { dir: noCommit } = makeRepo(BASE, { git: false });
  git(noCommit, "init", "-q");
  const a = scopeOf(noCommit, { missing: true }, { dims: ["bugs"] });
  assert.equal(a.commit, null);
  assert.equal(a.git, true);

  const { dir: plain } = makeRepo(BASE, { git: false });
  assert.equal(scopeOf(plain, { missing: true }, { dims: ["bugs"] }).git, false);

  const { dir: committed } = makeRepo(BASE);
  assert.equal(scopeOf(committed, { missing: true }, { dims: ["bugs"] }).git, true);
});

function sampleRepo(spec) {
  const files = Object.fromEntries(spec.map(([rel, lines]) => [rel, (rel === "x.ts" ? "x\n" : "x".repeat(200) + "\n").repeat(lines)]));
  const { dir, head } = makeRepo(files);
  const run = makeRunId(NOW, head);
  let entries = {};
  for (const [rel, , date = "2026-11-01", kind = "read"] of spec) entries = mergeEntries(entries, cover(dir, [rel], ["bugs"], { run, date, kind }));
  return scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { dims: ["bugs"] }).dims.bugs;
}

test("sample: the crossing file is included (10 × 100 lines → 2)", () => {
  const d = sampleRepo(Array.from({ length: 10 }, (_, i) => [`f${i}.ts`, 100]));
  assert.deepEqual(d.sample, ["f0.ts", "f1.ts"]);
  assert.equal(d.skipped.length, 8);
  assert.equal(d.sampleOldest, "2026-11-01");
});

test("sample: lines, not bytes or file count", () => {
  // Oldest first: a, b, x, c. 15% of the 330 lines is 49.5, so x is the crossing file. By file count (15% of 4) or by bytes (x's lines are short, so
  // 15% of the bytes is under a's 2,010) the sample would stop at a.
  const spec = [["a.ts", 10, "2026-10-01"], ["b.ts", 10, "2026-10-02"], ["x.ts", 300, "2026-10-03"], ["c.ts", 10]];
  const d = sampleRepo(spec);
  assert.deepEqual(d.sample, ["a.ts", "b.ts", "x.ts"]);
  assert.deepEqual(d.skipped, ["c.ts"]);
  assert.equal(d.sampleOldest, "2026-10-01");
});

test("sample: one 5-line file → 1; empty rest → empty, sampleOldest null", () => {
  assert.deepEqual(sampleRepo([["only.ts", 5]]).sample, ["only.ts"]);
  const { dir } = makeRepo({ "src/a.ts": "1\n" });
  const d = scopeOf(dir, ledgerOf({}, {}), { dims: ["bugs"] }).dims.bugs;
  assert.deepEqual(d.unread, ["src/a.ts"]);
  assert.deepEqual(d.sample, []);
  assert.equal(d.sampleOldest, null);
});

/** `lines` lines of `width` bytes each, the newline included. */
const block = (lines, width) => `${"x".repeat(width - 1)}\n`.repeat(lines);

test("docs shards are sized by bytes; every other dimension's by lines, and scope.json keeps the real line counts", () => {
  const docs = ["docs/a.md", "docs/b.md", "docs/c.md"];
  const code = ["src/a.ts", "src/b.ts", "src/c.ts"];
  const { dir } = makeRepo(Object.fromEntries([...docs, ...code].map((rel) => [rel, block(1500, 80)])));
  const s = scopeOf(dir, { missing: true });
  assert.ok(s.dims.docs.shards.length > 1);
  assert.deepEqual(s.dims.docs.shards.flat(), docs);
  for (const shard of s.dims.docs.shards) assert.ok(shard.reduce((n, rel) => n + s.bytes[rel], 0) <= 208000, `${shard} holds more than 208,000 bytes`);
  for (const rel of docs) assert.deepEqual([s.lines[rel], s.bytes[rel]], [1500, 120000]);
  // The same sizes in source files: two of 1,500 lines share a shard, as their line counts allow.
  assert.deepEqual(s.dims.bugs.shards, [["src/a.ts", "src/b.ts"], ["src/c.ts"]]);
});

test("a delta run sizes docs shards by bytes too", () => {
  const docs = ["docs/a.md", "docs/b.md", "docs/c.md"];
  const { dir, head } = makeRepo(Object.fromEntries(docs.map((rel) => [rel, block(1500, 80)])));
  const s = scopeOf(dir, ledgerOf({ [makeRunId(NOW, head)]: { date: "2026-11-01", commit: head, dirty: false } }, {}), { dims: ["docs"] });
  assert.equal(s.dims.docs.mode, "delta");
  assert.deepEqual(s.dims.docs.shards, docs.map((rel) => [rel]));
});

test("one doc above 208,000 bytes gets a shard of its own, though its lines would leave room for others", () => {
  const { dir } = makeRepo({ "docs/a.md": "# a\n", "docs/big.md": block(2700, 80), "docs/c.md": "# c\n" });
  const s = scopeOf(dir, { missing: true }, { dims: ["docs"] });
  assert.equal(s.bytes["docs/big.md"], 216000);
  assert.deepEqual(s.dims.docs.shards, [["docs/a.md"], ["docs/big.md"], ["docs/c.md"]]);
});

test("sampleOrder: listed before read, then date ascending, then path", () => {
  const entries = {
    "r1.ts": { kind: "read", date: "2026-10-01" },
    "r2.ts": { kind: "read", date: "2026-10-02" },
    "l2.ts": { kind: "listed", date: "2026-10-05" },
    "l1.ts": { kind: "listed", date: "2026-10-05" },
    "b.ts": { kind: "read", date: "2026-10-01" },
  };
  assert.deepEqual(sampleOrder(["r2.ts", "l2.ts", "r1.ts", "l1.ts", "b.ts"], (rel) => entries[rel]), ["l1.ts", "l2.ts", "b.ts", "r1.ts", "r2.ts"]);
});

test("buckets are disjoint and their union is the dimension's scope; same inputs with shuffled ledger keys → same Scope", () => {
  const { dir, head } = makeRepo(BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(BASE), DIMENSIONS, { run });
  write(dir, { "src/a.ts": "export const a = 2;\n", "src/n.ts": "export const n = 1;\n" });
  commitAll(dir);
  const runs = { [run]: { date: "2026-11-01", commit: head, dirty: false } };
  const census = runCensus(dir);
  const s = scopeOf(dir, ledgerOf(runs, entries), { census });
  for (const dim of AUDITED) {
    const d = s.dims[dim];
    const all = [...d.changed, ...d.dependents, ...d.unread, ...d.stale, ...d.deferred, ...d.sample, ...d.skipped];
    assert.equal(new Set(all).size, all.length, dim);
    assert.deepEqual([...all].sort(), census.scope[dim].files, dim);
  }
  const shuffled = Object.fromEntries(Object.entries(entries).reverse().map(([rel, byDim]) => [rel, Object.fromEntries(Object.entries(byDim).reverse())]));
  assert.deepEqual(scopeOf(dir, ledgerOf(runs, shuffled), { census }), s);
});

test("computeScope returns the tier it planned, and the CLI writes it", () => {
  const { dir } = makeRepo(BASE);
  for (const tier of ["quick", "deep"]) {
    assert.equal(scopeOf(dir, { missing: true }, { tier }).tier, tier);
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
    const r = spawnSync(process.execPath, [SCOPE_CLI, dir, "--state", state, "--tier", tier, "--dims", "bugs"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8")).tier, tier);
  }
});

test("tierOf: the recorded tier wins; a scope written without one is quick when a dimension carries the quick reason", () => {
  const dims = (...reasons) => Object.fromEntries(reasons.map((reason, i) => [`d${i}`, { reason }]));
  assert.equal(tierOf({ tier: "quick", dims: dims("script-filed") }), "quick");
  assert.equal(tierOf({ tier: "deep", dims: dims("quick tier") }), "deep");
  assert.equal(tierOf({ dims: dims("no coverage ledger", "quick tier") }), "quick");
  assert.equal(tierOf({ dims: dims("script-filed") }), "deep");
});

test("CLI writes scope.json once; a rerun after coverage.json changes does not recompute", () => {
  const { dir } = makeRepo(BASE);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
  const args = [SCOPE_CLI, dir, "--state", state, "--tier", "deep", "--dims", "bugs,docs"];
  const r1 = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(r1.status, 0, r1.stderr);
  const file = path.join(state, "scope.json");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const key of ["runId", "commit", "date", "dirty", "versions", "bytes", "lines", "tpl", "dims"]) assert.ok(key in s, key);
  assert.deepEqual(Object.keys(s.dims), ["bugs", "docs"]);
  assert.equal(s.dims.bugs.reason, "no coverage ledger");
  const mtime = fs.statSync(file).mtimeMs;
  fs.mkdirSync(path.join(dir, "audits"), { recursive: true });
  fs.writeFileSync(path.join(dir, "audits", "coverage.json"), "{}");
  const r2 = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), file);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
});

test("package scope: reads packages/api/audits/coverage.json with package-relative keys; a whole-repo ledger there is unusable", () => {
  const files = {};
  for (const [rel, content] of Object.entries(BASE)) {
    files[`packages/api/${rel}`] = content;
    files[`packages/web/${rel}`] = content;
  }
  const { dir: root, head } = makeRepo(files);
  const pkg = path.join(root, "packages", "api");
  const run = makeRunId(NOW, head);
  const ledger = (scope) => ({ schema: 1, scope, lastFull: null, runs: { [run]: { date: "2026-11-01", commit: head, dirty: false } },
    entries: cover(pkg, ["src/a.ts", "src/b.ts", "src/d.ts"], ["bugs"], { run }) });
  fs.mkdirSync(path.join(pkg, "audits"));
  fs.writeFileSync(path.join(pkg, "audits", "coverage.json"), JSON.stringify(ledger("packages/api")));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
  const r = spawnSync(process.execPath, [SCOPE_CLI, pkg, "--state", state, "--tier", "deep", "--dims", "bugs"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  assert.equal(s.scopePath, "packages/api");
  assert.equal(s.dims.bugs.mode, "delta");
  assert.deepEqual(s.dims.bugs.changed, []);
  assert.deepEqual([...s.dims.bugs.sample, ...s.dims.bugs.skipped].sort(), ["src/a.ts", "src/b.ts", "src/d.ts"]);
  fs.writeFileSync(path.join(pkg, "audits", "coverage.json"), JSON.stringify(ledger(".")));
  const state2 = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
  spawnSync(process.execPath, [SCOPE_CLI, pkg, "--state", state2, "--tier", "deep", "--dims", "bugs"], { encoding: "utf8" });
  assert.equal(JSON.parse(fs.readFileSync(path.join(state2, "scope.json"), "utf8")).dims.bugs.reason, "coverage ledger scope differs");
});

test("dirty ignores the run's own audits/ files and tracked edits outside the audited package; an edit inside it still counts", () => {
  const files = { "audits/coverage.json": "{}\n", "audits/2026-11-29-audit.md": "# old\n" };
  for (const [rel, content] of Object.entries(BASE)) {
    files[`packages/api/${rel}`] = content;
    files[`packages/web/${rel}`] = content;
  }
  files["packages/api/audits/coverage.json"] = "{}\n";
  const { dir: root } = makeRepo(files);
  const pkg = path.join(root, "packages", "api");
  const none = { ledger: null, missing: true };
  // A previous /audit left its ledger and report uncommitted, at the root and in the package.
  fs.writeFileSync(path.join(root, "audits", "coverage.json"), '{"x":1}\n');
  fs.writeFileSync(path.join(pkg, "audits", "coverage.json"), '{"x":1}\n');
  assert.equal(scopeOf(root, none, { dims: ["bugs"] }).dirty, false, "root run, only audits/ modified");
  // WIP in the sibling package does not dirty a run on packages/api.
  fs.writeFileSync(path.join(root, "packages", "web", "src", "a.ts"), "export const a = 2;\n");
  assert.equal(scopeOf(pkg, none, { dims: ["bugs"] }).dirty, false, "package run, edit only in packages/web");
  assert.equal(scopeOf(root, none, { dims: ["bugs"] }).dirty, true, "root run sees the packages/web edit");
  fs.writeFileSync(path.join(pkg, "src", "a.ts"), "export const a = 3;\n");
  assert.equal(scopeOf(pkg, none, { dims: ["bugs"] }).dirty, true, "package run, edit inside packages/api");
});

test("CLI: an unknown flag → exit 2 with usage, writes nothing", () => {
  const { dir } = makeTmpRepo();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
  const r = spawnSync(process.execPath, [SCOPE_CLI, dir, "--state", state, "--tier", "deep", "--bogus", "x"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: scope\.mjs/);
  assert.ok(!fs.existsSync(path.join(state, "scope.json")));
});

test("CLI: a --tier that is missing or neither quick nor deep → exit 2 with usage, writes nothing", () => {
  const { dir } = makeTmpRepo();
  for (const tier of [[], ["--tier", "Quick"], ["--tier", "full"]]) {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
    const r = spawnSync(process.execPath, [SCOPE_CLI, dir, "--state", state, ...tier, "--dims", "bugs"], { encoding: "utf8" });
    assert.equal(r.status, 2, tier.join(" "));
    assert.match(r.stderr, /^usage: scope\.mjs/);
    assert.ok(!fs.existsSync(path.join(state, "scope.json")), tier.join(" "));
  }
});

test("CLI: --dims naming an unknown dimension → exit 2 naming it, writes nothing", () => {
  const { dir } = makeTmpRepo();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
  const r = spawnSync(process.execPath, [SCOPE_CLI, dir, "--state", state, "--tier", "deep", "--dims", "bugs,test"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^unknown dimension\(s\): test\n/);
  assert.ok(!fs.existsSync(path.join(state, "scope.json")));
});

test("CLI: --full is a boolean, so the flag after it is still read", () => {
  const { dir } = makeTmpRepo();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
  const r = spawnSync(process.execPath, [SCOPE_CLI, dir, "--full", "--state", state, "--tier", "deep", "--dims", "bugs,docs"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
  for (const dim of ["bugs", "docs"]) assert.deepEqual([s.dims[dim].mode, s.dims[dim].reason], ["full", "requested"], dim);
});

// --- a planned doc that is not current is always re-read (docs-sync plan) ---------------------------------------------------------------------------

/** Two docs, both validly covered for `docs` at their present content; `states` gives each doc's census `sync.state` (omitted → no `sync` key). */
function syncScope(states) {
  const { dir, head } = makeRepo({ "docs/a.md": "# a\n", "docs/b.md": "# b\n", "src/x.ts": "export const x = 1;\n" });
  const run = makeRunId(NOW, head);
  const census = runCensus(dir);
  for (const d of census.docs.docs) if (states[d.path]) d.sync = { state: states[d.path], sources: [] };
  const entries = cover(dir, ["docs/a.md", "docs/b.md"], ["docs"], { run });
  return scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { census, dims: ["docs"] }).dims.docs;
}

test("docs-sync: a stale planned doc is changed though the ledger covers its content; a current one follows the ledger", () => {
  const docs = syncScope({ "docs/a.md": "stale", "docs/b.md": "current" });
  assert.equal(docs.mode, "delta");
  assert.ok(docs.changed.includes("docs/a.md"));
  assert.ok(!docs.changed.includes("docs/b.md"));
  assert.ok(docs.sample.includes("docs/b.md") || docs.skipped.includes("docs/b.md"));
});

for (const state of ["unstamped", "untracked", "baseline-missing", "no-sources"]) {
  test(`docs-sync: a planned doc in state ${state} is always changed`, () => {
    assert.ok(syncScope({ "docs/a.md": state, "docs/b.md": "current" }).changed.includes("docs/a.md"));
  });
}

test("docs-sync: without sync (no plan) both covered docs follow the ledger", () => {
  const docs = syncScope({});
  assert.ok(!docs.changed.includes("docs/a.md"));
  assert.ok(!docs.changed.includes("docs/b.md"));
});

test("docs-sync: an over-budget current planned doc is changed though the ledger covers it; a within-budget one is not", () => {
  const { dir, head } = makeRepo({ "docs/a.md": "# a\n", "docs/b.md": "# b\n", "src/x.ts": "export const x = 1;\n" });
  const run = makeRunId(NOW, head);
  const census = runCensus(dir);
  for (const d of census.docs.docs) d.sync = { state: "current", sources: [] };
  census.docs.docs.find((d) => d.path === "docs/a.md").overBudget = true;
  const entries = cover(dir, ["docs/a.md", "docs/b.md"], ["docs"], { run });
  const docs = scopeOf(dir, ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries), { census, dims: ["docs"] }).dims.docs;
  assert.ok(docs.changed.includes("docs/a.md"));
  assert.ok(!docs.changed.includes("docs/b.md"));
});

test("listed files stay unread even when their import changes", () => {
  const { dir, head } = makeRepo(BASE);
  const run = makeRunId(NOW, head);
  const entries = cover(dir, Object.keys(BASE), ["bugs"], { run, kind: "listed" });
  write(dir, { "src/a.ts": "export const a = 2;\n" });
  commitAll(dir);
  const d = scopeOf(dir, ledgerOf({ [run]: { commit: head, dirty: false } }, entries), { dims: ["bugs"] }).dims.bugs;
  assert.deepEqual(d.unread, ["src/a.ts", "src/b.ts", "src/d.ts"]);
});

test("db accepts listed coverage only while the file is a non-hit", () => {
  const { dir, head } = makeRepo({ "a.ts": "export const a = 1;\n" });
  const run = makeRunId(NOW, head);
  const entries = cover(dir, ["a.ts"], ["db"], { run, kind: "listed" });
  const scope = () => scopeOf(dir, ledgerOf({ [run]: { commit: head, dirty: false } }, entries), { dims: ["db"] }).dims.db;
  const before = scope();
  assert.deepEqual([...before.sample, ...before.skipped], ["a.ts"]);
  write(dir, { "a.ts": "const q = `SELECT x FROM y`;\n" });
  const after = scope();
  assert.deepEqual(after.hits, ["a.ts"]);
  assert.deepEqual(after.unread, ["a.ts"]);
});

for (const dim of ["runtime", "security"]) {
  test(`${dim}: a listed file no keyword matches is unread and dispatched, like in any dimension that reads its whole scope`, () => {
    const { dir, head } = makeRepo({ "a.ts": "export const a = 1;\n".repeat(5), "b.ts": "export const b = 1;\n".repeat(7) });
    const run = makeRunId(NOW, head);
    const entries = cover(dir, ["a.ts", "b.ts"], [dim], { run, kind: "listed" });
    const d = scopeOf(dir, ledgerOf({ [run]: { commit: head, dirty: false } }, entries), { dims: [dim] }).dims[dim];
    assert.deepEqual(d.unread, ["a.ts", "b.ts"]);
    assert.deepEqual(d.shards, [["a.ts", "b.ts"]]);
    assert.deepEqual([d.hits, d.sample, d.skipped], [[], [], []]);
  });
}

test("security charges an unmatched file its lines: ten files of 4,000 lines fill nine shards and defer the tenth", () => {
  const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.ts`, "x\n".repeat(4000)]));
  const { dir } = makeRepo(files);
  const d = scopeOf(dir, { missing: true }, { dims: ["security"] }).dims.security;
  assert.deepEqual(d.unread, Object.keys(files).slice(0, 9));
  assert.deepEqual(d.deferred, ["f9.ts"]);
});

for (const full of [false, true]) {
  test(full ? "full ignores coverage but respects the ceiling" : "#223 old rubric puts current content in stale under the ceiling", () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["f" + i + ".ts", "x\n".repeat(1000)]));
    const { dir, head } = makeRepo(files);
    const entries = cover(dir, Object.keys(files), ["bugs"], { run: "prior" });
    if (!full) for (const row of Object.values(entries)) row.bugs.tpl = "127df684";
    const s = scopeOf(dir, ledgerOf({ prior: { commit: head, dirty: false } }, entries), { dims: ["bugs"], full });
    const d = s.dims.bugs;
    assert.deepEqual(d.changed, []);
    assert.deepEqual(d[full ? "unread" : "stale"], Object.keys(files).sort().slice(0, 36));
    assert.deepEqual(d.deferred, Object.keys(files).sort().slice(36));
    assert.equal(d.shards.length, 9);
    assert.equal(d.shards.flat().reduce((n, rel) => n + s.lines[rel], 0), 36000);
  });
}

for (const size of [3000, 4000]) {
  test("unread order puts missing before oldest listed at " + size + " lines", () => {
    // 7 × 4,000 + 1,000 changed lines leave 7,000 of the ceiling, and the 1,000-line c8 shares a shard with m.mjs when it is 3,000 lines.
    const changed = ["c1.mjs", "c2.mjs", "c3.mjs", "c4.mjs", "c5.mjs", "c6.mjs", "c7.mjs", "c8.mjs"];
    const sizeOf = (f) => (f === "c8.mjs" ? 1000 : changed.includes(f) ? 4000 : size);
    const files = Object.fromEntries([...changed, "a.mjs", "m.mjs", "z.mjs"].map((f) => [f, "x\n".repeat(sizeOf(f))]));
    const { dir } = makeRepo(files);
    const entries = cover(dir, [...changed, "a.mjs", "m.mjs"], ["bugs"], { run: "prior" });
    for (const f of changed) entries[f].bugs.v = "old";
    entries["a.mjs"].bugs.kind = entries["m.mjs"].bugs.kind = "listed";
    entries["a.mjs"].bugs.date = "2026-12-01";
    const d = scopeOf(dir, ledgerOf({}, entries), { dims: ["bugs"] }).dims.bugs;
    assert.deepEqual(d.unread, size === 3000 ? ["m.mjs", "z.mjs"] : ["z.mjs"]);
    assert.deepEqual(d.deferred, size === 3000 ? ["a.mjs"] : ["a.mjs", "m.mjs"]);
  });
}

// ── script dimensions ───────────────────────────────────────────────────────

/** A pnpm repo whose src/x.ts imports a manifest, and nothing else any dimension has in scope. */
const PNPM = {
  ...BASE,
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "package.json": '{ "name": "root" }\n',
  "apps/web/package.json": '{ "name": "web" }\n',
  "src/x.ts": 'import pkg from "../apps/web/package.json";\nexport const x = pkg;\n',
};
const scriptEntry = (reason) => ({
  mode: "full", reason, ledger: false, hits: [], changed: [], dependents: [], sample: [], skipped: [], shards: null, sampleOldest: null,
  inScope: ["apps/web/package.json", "package.json"],
});

test("a script dimension gets no buckets, shards or ledger on either tier, and --full changes nothing for it", () => {
  const { dir } = makeRepo(PNPM);
  const census = runCensus(dir);
  assert.deepEqual(scopeOf(dir, { missing: true }, { census }).dims.dependencies, scriptEntry("script-filed"));
  assert.deepEqual(scopeOf(dir, { missing: true }, { census, full: true }).dims.dependencies, scriptEntry("script-filed"));
  assert.deepEqual(scopeOf(dir, { missing: true }, { census, tier: "quick" }).dims.dependencies, scriptEntry("quick tier"));
});

test("a script dimension leaves every other dimension's entry as it was: its manifests stay out of the edge universe", () => {
  const { dir, head } = makeRepo(PNPM);
  const run = makeRunId(NOW, head);
  // src/x.ts was reviewed by a run with no known baseline, so any edge into the universe would make it a dependent.
  const entries = mergeEntries(cover(dir, Object.keys(PNPM), AUDITED, { run }), cover(dir, ["src/x.ts"], AUDITED, { run: "20261001T000000-gone000" }));
  const ledger = ledgerOf({ [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries);
  const census = runCensus(dir);
  const { dependencies, ...older } = census.scope;
  assert.deepEqual(dependencies.files, ["apps/web/package.json", "package.json"]);
  for (const opts of [{}, { full: true }, { tier: "quick" }]) {
    const before = scopeOf(dir, ledger, { ...opts, census: { ...census, scope: older }, dims: AUDITED });
    const after = scopeOf(dir, ledger, { ...opts, census });
    for (const dim of AUDITED) assert.deepEqual(after.dims[dim], before.dims[dim], `${dim} ${JSON.stringify(opts)}`);
  }
  assert.ok(!scopeOf(dir, ledger, { census }).dims.bugs.dependents.includes("src/x.ts"));
});

test("template hashes: the audited dimensions keep theirs when a script dimension joins, and it has one of its own", () => {
  const { dir } = makeRepo(PNPM);
  assert.deepEqual(scopeOf(dir, { missing: true }).tpl, {
    architecture: "9e3645832d175c0cdc8b52bd1c6d3dab22d3d437dc6bc0d86f1ef5271cd8ef60",
    "fe-be": "75603d0b951158c6b5e32b576aed2b70b45beaaef8093ff2d7b62b7c3d9f7572",
    db: "f5b88005c4ebf4eb4a61afcd6de533166a8c629ae1ba932f3e5e9ab9e8833d36",
    runtime: "6b36955d736265ef7df4905aeee396ab5f49592e2b051f537fde744c5d7de66c",
    tests: "da5cab71b9d2bd6405b1c4974f09ce75d2a5b16947f824b86d3fb1feb9fdb1ce",
    docs: "4694b3525a557f6f6c66f9318b09e7acc7c36fab567f8b1c9776469c11ce44be",
    bugs: "ba56fbf05bb672a2499d7f46b7858a323a896cfbc846cfe958a8fbf4163635ca",
    security: "18cc77f8339dd3468171ac5f4d481242671161affae5baa5843571c65e5cc894",
    dependencies: templateHash(DIM_MD, "dependencies"),
  });
});

test("CLI: a script dimension that was not measured is refused, so a check that never ran cannot score as clean", () => {
  const { dir } = makeRepo(PNPM);
  const scope = (result, dims = ["--dims", "bugs,dependencies"]) => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "audit-state-"));
    if (result !== null) fs.writeFileSync(path.join(state, "dependencies.json"), result);
    const r = spawnSync(process.execPath, [SCOPE_CLI, dir, "--state", state, "--tier", "quick", ...dims], { encoding: "utf8" });
    return { ...r, wrote: fs.existsSync(path.join(state, "scope.json")) };
  };
  const refused = [
    [scope(null), "no dependencies.json"],
    [scope("{"), "no dependencies.json"],
    [scope(JSON.stringify({ status: "not-checked", reason: "pnpm audit timed out" })), "not checked: pnpm audit timed out"],
    [scope(null, []), "no dependencies.json"],
  ];
  for (const [r, cause] of refused) {
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.startsWith(`dependencies was not measured (${cause}): `), r.stderr);
    assert.equal(r.wrote, false);
  }
  const ran = scope(JSON.stringify({ status: "ran", findings: [], notCovered: [] }));
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.wrote, true);
  const without = scope(null, ["--dims", "bugs"]);
  assert.equal(without.status, 0, without.stderr);
});

test("an unreadable file stops no scope: it stays in the dimension's unread", { skip: process.getuid?.() === 0 }, () => {
  const { dir } = makeRepo({ "a.ts": "1\n", "b.ts": "1\n" });
  fs.chmodSync(path.join(dir, "a.ts"), 0o000);
  const s = scopeOf(dir, { missing: true }, { dims: ["bugs"] });
  assert.deepEqual(s.dims.bugs.unread, ["a.ts", "b.ts"]);
  assert.deepEqual(Object.keys(s.versions), ["b.ts"]);
});

test("package scope: a doc's root-relative link names a path from the git root, not from the package", () => {
  const { dir: root, head } = makeRepo({
    "packages/a/src/x.ts": "export const x = 1;\n",
    "packages/a/docs/whole.md": "[x](/packages/a/src/x.ts)\n",
    "packages/a/docs/short.md": "[x](/src/x.ts)\n",
  });
  const pkg = path.join(root, "packages", "a");
  const entries = cover(pkg, ["docs/whole.md", "docs/short.md"], ["docs"], { run: "r" });
  const ledger = ledgerOf({ r: { date: "2026-11-01", commit: head, dirty: false } }, entries, "packages/a");
  fs.writeFileSync(path.join(pkg, "src", "x.ts"), "export const x = 2;\n");
  assert.deepEqual(scopeOf(pkg, ledger, { dims: ["docs"] }).dims.docs.dependents, ["docs/whole.md"]);
});
