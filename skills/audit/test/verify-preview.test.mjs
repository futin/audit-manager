// verify-preview.mjs: the no-agent check of a saved next-run preview (audit-observability spec §4). Two kinds of world: one real pipeline run (census → scope --full →
// dispatch → checkpoint → attempt → grade → record, the preview snapshot written by evidence.mjs's publication) for the end-to-end and side-effect cases, and a
// cheaper direct world (the planner and ledger functions, `snapshotOf` for the snapshot) for the many variants. Every directory lives under one temporary root,
// AM_HOME included, so nothing touches the real ~/.audit-manager.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { runCensus } from "../census.mjs";
import { snapshotOf } from "../evidence.mjs";
import { contentVersions, serializeLedger, writeLedgerFile } from "../ledger.mjs";
import { previewNext } from "../next-plan.mjs";
import { capturePlan } from "../plan-facts.mjs";
import { applyRun, buildEntries, dimUniverse, main as recordMain } from "../record.mjs";
import { claimState } from "../state-owner.mjs";
import { privateIndex } from "../verify-preview.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIM_MD = fs.readFileSync(path.join(SKILL, "references", "dimensions.md"), "utf8");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-verify-preview-")));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const NOW = new Date("2026-11-30T09:05:03Z");
const LATER = new Date("2026-12-02T10:00:00Z");
let counter = 0;
const fresh = (name) => {
  const dir = path.join(ROOT, `${name}-${(counter += 1)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const GIT_ENV = {
  PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(ROOT, "gitconfig-none"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_AUTHOR_DATE: "2026-11-30T09:00:00Z", GIT_COMMITTER_DATE: "2026-11-30T09:00:00Z",
};
// `git commit` starts a detached `git maintenance run --auto`, whose `.git/objects/maintenance.lock` comes and goes after the commit has returned. A test that
// hashes the whole checkout, `.git` included, would see it on one side only and fail on a loaded machine, so no fixture command starts one.
const git = (dir, ...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], {
  cwd: dir, encoding: "utf8", env: GIT_ENV,
}).trim();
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
const ABCD = { "README.md": "# fixture\n\nTiny.\n", "a.ts": hundred("a"), "b.ts": hundred("b"), "c.ts": hundred("c"), "d.ts": hundred("d") };
const READS = { "a.ts": [[1, 100]], "b.ts": [[1, 50]], "c.ts": [[1, 49]] };
const UUIDS = ["3f2b8c1e-5d4a-4e6b-9a7c-1b2d3e4f5a6b", "7a1c9e3d-2b4f-4c8a-8d5e-6f7a8b9c0d1e"];

/** Every file under `dir` (all of it, `.git` included) as one digest of names and bytes. */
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
const indexOf = (dir) => {
  const file = path.join(dir, ".git", "index");
  return { bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs, ino: fs.statSync(file).ino };
};

/**
 * A repo, its first audit (full or not, as given), the ledger written, the report json and the preview snapshot at `AM_HOME/coverage/previews/<e>.json`:
 * what publication leaves behind, built from the planner's own functions. The snapshot is `snapshotOf(previewNext(...))`.
 */
function direct(files, { dims = ["bugs"], previewDims, reads = READS, testsOverride, full = true, e = UUIDS[0], census } = {}) {
  const dir = fs.realpathSync(fresh("repo"));
  const home = fresh("am-home");
  write(dir, files);
  git(dir, "init", "-q");
  commitAll(dir, "init");
  census = typeof census === "function" ? census(dir) : census ?? runCensus(dir);
  const inventory = { paths: Object.keys(files).sort(), status: "complete" };
  const captured = capturePlan({ repoRoot: dir, census, ledgerResult: { missing: true }, tier: "deep", dims, full, dimensionsMd: DIM_MD, now: NOW, inventory, testsOverride });
  const scope = { ...captured.scope, scopePath: "." };
  const spansByDim = new Map(dims.map((dim) => [dim, new Map(Object.entries(reads).map(([rel, spans]) => [rel, { spans, okReads: 1, errored: 0 }]))]));
  const entries = buildEntries({
    scope, spansByDim, tier: "deep", currentVersions: contentVersions(dir, Object.keys(scope.versions), { git: true }), reportedShards: new Map(), ledger: null,
  });
  const ledger = applyRun(null, entries, scope, { full: true, inScope: new Map(dims.map((dim) => [dim, dimUniverse(scope, dim)])) });
  writeLedgerFile(dir, serializeLedger(ledger));
  write(dir, { "audits/run-1.json": `${JSON.stringify({ evidenceId: e, runId: scope.runId })}\n` });
  commitAll(dir, "audits");
  const p = previewNext({ repoRoot: dir, scope, census, inventory, after: ledger, dimensionsMd: DIM_MD, now: LATER, testsOverride, dims: previewDims ?? dims });
  const snapshotFile = path.join(home, "coverage", "previews", `${e}.json`);
  fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
  fs.writeFileSync(snapshotFile, `${JSON.stringify(snapshotOf(e, p))}\n`, { mode: 0o600 });
  return { dir, home, e, snapshotFile, preview: p, ledgerFile: path.join(dir, "audits", "coverage.json") };
}
const editSnapshot = (w, edit) => {
  const snap = JSON.parse(fs.readFileSync(w.snapshotFile, "utf8"));
  edit(snap);
  fs.writeFileSync(w.snapshotFile, `${JSON.stringify(snap)}\n`);
};

/** The check as a user runs it: `node verify-preview.mjs <repo> --evidence <e>` from the repo, AM_HOME the world's. `skill` may name a copy of the skill. */
function verify(w, { args = [], skill = SKILL, env = {}, e = w.e } = {}) {
  const r = spawnSync(process.execPath, [path.join(skill, "verify-preview.mjs"), ".", "--evidence", e, ...args], {
    cwd: w.dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: w.home, AM_HOME: w.home, TZ: "UTC", ...GIT_ENV, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
}

test("hand-checked a/b/c/d after a forced full first run: the preview is the ordinary delta and the check agrees with it (exit 0)", () => {
  const w = direct(ABCD, { full: true });
  assert.equal(w.preview.plan.dims.bugs.mode, "delta", "a forced full first run previews an ordinary delta");
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 0, r.out + r.err);
  const out = r.json();
  assert.equal(out.status, "match");
  assert.equal(out.evidenceId, w.e);
  assert.deepEqual(out.differences, []);
  const human = verify(w);
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, /match/);
});

test("an altered expected shard and an altered expected decision exit 1 and name the path with both decisions", () => {
  const w = direct(ABCD);
  const before = fs.readFileSync(w.snapshotFile, "utf8");
  editSnapshot(w, (s) => {
    s.plan.dims.bugs.shards = [s.plan.dims.bugs.shards[0].filter((rel) => rel !== "d.ts")];
  });
  let r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 1, r.out + r.err);
  let out = r.json();
  assert.equal(out.status, "mismatch");
  const shard = out.differences.find((d) => d.path === "d.ts" && d.field === "shard");
  assert.ok(shard, JSON.stringify(out.differences));
  assert.equal(shard.expected, null);
  assert.match(String(shard.computed), /1/);
  r = verify(w);
  assert.equal(r.code, 1);
  assert.match(r.out, /d\.ts/);

  fs.writeFileSync(w.snapshotFile, before);
  editSnapshot(w, (s) => {
    s.plan.dims.bugs.files["a.ts"].bucket = "skipped";
  });
  r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 1);
  out = r.json();
  const bucket = out.differences.find((d) => d.path === "a.ts" && d.field === "bucket");
  assert.deepEqual([bucket.dim, bucket.expected, bucket.computed], ["bugs", "skipped", "sample"]);
  r = verify(w);
  assert.match(r.out, /a\.ts/);
  assert.match(r.out, /skipped/);
  assert.match(r.out, /sample/);
});

test("an edited source, doc, template or ledger is input drift: stale, exit 2, never a mismatch", () => {
  const cases = {
    "source": (w) => fs.writeFileSync(path.join(w.dir, "b.ts"), hundred("edited")),
    "a new tracked source": (w) => {
      fs.writeFileSync(path.join(w.dir, "e.ts"), hundred("e"));
      commitAll(w.dir, "add e");
    },
    "ledger": (w) => {
      const ledger = JSON.parse(fs.readFileSync(w.ledgerFile, "utf8"));
      ledger.entries["c.ts"].bugs.kind = "read";
      fs.writeFileSync(w.ledgerFile, `${JSON.stringify(ledger, null, 2)}\n`);
    },
    "ledger removed": (w) => fs.rmSync(w.ledgerFile),
  };
  for (const [name, edit] of Object.entries(cases)) {
    const w = direct(ABCD);
    edit(w);
    const r = verify(w, { args: ["--json"] });
    assert.equal(r.code, 2, `${name}: ${r.out}${r.err}`);
    assert.equal(r.json().status, "stale", name);
  }
  // A doc input: the docs dimension plans README.md, so editing it moves the scoped versions and docs freshness.
  const docs = direct(ABCD, { dims: ["bugs", "docs"] });
  assert.equal(verify(docs).code, 0, "the untouched docs world agrees");
  fs.writeFileSync(path.join(docs.dir, "README.md"), "# fixture\n\nEdited.\n");
  const r = verify(docs, { args: ["--json"] });
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(r.json().status, "stale");
});

test("a changed rubric inside the saved dimension's template is stale", () => {
  const w = direct(ABCD);
  const copy = installedCopy();
  const md = path.join(copy, "references", "dimensions.md");
  const text = fs.readFileSync(md, "utf8");
  // Rewrite every line of the file but the headings, so the bugs section's text certainly differs.
  fs.writeFileSync(md, text.split("\n").map((line) => (line.startsWith("#") || line.trim() === "" ? line : `${line} (edited)`)).join("\n"));
  const r = verify(w, { skill: copy, args: ["--json"] });
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(r.json().status, "stale");
});

test("a tracked file whose mtime alone changed is no change: exit 0 and the Git index is byte- and mtime-identical (read directly, no status)", () => {
  const w = direct(ABCD);
  const stamp = new Date("2030-01-01T00:00:00Z");
  fs.utimesSync(path.join(w.dir, "b.ts"), stamp, stamp);
  const before = indexOf(w.dir);
  const tree = treeHash(w.dir);
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json().status, "match");
  const afterIndex = indexOf(w.dir);
  assert.ok(before.bytes.equals(afterIndex.bytes), "the index bytes are unchanged");
  assert.equal(afterIndex.mtimeMs, before.mtimeMs, "the index mtime is unchanged");
  assert.equal(afterIndex.ino, before.ino, "the index was not replaced");
  assert.equal(treeHash(w.dir), tree);
});

test("the check leaves the tree, ledger bytes, snapshot, AM_HOME and the TMPDIR it was given exactly as they were", () => {
  const w = direct(ABCD);
  const tmp = fresh("tmpdir");
  const watched = { tree: treeHash(w.dir), home: treeHash(w.home), ledger: fs.readFileSync(w.ledgerFile), snapshot: fs.readFileSync(w.snapshotFile) };
  const r = verify(w, { env: { TMPDIR: tmp } });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(treeHash(w.dir), watched.tree);
  assert.equal(treeHash(w.home), watched.home);
  assert.ok(fs.readFileSync(w.ledgerFile).equals(watched.ledger));
  assert.ok(fs.readFileSync(w.snapshotFile).equals(watched.snapshot));
  assert.deepEqual(fs.readdirSync(tmp), [], "the temporary state directory is removed");
  // ... and also after a refusal.
  fs.writeFileSync(path.join(w.dir, "b.ts"), hundred("edited"));
  const stale = treeHash(w.dir);
  assert.equal(verify(w, { env: { TMPDIR: tmp } }).code, 2);
  assert.equal(treeHash(w.dir), stale);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("Git runs with GIT_OPTIONAL_LOCKS=0 in every call, and no agent is ever launched", () => {
  const w = direct(ABCD);
  const shims = fresh("shims");
  const log = path.join(shims, "log");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: { PATH: process.env.PATH } }).trim();
  fs.writeFileSync(path.join(shims, "git"), `#!/bin/sh\necho "git:\${GIT_OPTIONAL_LOCKS-unset}" >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  for (const agent of ["claude", "codex"]) fs.writeFileSync(path.join(shims, agent), `#!/bin/sh\necho "${agent}" >> "${log}"\n`, { mode: 0o755 });
  const r = verify(w, { env: { PATH: `${shims}${path.delimiter}${process.env.PATH}`, GIT_OPTIONAL_LOCKS: "1" } });
  assert.equal(r.code, 0, r.out + r.err);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.ok(calls.length > 5, "git ran through the shim");
  assert.deepEqual([...new Set(calls)], ["git:0"], "every git call, including the census and scope children's, saw GIT_OPTIONAL_LOCKS=0");
  const source = fs.readFileSync(path.join(SKILL, "verify-preview.mjs"), "utf8");
  assert.doesNotMatch(source, /import[^;]*\bpreviewNext\b/, "the check path never calls the preview function");
  assert.doesNotMatch(source, /dispatch\.mjs|auditor|"claude"|"codex"/, "nothing here launches an agent");
});

