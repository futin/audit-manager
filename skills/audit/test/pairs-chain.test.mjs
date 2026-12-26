// A paired run from end to end: the CLIs /audit runs, one after another, over a fixture repo with a made-up auditor transcript. The two shards' lists differ
// the way they do in real runs: an earlier audit read some files for one dimension only, so the second run plans those again only as a sample.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./tmp-cleanup.mjs";

import { validateBatch } from "../evidence-schema.mjs";
import { claimState } from "../state-owner.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const lines = (n, tag) => Array.from({ length: n }, (_, i) => `// ${tag} ${i + 1}`).join("\n") + "\n";
const FILES = {
  "package.json": '{"name":"pairs-fixture","type":"module"}\n',
  "src/a.js": lines(100, "a"), "src/b.js": lines(60, "b"), "src/c.js": lines(10, "c"), "src/d.js": lines(10, "d"),
};
const SOURCE = Object.keys(FILES).filter((rel) => rel.startsWith("src/"));
const PAIR = "architecture+bugs";
const PAIRED = "ab000000000000001";
const ALONE = "ab000000000000002";
/** The fixture's process table, so claimState finds a host session to give the state to. */
const T0 = "Mon Dec 21 09:00:00 2026";
const PROCS = { 100: { ppid: 1, lstart: T0, comm: "claude" }, 101: { ppid: 100, lstart: T0, comm: "/bin/zsh" } };

const readText = (file) => fs.readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(readText(file));

