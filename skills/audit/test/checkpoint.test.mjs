import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { extractReply, findTranscript } from "../checkpoint.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECKPOINT_PATH = path.join(__dirname, "..", "checkpoint.mjs");

const assistant = (...content) => JSON.stringify({ type: "assistant", message: { role: "assistant", content } });
const user = (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const text = (t) => ({ type: "text", text: t });
const handback = (message) => ({ type: "tool_use", name: "SubagentHandback", input: { message } });

function makeHome(agentId, lines) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "audit-checkpoint-"));
  const dir = path.join(home, ".claude", "projects", "-repo", "session-1", "subagents");
  fs.mkdirSync(dir, { recursive: true });
  if (lines) fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), lines.join("\n") + "\n");
  return home;
}

function runCli(home, args) {
  return spawnSync(process.execPath, [CHECKPOINT_PATH, ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });
}

test("extractReply returns the SubagentHandback message, not the reasoning text before it", () => {
  const jsonl = [user("go"), assistant(text("checking line 730")), assistant(handback("REFUTED | a.ts:1 | tested"))].join("\n");
  assert.equal(extractReply(jsonl), "REFUTED | a.ts:1 | tested");
});

test("extractReply keeps the handback even when text follows it", () => {
  const jsonl = [assistant(handback("finding line")), assistant(text("done"))].join("\n");
  assert.equal(extractReply(jsonl), "finding line");
});

test("extractReply falls back to the last assistant text when there is no handback", () => {
  const jsonl = [assistant(text("first")), user("tool output"), assistant(text("No findings."))].join("\n");
  assert.equal(extractReply(jsonl), "No findings.");
});

test("extractReply returns null when the agent ended on a usage-limit notice, and the mirror: a later real reply still counts", () => {
  const limit = JSON.stringify({ type: "assistant", isApiErrorMessage: true,
    message: { role: "assistant", content: [text("You've hit your session limit · resets 5:30pm (Europe/Berlin)")] } });
  assert.equal(extractReply([assistant(text("reading db/")), limit].join("\n")), null);
  assert.equal(extractReply([limit].join("\n")), null);
  assert.equal(extractReply([limit, assistant(text("I | db | q.sql:4 | c | e"))].join("\n")), "I | db | q.sql:4 | c | e");
});

test("extractReply keeps a handback delivered before a usage-limit notice: the reply was already made", () => {
  const limit = JSON.stringify({ type: "assistant", isApiErrorMessage: true,
    message: { role: "assistant", content: [text("You've hit your session limit · resets 5:30pm (Europe/Berlin)")] } });
  assert.equal(extractReply([assistant(text("reading db/")), assistant(handback("I | db | q.sql:4 | c | e")), limit].join("\n")), "I | db | q.sql:4 | c | e");
});

test("extractReply returns null for a transcript with no reply and skips malformed lines", () => {
  assert.equal(extractReply([user("go"), "{not json", assistant({ type: "tool_use", name: "Grep", input: {} })].join("\n")), null);
});

test("findTranscript finds the agent under any project/session and returns null for an unknown id", () => {
  const home = makeHome("abc123", [assistant(text("x"))]);
  const projects = path.join(home, ".claude", "projects");
  assert.equal(findTranscript("abc123", projects), path.join(projects, "-repo", "session-1", "subagents", "agent-abc123.jsonl"));
  assert.equal(findTranscript("nope", projects), null);
});

