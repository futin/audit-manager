import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { isValid, templateHash } from "../ledger.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_CLI = path.join(__dirname, "..", "seed-ledger.mjs");
const DIM_MD = fs.readFileSync(path.join(__dirname, "..", "references", "dimensions.md"), "utf8");
const SID = "11111111-2222-3333-4444-555555555555";

function git(dir, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();
}

let n = 0;
/** One subagent transcript: a first user prompt at `ts`, then Read calls of `reads` ([absPath, offset, limit]). */
function transcript(ts, prompt, reads) {
  const recs = [{ type: "user", timestamp: ts, message: { role: "user", content: prompt } }];
  for (const [file_path, offset, limit] of reads) {
    const id = `toolu_${++n}`;
    recs.push({ type: "assistant", timestamp: ts, message: { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path, offset, limit } }] } });
    recs.push({ type: "user", timestamp: ts, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: Array.from({ length: Number(limit) > 0 ? Number(limit) : 2000 }, (_, i) => `${(Number(offset) || 1) + i}\ttext`).join("\n") }] } });
  }
  recs.push({ type: "assistant", timestamp: ts, message: { id: `msg_end${++n}`, role: "assistant", content: [{ type: "text", text: "No findings." }] } });
  return recs.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/**
 * A git repo (src/a.ts 100 lines, src/b.ts and src/c.ts 10 lines each at commit C; a.ts 300 lines in the working tree) and a fake HOME holding session SID.
 * `pkg` puts the files in that package of the git repo, and `repo` is the package. An agent with no `description` has no meta file; `head` is text
 * written before the transcript's first record.
 */
function fixture(agents, { pkg = "." } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-seed-repo-")));
  const repo = path.join(root, pkg);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "a\n".repeat(100));
  fs.writeFileSync(path.join(repo, "src", "b.ts"), "b\n".repeat(10));
  fs.writeFileSync(path.join(repo, "src", "c.ts"), "c\n".repeat(10));
  git(root, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "c");
  const commit = git(repo, "rev-parse", "HEAD");
  const versions = { "src/a.ts": git(repo, "rev-parse", "HEAD:./src/a.ts"), "src/b.ts": git(repo, "rev-parse", "HEAD:./src/b.ts") };
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "a\n".repeat(300));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "audit-seed-home-"));
  const dir = path.join(home, ".claude", "projects", "-repo", SID, "subagents");
  fs.mkdirSync(dir, { recursive: true });
  for (const [id, { description, ts, prompt, reads, head = "" }] of Object.entries(agents)) {
    if (description !== undefined) fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: "Explore", description }));
    fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), head + transcript(ts, prompt, reads.map(([rel, o, l]) => [path.join(repo, rel), o, l])));
  }
  return { repo, home, commit, versions };
}
const seed = ({ repo, home, commit, tier = "deep" }, ...extra) =>
  spawnSync(process.execPath, [SEED_CLI, SID, "--at", commit, "--tier", tier, "--repo", repo, ...extra], { encoding: "utf8", env: { ...process.env, HOME: home } });
const ledgerOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, "audits", "coverage.json"), "utf8"));

const AGENTS = {
  sec: { description: "security auditor", ts: "2026-11-29T12:14:12.081Z", prompt: "Read /tmp/audit-state/x/dispatch-security-2of3.md in full and follow it exactly.",
    reads: [["src/a.ts", 1, 60], ["src/b.ts", 1, 2]] },
  bug: { description: "audit bugs 1/6", ts: "2026-11-29T12:15:00.000Z", prompt: "Audit the bugs dimension.", reads: [["src/b.ts"]] },
  sk: { description: "skeptic F3", ts: "2026-11-29T12:30:00.000Z", prompt: "Check finding F3.", reads: [["src/a.ts"]] },
};