test("the tests override saved in the snapshot decides the fresh forecast: true, false and unknown all verify, using only saved fields and fresh census", () => {
  const files = { "src/a.ts": hundred("a"), "src/b.ts": hundred("b") };
  const effective = {};
  for (const [name, override] of [["true", true], ["false", false], ["unknown", undefined]]) {
    const w = direct(files, { dims: ["tests"], reads: {}, testsOverride: override, e: UUIDS[1] });
    const row = w.preview.dimensions.find((d) => d.dim === "tests");
    assert.equal(row.tests_override, override ?? null, name);
    const r = verify(w, { args: ["--json"], e: UUIDS[1] });
    assert.equal(r.code, 0, `${name}: ${r.out}${r.err}`);
    assert.equal(r.json().status, "match", name);
    effective[name] = w.preview.plan.dims.tests.effective.status;
  }
  assert.deepEqual(effective, { true: "active", false: "suppressed", unknown: "unavailable" });
  // A snapshot whose saved override is flipped is another planning input: the fingerprints differ, so stale.
  const w = direct(files, { dims: ["tests"], reads: {}, testsOverride: false, e: UUIDS[1] });
  editSnapshot(w, (s) => {
    s.tests_override = true;
  });
  const r = verify(w, { args: ["--json"], e: UUIDS[1] });
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(r.json().status, "stale");
});