test("CLI appends the reply verbatim under the header", () => {
  const home = makeHome("abc123", [assistant(handback("I | x.ts:3 | a\nM | y.ts:9 | b\n\n"))]);
  const out = path.join(home, "findings-raw.md");
  fs.writeFileSync(out, "### db\nNo findings.\n");
  const r = runCli(home, ["abc123", out, "--header", "security"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(out, "utf8"), "### db\nNo findings.\n### security\nI | x.ts:3 | a\nM | y.ts:9 | b\n");
});

test("CLI writes a shard header verbatim", () => {
  const home = makeHome("shard2", [assistant(handback("C | db | q.sql:4 | c | e"))]);
  const out = path.join(home, "findings-raw.md");
  fs.writeFileSync(out, "### db · shard 1/3\nNo findings.\n");
  const r = runCli(home, ["shard2", out, "--header", "db · shard 2/3"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(out, "utf8"), "### db · shard 1/3\nNo findings.\n### db · shard 2/3\nC | db | q.sql:4 | c | e\n");
});

test("CLI exits 1 and writes nothing when the transcript is missing or has no reply", () => {
  const home = makeHome("empty", [user("go")]);
  const out = path.join(home, "findings-raw.md");
  assert.equal(runCli(home, ["missing", out]).status, 1);
  assert.equal(runCli(home, ["empty", out]).status, 1);
  assert.equal(fs.existsSync(out), false);
});

test("CLI still runs when invoked through a symlinked skills directory", () => {
  // ~/.claude/skills is a symlink into the claude-global checkout, so argv[1] and import.meta.url name the same file by two different paths. A main
  // guard comparing them unresolved made the CLI a silent no-op that exited 0 (2026-10-31 backlog-manager audit).
  const home = makeHome("abc123", [assistant(handback("M | z.ts:1 | c"))]);
  const link = path.join(home, "skills-link");
  fs.symlinkSync(path.dirname(CHECKPOINT_PATH), link);
  const out = path.join(home, "findings-raw.md");
  const r = spawnSync(process.execPath, [path.join(link, "checkpoint.mjs"), "abc123", out], { encoding: "utf8", env: { ...process.env, HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(out, "utf8"), "M | z.ts:1 | c\n");
});

test("CLI: an unknown flag, --spans without --dim, or a third positional → exit 2 with usage, writes nothing", () => {
  const home = makeHome("abc123", [assistant(text("reply"))]);
  const out = path.join(home, "out.md");
  for (const extra of [["--bogus=x"], ["--spans", path.join(home, "spans")], [path.join(home, "extra.md")]]) {
    const r = runCli(home, ["abc123", out, ...extra]);
    assert.equal(r.status, 2, extra.join(" "));
    assert.match(r.stderr, /^usage: checkpoint\.mjs/);
  }
  assert.ok(!fs.existsSync(out));
  assert.ok(!fs.existsSync(path.join(home, "extra.md")));
});

test("CLI --state also persists the auditor's attempt, and a failed capture never fails the checkpoint", () => {
  const read = [
    { type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/nowhere/a.ts" } }] } },
    { type: "assistant", message: { id: "m2", role: "assistant", content: [handback("No findings.")] } },
  ].map((r) => JSON.stringify(r));
  const home = makeHome("abc123", read);
  const out = path.join(home, "findings-raw.md");
  const state = path.join(home, "state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "evidence-id.txt"), "6f1c2a40-8d3e-4b7a-9c55-0123456789ab\n");
  const r = runCli(home, ["abc123", out, "--header", "db", "--spans", path.join(state, "spans"), "--dim", "db-1of2", "--repo", home, "--state", state]);
  assert.equal(r.status, 0, r.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(state, "attempts", "abc123.json"), "utf8"));
  assert.deepEqual([saved.agent.role, saved.agent.dim, saved.agent.k, saved.agent.attempt, saved.agent.accepted], ["auditor", "db", 1, 1, true]);
  assert.ok(fs.existsSync(path.join(state, "spans", "abc123.json")), "the ledger's spans path is unchanged");

  const again = runCli(home, ["abc123", out, "--spans", path.join(state, "spans"), "--dim", "db-1of2", "--repo", home, "--state", state]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(fs.readdirSync(path.join(state, "attempts")), ["abc123.json"], "a resume re-checkpoint replaces the attempt, it does not add one");
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, "attempts", "abc123.json"), "utf8")).agent.attempt, 1, "the attempt number is kept on a re-run");

  // A second agent for the same dispatch key is the next attempt.
  const home2 = makeHome("def456", read);
  fs.cpSync(state, path.join(home2, "state"), { recursive: true });
  const state2 = path.join(home2, "state");
  const other = runCli(home2, ["def456", path.join(home2, "o.md"), "--spans", path.join(state2, "spans"), "--dim", "db-1of2", "--repo", home2, "--state", state2]);
  assert.equal(other.status, 0, other.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state2, "attempts", "def456.json"), "utf8")).agent.attempt, 2);

  // A state with no evidence id makes the capture throw; the reply and the ledger spans are still written and the exit is 0.
  const bare = path.join(home, "bare");
  fs.mkdirSync(bare);
  const outBad = path.join(home, "findings-bad.md");
  const bad = runCli(home, ["abc123", outBad, "--spans", path.join(bare, "spans"), "--dim", "db", "--repo", home, "--state", bare]);
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stderr, /attempt evidence not saved for abc123/);
  assert.equal(fs.readFileSync(outBad, "utf8"), "No findings.\n");
  assert.ok(fs.existsSync(path.join(bare, "spans", "abc123.json")));
  assert.ok(!fs.existsSync(path.join(bare, "attempts")) && !fs.existsSync(path.join(bare, "evidence-id.txt")));
});