test("seeds read entries: dimension from the dispatch file or the description; versions and line counts at --at", () => {
  const fx = fixture(AGENTS);
  const r = seed(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "seeded 2 entries from 2 auditors; skipped 1 agents (no dimension); dirty assumed false");
  const ledger = ledgerOf(fx.repo);
  const run = `20261129T121412-${fx.commit.slice(0, 7)}`;
  assert.deepEqual(ledger.runs, { [run]: { date: "2026-11-29", commit: fx.commit, dirty: false } });
  assert.deepEqual(ledger.entries, {
    "src/a.ts": { security: { v: fx.versions["src/a.ts"], tier: "deep", date: "2026-11-29", run, tpl: templateHash(DIM_MD, "security"), kind: "read" } },
    "src/b.ts": { bugs: { v: fx.versions["src/b.ts"], tier: "deep", date: "2026-11-29", run, tpl: templateHash(DIM_MD, "bugs"), kind: "read" } },
  });
  assert.deepEqual([ledger.schema, ledger.scope, ledger.lastFull], [1, ".", null]);
});

test("--tier quick is recorded as quick: the entries count for a quick run and not for a deep one", () => {
  const fx = fixture(AGENTS);
  const r = seed({ ...fx, tier: "quick" });
  assert.equal(r.status, 0, r.stderr);
  const { entries } = ledgerOf(fx.repo);
  const seeded = [entries["src/a.ts"].security, entries["src/b.ts"].bugs];
  assert.deepEqual(seeded.map((e) => e.tier), ["quick", "quick"]);
  for (const e of seeded) assert.deepEqual(["quick", "deep"].map((tier) => isValid(e, { ...e, tier })), [true, false]);
});

test("--repo on a package of the git repo: paths resolve from the package and the ledger's scope names it", () => {
  const fx = fixture(AGENTS, { pkg: "packages/api" });
  const r = seed(fx);
  assert.equal(r.status, 0, r.stderr);
  const ledger = ledgerOf(fx.repo);
  assert.equal(ledger.scope, "packages/api");
  assert.deepEqual(Object.keys(ledger.entries), ["src/a.ts", "src/b.ts"]);
  assert.equal(ledger.entries["src/a.ts"].security.v, fx.versions["src/a.ts"]);
});

const DISPATCHED = "Read /tmp/audit-state/x/dispatch-bugs-1of2.md in full and follow it exactly.";
for (const [name, agent] of [
  ["a prompt made of content blocks", { description: "auditor", prompt: [{ type: "image", source: {} }, { type: "text", text: DISPATCHED }] }],
  ["a torn first line before the prompt", { description: "auditor", prompt: DISPATCHED, head: '{"type":"user","mess\n' }],
  ["no meta file", { prompt: DISPATCHED }],
]) {
  test(`${name}: the dispatch file the prompt names still gives the dimension`, () => {
    const fx = fixture({ bug: { ts: "2026-11-29T12:15:00.000Z", reads: [["src/b.ts"]], ...agent } });
    const r = seed(fx);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "seeded 1 entries from 1 auditors; skipped 0 agents (no dimension); dirty assumed false");
    assert.deepEqual(Object.keys(ledgerOf(fx.repo).entries["src/b.ts"]), ["bugs"]);
    assert.match(Object.keys(ledgerOf(fx.repo).runs)[0], /^20261129T121500-/);
  });
}

test("an existing coverage.json is refused without --force", () => {
  const fx = fixture(AGENTS);
  assert.equal(seed(fx).status, 0);
  const again = seed(fx);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /coverage\.json exists — pass --force to replace it/);
  assert.equal(seed(fx, "--force").status, 0);
});

test("two auditors on the same dimension and shard → refuse; --after reads only the later run", () => {
  const fx = fixture({
    early: { description: "audit bugs 1/6", ts: "2026-11-28T10:00:00.000Z", prompt: "x", reads: [["src/a.ts"]] },
    late: { description: "audit bugs 1/6", ts: "2026-11-29T10:00:00.000Z", prompt: "x", reads: [["src/b.ts"]] },
  });
  const r = seed(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /session holds more than one audit run — pass --after <ISO time>/);
  const ok = seed(fx, "--after", "2026-11-29T00:00:00Z");
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(Object.keys(ledgerOf(fx.repo).entries), ["src/b.ts"]);
  assert.match(Object.keys(ledgerOf(fx.repo).runs)[0], /^20261129T100000-/);
});