test("a run that measured dependencies verifies offline: match on an unchanged checkout, stale once its lockfile moved, and pnpm is never started", () => {
  const files = {
    ...ABCD, "package.json": '{"name":"fixture","private":true,"dependencies":{"left-pad":"1.3.0"}}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: 1.3.0\n        version: 1.3.0\n",
  };
  const shims = fresh("shims");
  const log = path.join(shims, "log");
  for (const tool of ["pnpm", "npm", "npx", "corepack"]) fs.writeFileSync(path.join(shims, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
  const env = { PATH: `${shims}${path.delimiter}${process.env.PATH}` };
  const w = direct(files, { dims: ["bugs", "dependencies"] });
  assert.ok(w.preview.plan.dims.dependencies, "the snapshot plans the dimension");
  const r = verify(w, { args: ["--json"], env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json().status, "match");
  assert.deepEqual(r.json().dims, ["bugs", "dependencies"]);
  // The dimension is compared, not left out: an altered plan for it is a mismatch, and an edited lockfile is another planning input.
  const saved = fs.readFileSync(w.snapshotFile, "utf8");
  editSnapshot(w, (s) => {
    s.plan.dims.dependencies.mode = "delta";
  });
  const altered = verify(w, { args: ["--json"], env });
  assert.equal(altered.code, 1, altered.out + altered.err);
  assert.deepEqual(altered.json().differences.map((d) => [d.dim, d.field]), [["dependencies", "mode"]]);
  fs.writeFileSync(w.snapshotFile, saved);
  fs.appendFileSync(path.join(w.dir, "pnpm-lock.yaml"), "\npackages: {}\n");
  const moved = verify(w, { args: ["--json"], env });
  assert.equal(moved.code, 2, moved.out + moved.err);
  assert.equal(moved.json().status, "stale");
  assert.equal(fs.existsSync(log), false, "no package manager was started, so the registry was never asked");
});

test("the output gives counts and the first 20 differing paths; --json lists every difference", () => {
  const files = { "README.md": "# fixture\n" };
  for (let i = 0; i < 30; i += 1) files[`src/f${String(i).padStart(2, "0")}.ts`] = hundred(`f${i}`);
  const w = direct(files, { reads: {} });
  editSnapshot(w, (s) => {
    for (const f of Object.values(s.plan.dims.bugs.files)) f.reason = "tampered";
  });
  const human = verify(w);
  assert.equal(human.code, 1, human.err);
  assert.match(human.out, /mismatch/);
  assert.match(human.out, /30 files/);
  assert.equal(human.out.split("\n").filter((line) => /src\/f\d\d\.ts/.test(line)).length, 20);
  assert.match(human.out, /10 more/);
  const full = verify(w, { args: ["--json"] }).json();
  assert.equal(new Set(full.differences.map((d) => d.path)).size, 30);
  assert.ok(full.counts.files >= 30);
});

test("a missing snapshot, an unknown evidence id, a bad argument or an unavailable preview each exit 2 with a message", () => {
  const w = direct(ABCD);
  let r = verify(w, { e: UUIDS[1] });
  assert.equal(r.code, 2);
  assert.match(r.err, /snapshot|preview/i);
  r = verify(w, { e: "not-a-uuid" });
  assert.equal(r.code, 2);
  assert.match(r.err, /usage:|uuid/i);
  r = spawnSync(process.execPath, [path.join(SKILL, "verify-preview.mjs")], { encoding: "utf8", cwd: w.dir });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage:/);
  editSnapshot(w, (s) => {
    s.status = "unavailable";
    s.plan = null;
    s.next_inputs = null;
  });
  r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 2);
  assert.equal(r.json().status, "unavailable");
  // The snapshot belongs to a report of this checkout: with no report carrying the id there, nothing is checked.
  const orphan = direct(ABCD);
  fs.rmSync(path.join(orphan.dir, "audits", "run-1.json"));
  assert.equal(verify(orphan).code, 2);
});

// ---- one real pipeline run -------------------------------------------------------------------------------------------------------------------------

const AGENT = "a3000000000000001";
const lines = (n, tag) => Array.from({ length: n }, (_, i) => `// ${tag} ${i + 1}`).join("\n") + "\n";
const PFILES = { "README.md": "# verify fixture\n\nA tiny service.\n", "package.json": '{"name":"verify-fixture","type":"module"}\n', "src/a.js": lines(100, "a"), "src/b.js": lines(20, "b"), "src/c.js": lines(10, "c") };
const PREADS = [{ rel: "src/a.js", offset: 1, limit: 60 }, { rel: "src/b.js" }, { rel: "src/c.js" }];
const T0 = "Mon Dec 21 09:00:00 2026";
const PROCS = { 100: { ppid: 1, lstart: T0, comm: "claude" }, 101: { ppid: 100, lstart: T0, comm: "/bin/zsh" } };

/** A forced-full first deep audit run through the skill's own CLIs and finalized by record.mjs, so evidence.mjs publishes the real snapshot. */
function pipeline() {
  const root = fs.realpathSync(fresh("pipeline"));
  const home = path.join(root, "home");
  const amHome = path.join(home, ".audit-manager");
  const repo = path.join(root, "repo");
  const state = path.join(amHome, "audit-state", "run-a");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const [rel, text] of Object.entries(PFILES)) fs.writeFileSync(path.join(repo, rel), text);
  const env = { ...GIT_ENV, HOME: home, AM_HOME: amHome, AUDIT_KNIP_BIN: "", AUDIT_JSCPD_BIN: "", TZ: "UTC" };
  const gitIn = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  gitIn("init", "--quiet", "--initial-branch=main");
  gitIn("add", "--all");
  gitIn("commit", "--quiet", "-m", "fixture");
  const node = (script, args) => execFileSync(process.execPath, [path.join(SKILL, script), ...args], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const claim = claimState({ home: amHome, state, invokedAt: repo, ppid: 101, readProc: (pid) => PROCS[pid] ?? null, startedAt: Date.parse("Mon Dec 21 12:00:00 2026") });
  assert.ok(claim.ok, "the state is claimed");
  fs.writeFileSync(path.join(state, "manifest.json"), JSON.stringify({ repo, tier: "deep", dimensions: ["bugs"], full: true }));
  fs.writeFileSync(path.join(state, "census.json"), node("census.mjs", [repo]));
  node("scope.mjs", [repo, "--state", state, "--tier", "deep", "--dims", "bugs", "--full"]);
  node("reconcile.mjs", ["--state", state]);
  fs.writeFileSync(path.join(state, "conventions.md"), "- plain ESM\n");
  node("dispatch.mjs", ["--state", state]);
  const dir = path.join(home, ".claude", "projects", "-fixture", "session-1", "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const numbered = (rel, first, last) => PFILES[rel].split("\n").slice(0, -1).slice(first - 1, last).map((t, i) => `${String(first + i).padStart(6)}\t${t}`).join("\n");
  const records = [JSON.stringify({ type: "user", sessionId: "s1", message: { role: "user", content: "Read the dispatch file in full and follow it." } })];
  PREADS.forEach(({ rel, offset, limit }, i) => {
    const id = `toolu_${i + 1}`;
    const first = offset ?? 1;
    records.push(JSON.stringify({ type: "assistant", message: { id: `msg_${i}`, role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: path.join(repo, rel), ...(offset ? { offset, limit } : {}) } }] } }));
    records.push(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: numbered(rel, first, limit ? first + limit - 1 : 2000) }] } }));
  });
  records.push(JSON.stringify({ type: "assistant", message: { id: "msg_reply", role: "assistant", content: [{ type: "tool_use", id: "toolu_reply", name: "SubagentHandback", input: { message: "No findings." } }] } }));
  fs.writeFileSync(path.join(dir, `agent-${AGENT}.jsonl`), `${records.join("\n")}\n`);
  node("checkpoint.mjs", [AGENT, path.join(state, "findings-raw.md"), "--header", "bugs", "--spans", path.join(state, "spans"), "--dim", "bugs", "--repo", repo]);
  node("attempt.mjs", ["--state", state, "--agent", AGENT, "--role", "auditor", "--attempt", "1", "--dim", "bugs", "--repo", repo, "--accepted"]);
  fs.writeFileSync(path.join(state, "findings.json"), "[]\n");
  node("grade.mjs", ["--state", state]);
  node("record.mjs", [repo, "--state", state, "--dry-run"]);
  const md = node("report-path.mjs", [repo]).trim();
  fs.writeFileSync(path.join(state, "report-path.txt"), `${md}\n`);
  node("runjson.mjs", ["--state", state, "--out", md.replace(/\.md$/, ".json")]);
  node("render-report.mjs", [md.replace(/\.md$/, ".json"), "--out", md]);
  const e = fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
  let err = "";
  const code = recordMain([repo, "--state", state], { home: amHome, out: () => {}, err: (s) => (err += s) });
  assert.equal(code, 0, err);
  return { dir: repo, home: amHome, e, state, root, ledgerFile: path.join(repo, "audits", "coverage.json"), snapshotFile: path.join(amHome, "coverage", "previews", `${e}.json`) };
}