/** A committed repo, an AM_HOME, and `node`, `git` and `transcript` over them. */
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-pairs-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const amHome = path.join(home, ".audit-manager");
  const repo = path.join(root, "repo");
  const agents = path.join(home, ".claude", "projects", "-fixture", "session-1", "subagents");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  for (const [rel, text] of Object.entries(FILES)) fs.writeFileSync(path.join(repo, rel), text);
  const env = {
    PATH: process.env.PATH, HOME: home, AM_HOME: amHome, AUDIT_KNIP_BIN: "", AUDIT_JSCPD_BIN: "", TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig-none"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  const spawn = (script, args) => spawnSync(process.execPath, [path.join(SKILL, script), ...args], { cwd: root, env, encoding: "utf8" });
  const node = (script, args) => {
    const r = spawn(script, args);
    assert.equal(r.status, 0, `${script}: ${r.stderr}`);
    return r.stdout;
  };
  /** One auditor's transcript: a full Read of each of `rels`, then `reply`. */
  const transcript = (id, rels, reply) => {
    const records = [{ type: "user", sessionId: "s1", message: { role: "user", content: "Read the dispatch file in full and follow it." } }];
    rels.forEach((rel, i) => {
      const numbered = FILES[rel].split("\n").slice(0, -1).map((line, n) => `${String(n + 1).padStart(6)}\t${line}`).join("\n");
      const use = { type: "tool_use", id: `toolu_${i}`, name: "Read", input: { file_path: path.join(repo, rel) } };
      records.push({ type: "assistant", message: { id: `msg_${i}`, role: "assistant", content: [use] } });
      records.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: numbered }] } });
    });
    const handback = { type: "tool_use", id: "toolu_reply", name: "SubagentHandback", input: { message: reply } };
    records.push({ type: "assistant", message: { id: "msg_reply", role: "assistant", content: [handback] } });
    fs.writeFileSync(path.join(agents, `agent-${id}.jsonl`), `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  };
  return { root, amHome, repo, spawn, node, transcript, ledgerFile: path.join(repo, "audits", "coverage.json") };
}

/** Census, scope and dispatch files of one deep run; returns its state and what dispatch.mjs printed. */
function plan(f, name, dims, manifest = {}) {
  const state = path.join(f.amHome, "audit-state", name);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  assert.ok(claimState({ home: f.amHome, state, invokedAt: f.repo, ppid: 101, readProc: (pid) => PROCS[pid] ?? null, startedAt: Date.parse(T0) }).ok);
  fs.writeFileSync(path.join(state, "manifest.json"), JSON.stringify({ repo: f.repo, tier: "deep", dimensions: dims, ...manifest }));
  fs.writeFileSync(path.join(state, "census.json"), f.node("census.mjs", [f.repo, "--inventory-out", path.join(state, "inventory.json")]));
  f.node("scope.mjs", [f.repo, "--state", state, "--tier", "deep", "--dims", dims.join(",")]);
  f.node("reconcile.mjs", ["--state", state]);
  fs.writeFileSync(path.join(state, "conventions.md"), "- plain ESM\n");
  return { state, printed: f.node("dispatch.mjs", ["--state", state]) };
}

function checkpoint(f, state, id, dim, more = []) {
  const args = ["--spans", path.join(state, "spans"), "--dim", dim, "--repo", f.repo, "--state", state];
  return f.spawn("checkpoint.mjs", [id, path.join(state, "findings-raw.md"), ...more, ...args]);
}

/**
 * A repo whose first audit read c.js and d.js for architecture, and a second, paired run up to its dispatch files. That run samples one of the two for
 * architecture again and leaves the other, `skipped`, on the list of `bugs` alone.
 */
function pairedRun(t) {
  const f = fixture(t);
  const first = plan(f, "run-first", ["architecture"]);
  f.transcript("a0000000000000001", ["src/c.js", "src/d.js"], "No findings.");
  const r = checkpoint(f, first.state, "a0000000000000001", "architecture", ["--header", "architecture"]);
  assert.equal(r.status, 0, r.stderr);
  f.node("record.mjs", [f.repo, "--state", first.state]);
  // Run ids hold the second they were made in, and both runs may fall into one: give the first an id of its own, in every entry.
  const { runId } = readJson(path.join(first.state, "scope.json"));
  fs.writeFileSync(f.ledgerFile, readText(f.ledgerFile).replaceAll(runId, `20261201T080000${runId.slice(15)}`));
  const before = readJson(f.ledgerFile);

  const { state, printed } = plan(f, "run-paired", ["architecture", "bugs"], { paired: true });
  const { dims } = readJson(path.join(state, "scope.json"));
  assert.deepEqual(dims.bugs.shards.map((s) => [...s].sort()), [SOURCE], "fixture: bugs lists every source file");
  assert.equal(dims.architecture.shards.length, 1);
  const [skipped, ...more] = SOURCE.filter((rel) => !dims.architecture.shards[0].includes(rel));
  assert.ok(skipped && more.length === 0, "fixture: architecture leaves out exactly one of them");
  return { ...f, state, printed, before, skipped };
}

/** Grades, records and publishes the run; returns the ledger and the staged evidence package. */
function finish(w) {
  fs.writeFileSync(path.join(w.state, "findings.json"), "[]\n");
  w.node("grade.mjs", ["--state", w.state]);
  w.node("record.mjs", [w.repo, "--state", w.state, "--dry-run"]);
  const md = w.node("report-path.mjs", [w.repo]).trim();
  fs.writeFileSync(path.join(w.state, "report-path.txt"), `${md}\n`);
  const json = md.replace(/\.md$/, ".json");
  w.node("runjson.mjs", ["--state", w.state, "--out", json]);
  w.node("render-report.mjs", [json, "--out", md]);
  w.node("record.mjs", [w.repo, "--state", w.state]);
  const e = readText(path.join(w.state, "evidence-id.txt")).trim();
  const facts = readJson(path.join(w.amHome, "coverage", "pending", `run-${e}`, "facts.json"));
  return { ledger: readJson(w.ledgerFile), run: readJson(json), md: readText(md), facts };
}

const shardsOf = (facts) => facts.shards.filter((s) => s.phase === "actual").map((s) => [s.dim, s.status]).sort();
const evidenceIssues = (facts) => facts.issues.map((i) => i.code).filter((code) => code.startsWith("evidence_"));

/** Asserts that this run read every listed file for both dimensions, and `skipped` for bugs only: its architecture entry is still the first run's. */
function assertCredited(w, ledger) {
  const { runId } = readJson(path.join(w.state, "scope.json"));
  for (const rel of SOURCE) {
    const { architecture, bugs } = ledger.entries[rel];
    assert.deepEqual([bugs.kind, bugs.run], ["read", runId], `${rel}: bugs`);
    if (rel === w.skipped) assert.deepEqual(architecture, w.before.entries[rel].architecture, `${rel}: architecture keeps its earlier entry`);
    else assert.deepEqual([architecture.kind, architecture.run], ["read", runId], `${rel}: architecture`);
  }
}

test("a paired run: one auditor's reply fills both blocks, the ledger credits both dimensions with what each was given, and the package is valid", (t) => {
  const w = pairedRun(t);
  const pairFile = path.join(w.state, `pair-${PAIR}.md`);
  assert.match(w.printed, new RegExp(`^pair architecture\\+bugs ${pairFile.replaceAll("+", "\\+")} ${fs.statSync(pairFile).size}$`, "m"));

  w.transcript(PAIRED, SOURCE, "### architecture\nNo findings.\n\n### bugs\nNo findings.\n");
  const r = checkpoint(w, w.state, PAIRED, PAIR);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readText(path.join(w.state, "findings-raw.md")), "### architecture\nNo findings.\n### bugs\nNo findings.\n");

  const { ledger, facts, run, md } = finish(w);
  assertCredited(w, ledger);
  assert.doesNotThrow(() => validateBatch(facts));
  assert.deepEqual(shardsOf(facts), [["architecture", "reported"], ["bugs", "reported"]]);
  // k is null for a dimension with one shard, in both halves.
  const rows = facts.agents.map((a) => [a.dim, a.k, a.accepted, a.pair_dim, a.pair_k, a.pair_accepted]);
  assert.deepEqual(rows, [["architecture", null, true, "bugs", null, true]]);
  assert.deepEqual(evidenceIssues(facts), []);
  assert.equal(run.paired, 1);
  assert.match(md, /1 paired auditor/);
});

test("one half's header is wrong: the other half is kept, and a second auditor sent alone completes the run as attempt 2", (t) => {
  const w = pairedRun(t);
  w.transcript(PAIRED, SOURCE, "### Architecture\nNo findings.\n\n### bugs\nNo findings.\n");
  const r = checkpoint(w, w.state, PAIRED, PAIR);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /^send alone: architecture$/m);

  w.transcript(ALONE, SOURCE.filter((rel) => rel !== w.skipped), "No findings.");
  const alone = checkpoint(w, w.state, ALONE, "architecture", ["--header", "architecture"]);
  assert.equal(alone.status, 0, alone.stderr);

  const { ledger, facts, run } = finish(w);
  assertCredited(w, ledger);
  assert.doesNotThrow(() => validateBatch(facts));
  assert.deepEqual(shardsOf(facts), [["architecture", "reported"], ["bugs", "reported"]]);
  const rows = facts.agents.map((a) => [a.agent_id, a.dim, a.attempt, a.accepted, a.pair_dim ?? null, a.pair_accepted ?? null]).sort();
  assert.deepEqual(rows, [[PAIRED, "bugs", 1, true, "architecture", false], [ALONE, "architecture", 2, true, null, null]]);
  assert.deepEqual(evidenceIssues(facts), []);
  assert.equal(run.paired, undefined, "an auditor that filled one shard is not counted as paired");
});

test("dispatch.mjs again on a state with one half done rewrites no dispatch, pair or evidence file and prints the same pair", (t) => {
  const w = pairedRun(t);
  w.transcript(PAIRED, SOURCE, "### bugs\nNo findings.\n");
  assert.equal(checkpoint(w, w.state, PAIRED, PAIR).status, 3);
  // dispatch-facts.json says of each dispatch file whether the last call wrote or kept it, paired or not. That word is the one difference allowed.
  const snapshot = () => Object.fromEntries(
    fs.readdirSync(w.state, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => {
      const file = path.join(d.parentPath, d.name);
      return [path.relative(w.state, file), readText(file).replaceAll(/:"(created|reused)"/g, ':"-"')];
    }).sort(),
  );
  const before = snapshot();
  const again = w.node("dispatch.mjs", ["--state", w.state]);
  assert.deepEqual(snapshot(), before);
  const pairLines = (out) => out.split("\n").filter((l) => l.startsWith("pair "));
  assert.deepEqual(pairLines(again), pairLines(w.printed));
  assert.equal(pairLines(again).length, 1);
});