test("a retried shard beside shards that ran once is merged, with a note, and the run id is the first auditor's", () => {
  const fx = fixture({
    s1: { description: "audit bugs 1/2", ts: "2026-11-29T10:00:00.000Z", prompt: "x", reads: [["src/a.ts"]] },
    s2: { description: "audit bugs 2/2", ts: "2026-11-29T10:01:00.000Z", prompt: "x", reads: [["src/b.ts"]] },
    s2retry: { description: "audit bugs 2/2", ts: "2026-11-29T11:01:00.000Z", prompt: "x", reads: [["src/c.ts"]] },
  });
  const r = seed(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "bugs#2of2: 2 auditors, reads unioned (a retry; pass --after <ISO time> if the session holds two runs)\n");
  assert.deepEqual(Object.keys(ledgerOf(fx.repo).entries).sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.match(Object.keys(ledgerOf(fx.repo).runs)[0], /^20261129T100000-/);
});

test("a retry's reads are unioned with the first attempt's before the 50% rule", () => {
  // src/a.ts is 100 lines at --at: each attempt reads 30, together 60.
  const fx = fixture({
    s1: { description: "audit bugs 1/2", ts: "2026-11-29T10:00:00.000Z", prompt: "x", reads: [["src/b.ts"]] },
    s2: { description: "audit bugs 2/2", ts: "2026-11-29T10:01:00.000Z", prompt: "x", reads: [["src/a.ts", 1, 30]] },
    s2retry: { description: "audit bugs 2/2", ts: "2026-11-29T11:01:00.000Z", prompt: "x", reads: [["src/a.ts", 31, 30]] },
  });
  const r = seed(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(ledgerOf(fx.repo).entries).sort(), ["src/a.ts", "src/b.ts"]);
});

test("a dimension's shard spans are unioned before the 50% rule", () => {
  // src/a.ts is 100 lines at --at: two shards reading 40 + 30 lines cover 70% together, though neither reaches 50% alone.
  const over = fixture({
    s1: { description: "audit bugs 1/2", ts: "2026-11-29T10:00:00.000Z", prompt: "x", reads: [["src/a.ts", 1, 40]] },
    s2: { description: "audit bugs 2/2", ts: "2026-11-29T10:01:00.000Z", prompt: "x", reads: [["src/a.ts", 41, 30]] },
  });
  const r = seed(over);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(ledgerOf(over.repo).entries), ["src/a.ts"]);
  assert.equal(ledgerOf(over.repo).entries["src/a.ts"].bugs.kind, "read");

  // Lines 1–20 and 21–40: the union is 40%, still under the threshold, so no entry.
  const under = fixture({
    s1: { description: "audit bugs 1/2", ts: "2026-11-29T10:00:00.000Z", prompt: "x", reads: [["src/a.ts", 1, 20]] },
    s2: { description: "audit bugs 2/2", ts: "2026-11-29T10:01:00.000Z", prompt: "x", reads: [["src/a.ts", 21, 20]] },
  });
  const u = seed(under);
  assert.equal(u.status, 0, u.stderr);
  assert.deepEqual(ledgerOf(under.repo).entries, {});
});

test("CLI: an unknown flag → exit 2 with usage, writes nothing", () => {
  const fx = fixture(AGENTS);
  const r = seed(fx, "--bogus", "x");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^usage: seed-ledger\.mjs/);
  assert.ok(!fs.existsSync(path.join(fx.repo, "audits", "coverage.json")));
});

test("CLI: a --tier that is missing or neither quick nor deep, or no --at → exit 2 with usage, writes nothing", () => {
  const fx = fixture(AGENTS);
  const at = ["--at", fx.commit];
  for (const args of [at, [...at, "--tier", "Deep"], [...at, "--tier", "full"], ["--tier", "deep"]]) {
    const r = spawnSync(process.execPath, [SEED_CLI, SID, "--repo", fx.repo, ...args], { encoding: "utf8", env: { ...process.env, HOME: fx.home } });
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /^usage: seed-ledger\.mjs/);
    assert.ok(!fs.existsSync(path.join(fx.repo, "audits", "coverage.json")), args.join(" "));
  }
});