/** The skill as an installed plugin: a copy (without its tests) under a directory whose name holds a space. */
function installedCopy() {
  const skills = path.join(fresh("plugin"), "skill dir with space", "skills");
  fs.cpSync(path.dirname(SKILL), skills, { recursive: true, filter: (src) => path.basename(src) !== "test" });
  return path.join(skills, "audit");
}

test("a real forced-full first run: the snapshot is the ordinary delta, the installed-plugin command from a separate checkout agrees, and nothing changes", () => {
  const w = pipeline();
  const scope = JSON.parse(fs.readFileSync(path.join(w.state, "scope.json"), "utf8"));
  assert.equal(scope.dims.bugs.mode, "full", "the audited run was a forced full one");
  const snap = JSON.parse(fs.readFileSync(w.snapshotFile, "utf8"));
  assert.equal(snap.plan.dims.bugs.mode, "delta", "its preview is an ordinary delta");

  const stamp = new Date("2030-01-01T00:00:00Z");
  fs.utimesSync(path.join(w.dir, "src", "b.js"), stamp, stamp);
  const before = { tree: treeHash(w.dir), home: treeHash(w.home), index: indexOf(w.dir) };
  const copy = installedCopy();
  assert.match(copy, / /);
  const tmp = fresh("tmpdir");
  const r = spawnSync("sh", ["-c", `node "$AUDIT/verify-preview.mjs" . --evidence ${w.e}`], {
    cwd: w.dir, encoding: "utf8", env: { PATH: process.env.PATH, AUDIT: copy, AM_HOME: w.home, HOME: path.join(w.root, "home"), TMPDIR: tmp, TZ: "UTC", AUDIT_KNIP_BIN: "", AUDIT_JSCPD_BIN: "" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /match/);
  assert.equal(treeHash(w.dir), before.tree);
  assert.equal(treeHash(w.home), before.home);
  const index = indexOf(w.dir);
  assert.ok(index.bytes.equals(before.index.bytes) && index.mtimeMs === before.index.mtimeMs);
  assert.deepEqual(fs.readdirSync(tmp), []);
  // The original state directory is untouched and the check still works once it is cleaned up.
  fs.rmSync(w.state, { recursive: true, force: true });
  assert.equal(verify(w).code, 0);
});

// ---- fix round 1 -----------------------------------------------------------------------------------------------------------------------------------

/** The skill as installed, with a census that fails the section named by `VP_BREAK` (the way a section that threw leaves its dimensions unscoped). */
function brokenCensusCopy() {
  const copy = installedCopy();
  const file = path.join(copy, "census.mjs");
  const text = fs.readFileSync(file, "utf8");
  const patched = text.replace("census[name] = run(ctx);", 'if (process.env.VP_BREAK === name) throw new Error("broken for the test");\n      census[name] = run(ctx);');
  assert.notEqual(patched, text, "the census loop was patched");
  fs.writeFileSync(file, patched);
  return copy;
}
const censusWith = (copy, broken) => (dir) => JSON.parse(execFileSync(process.execPath, [path.join(copy, "census.mjs"), dir], {
  encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, VP_BREAK: broken, AUDIT_KNIP_BIN: "", AUDIT_JSCPD_BIN: "" },
}));

test("a census-unscoped dimension is part of the saved fingerprint: the snapshot verifies (exit 0)", () => {
  const copy = brokenCensusCopy();
  const w = direct(ABCD, { dims: ["bugs", "docs"], census: censusWith(copy, "docs") });
  assert.deepEqual(w.preview.planned_dims, ["bugs", "docs"]);
  assert.equal(w.preview.dims.docs.status, "unavailable");
  assert.deepEqual(Object.keys(w.preview.plan.dims), ["bugs"], "the unscoped dimension has no rows");
  const r = verify(w, { skill: copy, env: { VP_BREAK: "docs" }, args: ["--json"] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json().status, "match");
  // With the section healthy again the docs dimension is scoped: the planning inputs moved, so stale.
  assert.equal(verify(w, { skill: copy, args: ["--json"] }).json().status, "stale");
});

test("a never-planned dimension beside a census-unscoped one still verifies: only the planned dimensions are replayed", () => {
  const copy = brokenCensusCopy();
  const w = direct(ABCD, { dims: ["bugs", "docs"], previewDims: ["bugs", "docs", "security"], census: censusWith(copy, "docs") });
  assert.deepEqual(w.preview.planned_dims, ["bugs", "docs"]);
  assert.equal(w.preview.dims.security.reason, "dimension_missing");
  assert.equal(w.preview.dims.docs.reason, "dimension_missing", "both kinds carry the same label in the rows");
  const r = verify(w, { skill: copy, env: { VP_BREAK: "docs" }, args: ["--json"] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json().status, "match");
});

test("a census-unscoped tests dimension keeps its saved override in the fingerprint (false and true both verify)", () => {
  const copy = brokenCensusCopy();
  for (const override of [false, true]) {
    const w = direct({ "src/a.ts": hundred("a") }, { dims: ["bugs", "tests"], reads: {}, testsOverride: override, census: censusWith(copy, "tests"), e: UUIDS[1] });
    assert.equal(w.preview.tests_override, override);
    assert.equal(w.preview.dimensions.some((d) => d.dim === "tests"), false, "the tests row is dropped from the snapshot");
    const r = verify(w, { skill: copy, env: { VP_BREAK: "tests" }, args: ["--json"], e: UUIDS[1] });
    assert.equal(r.code, 0, `${override}: ${r.out}${r.err}`);
    assert.equal(r.json().status, "match");
  }
});

test("a snapshot without its saved planning parameters is invalid (exit 2), not guessed at", () => {
  const w = direct(ABCD);
  editSnapshot(w, (s) => {
    delete s.planned_dims;
  });
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 2);
  assert.equal(r.json().status, "invalid");
});

test("a snapshot whose plan has no dims is invalid (exit 2), never a crash read as a mismatch (exit 1)", () => {
  const w = direct(ABCD);
  editSnapshot(w, (s) => {
    s.plan = {};
  });
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(r.json().status, "invalid");
});

test("a snapshot whose plan has an empty dims object is invalid (exit 2), never a match over zero dimensions", () => {
  const w = direct(ABCD);
  editSnapshot(w, (s) => {
    s.plan.dims = {};
  });
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(r.json().status, "invalid");
  assert.match(r.json().message, /lists no dimensions/);
});

test("a shard or bucket mismatch is one row per path: the human output prints at most 20 paths, --json all of them", () => {
  const files = { "README.md": "# fixture\n" };
  for (let i = 0; i < 30; i += 1) files[`src/f${String(i).padStart(2, "0")}.ts`] = hundred(`f${i}`);
  const w = direct(files, { reads: {} });
  editSnapshot(w, (s) => {
    s.plan.dims.bugs.shards = s.plan.dims.bugs.shards.map((list) => [...list].reverse());
    const b = s.plan.dims.bugs.buckets;
    b.skipped = [...b.unread, ...b.skipped];
    b.unread = [];
  });
  const human = verify(w);
  assert.equal(human.code, 1, human.err);
  const pathLines = human.out.split("\n").filter((line) => /src\/f\d\d\.ts/.test(line));
  assert.ok(pathLines.length > 0);
  assert.ok(new Set(pathLines.map((l) => l.match(/src\/f\d\d\.ts/)[0])).size <= 20, "at most 20 distinct paths");
  assert.ok(pathLines.every((l) => l.length < 300), "no whole shard or bucket list on one line");
  assert.match(human.out, /more files/);
  const full = verify(w, { args: ["--json"] }).json();
  assert.equal(new Set(full.differences.map((d) => d.path)).size, 30);
  assert.ok(full.differences.every((d) => d.path !== null || !["shards", "buckets"].includes(d.field)), "no whole-list rows beside the per-path ones");
  assert.equal(full.counts.differences, full.differences.length);
});

test("a file only in the snapshot and a file only in the fresh plan are each reported by path", () => {
  const w = direct(ABCD);
  editSnapshot(w, (s) => {
    s.plan.dims.bugs.files["ghost.ts"] = structuredClone(s.plan.dims.bugs.files["a.ts"]);
    delete s.plan.dims.bugs.files["d.ts"];
  });
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 1, r.out + r.err);
  const rows = r.json().differences.filter((d) => d.field === "decision");
  const ghost = rows.find((d) => d.path === "ghost.ts");
  const extra = rows.find((d) => d.path === "d.ts");
  assert.ok(ghost.expected && ghost.computed === null, "expected only in the snapshot");
  assert.ok(extra.expected === null && extra.computed, "computed only by the fresh plan");
  assert.match(verify(w).out, /ghost\.ts/);
});

test("a temporary directory inside the project is refused before anything runs", () => {
  const w = direct(ABCD);
  for (const name of ["scratch", "..scratch"]) {
    const inside = path.join(w.dir, name);
    fs.mkdirSync(inside);
    const r = verify(w, { env: { TMPDIR: inside }, args: ["--json"] });
    assert.equal(r.code, 2, name);
    assert.equal(r.json().status, "invalid", name);
    assert.match(r.json().message, /inside the project/, name);
    assert.deepEqual(fs.readdirSync(inside), [], `${name}: its temporary directory is removed again`);
  }
});

test("a failing census or scope child is invalid (exit 2) with its name", () => {
  const w = direct(ABCD);
  // The copy's own CLI mains fail at once (their library exports stay, as verify-preview imports them).
  for (const [script, entry] of [["census.mjs", "function main() {"], ["scope.mjs", "function main(argv) {"]]) {
    const copy = installedCopy();
    const file = path.join(copy, script);
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.includes(entry), `${script} has the expected main`);
    fs.writeFileSync(file, text.replace(entry, `${entry}\n  console.error("boom");\n  process.exit(1);`));
    const r = verify(w, { skill: copy, args: ["--json"] });
    assert.equal(r.code, 2, r.out + r.err);
    assert.equal(r.json().status, "invalid");
    assert.match(r.json().message, new RegExp(`${script.replace(".", "\\.")} failed`));
  }
});

