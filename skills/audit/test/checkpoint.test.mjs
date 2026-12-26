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