test("a coverage.json that is a symlink is refused even with --force, and its target is left untouched", () => {
  const fx = fixture(AGENTS);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "audit-seed-outside-"));
  const target = path.join(outside, ".zshrc");
  fs.writeFileSync(target, "export PATH=/usr/bin\n");
  fs.mkdirSync(path.join(fx.repo, "audits"));
  fs.symlinkSync(target, path.join(fx.repo, "audits", "coverage.json"));
  const r = seed(fx, "--force");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audits\/coverage\.json is a symlink — refusing to write the ledger through it/);
  assert.equal(fs.readFileSync(target, "utf8"), "export PATH=/usr/bin\n");
});

test("a dangling coverage.json symlink is refused without --force too, and nothing is created at its target", () => {
  const fx = fixture(AGENTS);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "audit-seed-outside-"));
  fs.mkdirSync(path.join(fx.repo, "audits"));
  fs.symlinkSync(path.join(outside, "planted"), path.join(fx.repo, "audits", "coverage.json"));
  const r = seed(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audits\/coverage\.json is a symlink — refusing to write the ledger through it/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

// ── Input failures: each exits 1 with its reason and writes no coverage.json ──

const noLedger = (repo) => assert.ok(!fs.existsSync(path.join(repo, "audits", "coverage.json")));

test("--after that is not an ISO time → exit 1 naming it, writes nothing", () => {
  const fx = fixture(AGENTS);
  const r = seed(fx, "--after", "yesterday");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--after is not an ISO time: yesterday/);
  noLedger(fx.repo);
});

test("--at that is not a commit → exit 1 naming it, writes nothing", () => {
  const fx = fixture(AGENTS);
  const r = seed({ ...fx, commit: "no-such-ref" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a commit in .*: no-such-ref/);
  noLedger(fx.repo);
});

test("no session with that id under the projects dir → exit 1, writes nothing", () => {
  const fx = fixture(AGENTS);
  const other = "99999999-8888-7777-6666-555555555555";
  const r = spawnSync(process.execPath, [SEED_CLI, other, "--at", fx.commit, "--tier", "deep", "--repo", fx.repo], {
    encoding: "utf8", env: { ...process.env, HOME: fx.home },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`no session ${other} under ~/\\.claude/projects`));
  noLedger(fx.repo);
});

test("a session whose agents name no dimension → exit 1 counting the skipped agents, writes nothing", () => {
  const fx = fixture({ sk: AGENTS.sk, other: { description: "explore the repo", ts: "2026-11-29T12:31:00.000Z", prompt: "Look around.", reads: [["src/b.ts"]] } });
  const r = seed(fx);
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`no auditors found in session ${SID} \\(skipped 2 agents with no dimension\\)`));
  noLedger(fx.repo);
});

test("a file the transcript read that does not exist at --at gets no entry; the files that do still seed", () => {
  const fx = fixture({ bug: { description: "audit bugs 1/1", ts: "2026-11-29T12:15:00.000Z", prompt: "x", reads: [["src/b.ts"], ["src/new.ts"]] } });
  fs.writeFileSync(path.join(fx.repo, "src", "new.ts"), "n\n".repeat(10));
  const r = seed(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(ledgerOf(fx.repo).entries), ["src/b.ts"]);
});

test("a paired auditor is skipped even when its description names a dimension: its reads belong to two", () => {
  const pair = { description: "audit bugs 1/6", ts: "2026-11-29T12:16:00.000Z", reads: [["src/c.ts"]],
    prompt: "Read /tmp/audit-state/x/pair-architecture-1of3+bugs-1of6.md in full and follow it exactly. It names dispatch-bugs-1of6.md." };
  const fx = fixture({ ...AGENTS, pair });
  const r = seed(fx);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "seeded 2 entries from 2 auditors; skipped 2 agents (no dimension); dirty assumed false");
  assert.deepEqual(Object.keys(ledgerOf(fx.repo).entries), ["src/a.ts", "src/b.ts"]);
});