test("privateIndex: a Git checkout gets a copy; outside Git nothing is set; Git without an index is refused", () => {
  const w = direct(ABCD);
  const tmp = fresh("pi");
  const env = { PATH: process.env.PATH };
  assert.equal(privateIndex(w.dir, tmp, env), "private");
  assert.equal(env.GIT_INDEX_FILE, path.join(tmp, "git-index"));
  assert.ok(fs.readFileSync(env.GIT_INDEX_FILE).equals(indexOf(w.dir).bytes));
  assert.deepEqual([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0], ["1", "core.splitIndex", "false"]);
  const plain = fresh("plain");
  const none = { PATH: process.env.PATH };
  assert.equal(privateIndex(plain, tmp, none), "none");
  assert.equal(none.GIT_INDEX_FILE, undefined);
  fs.rmSync(path.join(w.dir, ".git", "index"));
  const missing = { PATH: process.env.PATH };
  assert.equal(privateIndex(w.dir, tmp, missing), "missing");
  assert.equal(missing.GIT_INDEX_FILE, undefined);
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 2);
  assert.equal(r.json().status, "invalid");
});

test("under core.splitIndex the check adds no sharedindex file to the real .git and leaves the index alone", () => {
  const w = direct(ABCD);
  git(w.dir, "update-index", "--split-index");
  git(w.dir, "config", "core.splitIndex", "true");
  const stamp = new Date("2030-01-01T00:00:00Z");
  fs.utimesSync(path.join(w.dir, "b.ts"), stamp, stamp);
  const gitDir = path.join(w.dir, ".git");
  const names = () => fs.readdirSync(gitDir).sort();
  const before = { names: names(), index: indexOf(w.dir) };
  assert.ok(before.names.some((n) => n.startsWith("sharedindex.")), "fixture: the index is split");
  const r = verify(w, { args: ["--json"] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(names(), before.names);
  const index = indexOf(w.dir);
  assert.ok(index.bytes.equals(before.index.bytes) && index.mtimeMs === before.index.mtimeMs);
});