test("CLI --state without --dim is a usage error", () => {
  const home = makeHome("abc123", [assistant(handback("x"))]);
  const r = runCli(home, ["abc123", path.join(home, "o.md"), "--state", home]);
  assert.equal(r.status, 2);
});

// ---- a pair key ----------------------------------------------------------------------------------------------------------------------------------------

const ARCH = "### architecture";
const BUGS = "### bugs · shard 2/2";
const PAIR = "architecture+bugs-2of2";

/**
 * A home with one auditor whose reply is `reply`, after a full read of each repo file, and a state whose scope.json plans `architecture` over a.ts and b.ts
 * and `bugs` shard 2 of 2 over a.ts and c.ts; d.ts is on neither list. `run(id, args)` is the checkpoint CLI over it.
 */
function pairWorld(reply, { id = "pair1" } = {}) {
  const home = makeHome(id, null);
  const repo = path.join(home, "repo");
  const state = path.join(home, "state");
  fs.mkdirSync(repo);
  fs.mkdirSync(state);
  const rels = ["a.ts", "b.ts", "c.ts", "d.ts"];
  for (const rel of rels) fs.writeFileSync(path.join(repo, rel), "x\n");
  fs.writeFileSync(path.join(state, "evidence-id.txt"), "6f1c2a40-8d3e-4b7a-9c55-0123456789ab\n");
  fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify({
    tier: "deep", dims: { architecture: { shards: [["a.ts", "b.ts"]] }, bugs: { shards: [["e.ts"], ["a.ts", "c.ts"]] } },
  }));
  const write = (agentId, message) => {
    const reads = rels.flatMap((rel, i) => [
      { type: "assistant", message: { id: `m${i}`, role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { file_path: path.join(repo, rel) } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "     1\tx" }] } },
    ]);
    const lines = [...reads.map((r) => JSON.stringify(r)), ...(message === null ? [] : [assistant(handback(message))])];
    fs.writeFileSync(path.join(home, ".claude", "projects", "-repo", "session-1", "subagents", `agent-${agentId}.jsonl`), `${lines.join("\n")}\n`);
  };
  write(id, reply);
  const out = path.join(home, "findings-raw.md");
  const w = {
    home, repo, state, out, write,
    run: (dim = PAIR, agent = id, more = []) => runCli(home, [agent, out, "--spans", path.join(state, "spans"), "--dim", dim, "--repo", repo, "--state", state, ...more]),
    raw: () => (fs.existsSync(out) ? fs.readFileSync(out, "utf8") : null),
    spans: () => (fs.existsSync(path.join(state, "spans")) ? fs.readdirSync(path.join(state, "spans")).sort() : []),
    files: (name) => Object.keys(JSON.parse(fs.readFileSync(path.join(state, "spans", name), "utf8")).files),
    attempt: (agent = id) => {
      const { agent: a } = JSON.parse(fs.readFileSync(path.join(state, "attempts", `${agent}.json`), "utf8"));
      return [a.dim, a.k, a.accepted, a.pair_dim, a.pair_k, a.pair_accepted, a.attempt];
    },
  };
  return w;
}

test("pair key, both headers once with a body: two blocks, two spans files without the partner's own files, one attempt with both halves accepted, exit 0", () => {
  const w = pairWorld(`${ARCH}\nI | architecture | a.ts:1 | c | e\n\n${BUGS}\nNo findings.\n`);
  fs.writeFileSync(w.out, "### docs\nNo findings.\n");
  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.raw(), `### docs\nNo findings.\n${ARCH}\nI | architecture | a.ts:1 | c | e\n${BUGS}\nNo findings.\n`);
  assert.deepEqual(w.spans(), ["pair1.architecture.json", "pair1.bugs-2of2.json"]);
  assert.deepEqual(w.files("pair1.architecture.json"), ["a.ts", "b.ts", "d.ts"]);
  assert.deepEqual(w.files("pair1.bugs-2of2.json"), ["a.ts", "c.ts", "d.ts"]);
  const { agentId, dim } = JSON.parse(fs.readFileSync(path.join(w.state, "spans", "pair1.bugs-2of2.json"), "utf8"));
  assert.deepEqual([agentId, dim], ["pair1", "bugs-2of2"], "record.mjs reads the key from the file, so the ledger credits shard 2");
  assert.deepEqual(w.attempt(), ["architecture", null, true, "bugs", 2, true, 1]);
  assert.doesNotMatch(r.stdout, /send alone/);
});

test("pair key, blocks in the other order are filed under their own headers", () => {
  const w = pairWorld(`${BUGS}\nM | bugs | c.ts:1 | c | e\n${ARCH}\nNo findings.`);
  assert.equal(w.run().status, 0);
  assert.equal(w.raw(), `${ARCH}\nNo findings.\n${BUGS}\nM | bugs | c.ts:1 | c | e\n`);
});

test("pair key, one half unusable: the good block and its spans file, an attempt with that half accepted, exit 3 and the key to send alone", () => {
  const good = `${BUGS}\nM | bugs | c.ts:1 | c | e\n`;
  const cases = {
    "header missing": good,
    "header repeated": `${ARCH}\nfirst\n${good}${ARCH}\nsecond`,
    "body empty": `${ARCH}\n\n${good}`,
    "a header of another shard": `### architecture · shard 1/2\nI | architecture | b.ts:1 | c | e\n${good}`,
    "a wrong header after the good block": `${good}### Architecture\nI | architecture | b.ts:1 | c | e`,
  };
  for (const [name, reply] of Object.entries(cases)) {
    const w = pairWorld(reply);
    const r = w.run();
    assert.equal(r.status, 3, name);
    assert.equal(w.raw(), good, name);
    assert.deepEqual(w.spans(), ["pair1.bugs-2of2.json"], name);
    assert.deepEqual(w.files("pair1.bugs-2of2.json"), ["a.ts", "c.ts", "d.ts"], name);
    assert.deepEqual(w.attempt(), ["bugs", 2, true, "architecture", null, false, 1], name);
    assert.deepEqual(r.stdout.split("\n").filter((l) => l.startsWith("send alone")), ["send alone: architecture"], name);
  }
  const w = pairWorld(`${ARCH}\nNo findings.`);
  assert.equal(w.run().status, 3);
  assert.deepEqual(w.attempt(), ["architecture", null, true, "bugs", 2, false, 1]);
  assert.deepEqual(w.files("pair1.architecture.json"), ["a.ts", "b.ts", "d.ts"]);
});

test("pair key, no usable header: no block, no spans file, an attempt with neither half accepted, exit 3 and both keys", () => {
  const w = pairWorld("I | architecture | a.ts:1 | c | e");
  const r = w.run();
  assert.equal(r.status, 3);
  assert.equal(w.raw(), null);
  assert.deepEqual(w.spans(), []);
  assert.deepEqual(w.attempt(), ["architecture", null, false, "bugs", 2, false, 1]);
  assert.deepEqual(r.stdout.split("\n").filter((l) => l.startsWith("send alone")), ["send alone: architecture", "send alone: bugs-2of2"]);
  assert.match(r.stderr, /I \| architecture \| a\.ts:1/);
});

test("pair key: text before the first header, or under a header that is neither half's, goes to stderr and into no file", () => {
  const w = pairWorld(`Here is what I found.\n${ARCH}\nNo findings.\n### notes\nstray line\n${BUGS}\nNo findings.`);
  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.raw(), `${ARCH}\nNo findings.\n${BUGS}\nNo findings.\n`);
  assert.match(r.stderr, /Here is what I found\./);
  assert.match(r.stderr, /stray line/);
});

test("pair key: a re-run for the same agent replaces its spans files and its attempt, and the lone retry of a failed half is attempt 2", () => {
  const w = pairWorld(`${ARCH}\nNo findings.\n${BUGS}\nNo findings.`);
  assert.equal(w.run().status, 0);
  w.write("pair1", `${ARCH}\nNo findings.`);
  assert.equal(w.run().status, 3);
  assert.deepEqual(w.spans(), ["pair1.architecture.json"], "the spans file of the half that no longer reports is gone");
  assert.deepEqual(w.attempt(), ["architecture", null, true, "bugs", 2, false, 1]);
  w.write("solo1", "No findings.");
  const solo = w.run("bugs-2of2", "solo1", ["--header", "bugs · shard 2/2"]);
  assert.equal(solo.status, 0, solo.stderr);
  assert.deepEqual(w.attempt("solo1"), ["bugs", 2, true, undefined, undefined, undefined, 2]);
  assert.deepEqual(w.spans(), ["pair1.architecture.json", "solo1.json"]);
});

test("pair key: no transcript or no reply is exit 1 with nothing written", () => {
  const w = pairWorld(null);
  assert.equal(w.run().status, 1);
  assert.equal(w.run(PAIR, "missing").status, 1);
  assert.deepEqual([w.raw(), w.spans(), fs.existsSync(path.join(w.state, "attempts"))], [null, [], false]);
});

test("pair key: --header, no --state, no --spans, a malformed key, or a key scope.json does not plan → exit 2, nothing written", () => {
  const w = pairWorld(`${ARCH}\nNo findings.\n${BUGS}\nNo findings.`);
  const spans = ["--spans", path.join(w.state, "spans")];
  const state = ["--state", w.state];
  const run = (...args) => runCli(w.home, ["pair1", w.out, "--repo", w.repo, ...args]);
  const cases = [
    ["--dim", PAIR, ...spans, ...state, "--header", "architecture"], ["--dim", PAIR, ...spans], ["--dim", PAIR, ...state], ["--dim", PAIR],
    ["--dim", "architecture+", ...spans, ...state], ["--dim", "architecture+fe-be+bugs-2of2", ...spans, ...state],
    ["--dim", "architecture+bugs-2of3", ...spans, ...state], ["--dim", "architecture+bugs", ...spans, ...state],
  ];
  for (const args of cases) assert.equal(run(...args).status, 2, args.join(" "));
  fs.rmSync(path.join(w.state, "scope.json"));
  assert.equal(w.run().status, 2, "no scope.json: which files are whose cannot be told");
  assert.deepEqual([w.raw(), w.spans(), fs.existsSync(path.join(w.state, "attempts"))], [null, [], false]);
});
