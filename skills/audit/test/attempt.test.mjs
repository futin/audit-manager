// attempt.mjs: one subagent transcript becomes one Attempt — the agent row, its ordered tool-call events, the files each touched and the line fragments each
// shows — before the ledger parser merges anything (audit-observability spec §3.2).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { attemptKeys, attemptNumber, captureAttempt, loadAttempts, missingEvidence, persistAttempt } from "../attempt.mjs";
import { saveDispatch } from "../dispatch-facts.mjs";
import { writePlan } from "../plan-facts.mjs";
import { readSpans } from "../reads.mjs";
import { validateBatch } from "../evidence-schema.mjs";
import "./tmp-cleanup.mjs";

const ATTEMPT_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "attempt.mjs");
const PATHS = ["src/a.ts", "src/b.ts", "src/big.ts", "src/empty.ts"];
const SECRET = "sk-live-0123456789abcdef";

/** A tmp repo (a.ts 200 lines, b.ts 50, big.ts 3000, empty.ts 0), a private state dir holding its plan, and a cleanup. */
function world(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-attempt-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  const state = path.join(dir, "state");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  const body = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join("");
  fs.writeFileSync(path.join(repo, "src/a.ts"), body(200));
  fs.writeFileSync(path.join(repo, "src/b.ts"), body(50));
  fs.writeFileSync(path.join(repo, "src/big.ts"), body(3000));
  fs.writeFileSync(path.join(repo, "src/empty.ts"), "");
  fs.mkdirSync(state, { mode: 0o700 });
  writePlan(state, { scopePath: ".", facts: { files: PATHS.map((p, i) => ({ file_id: i + 1, path: p })) } });
  return { dir, repo, state, file: (p) => path.join(repo, p) };
}

let seq = 0;
const nextId = () => `toolu_${++seq}`;
/** The assistant tool_use record and the user tool_result record answering it. `id: null` omits the id; `result: null` leaves the call unpaired. */
function call(name, input, { id = nextId(), result = "ok", isError = false, msg = `msg_${id}`, usage, time } = {}) {
  const use = { type: "tool_use", ...(id === null ? {} : { id }), name, input };
  const a = { type: "assistant", sessionId: "sess-1", ...(time ? { timestamp: time } : {}), message: { id: msg, role: "assistant", content: [use], ...(usage ? { usage } : {}) } };
  const out = [JSON.stringify(a)];
  if (result !== null) {
    out.push(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: result }] } }));
  }
  return out;
}
const jsonl = (...calls) => calls.flat().join("\n") + "\n";
const numbered = (first, last) => Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => `${String(first + i).padStart(6)}\tsecret ${SECRET}`).join("\n");
const read = (w, rel, extra = {}, opts = {}) => {
  const offset = Number(extra.offset) || 1;
  const limit = Number(extra.limit) > 0 ? Number(extra.limit) : 2000;
  return call("Read", { file_path: w.file(rel), ...extra }, { result: numbered(offset, offset + limit - 1), ...opts });
};
/** `n` lines of shell output. */
const printed = (n, line = "text") => Array.from({ length: n }, () => line).join("\n");
/** A Bash call; the default result is longer than anything a test here prints. */
const bash = (command, opts) => call("Bash", { command }, { result: printed(5000), ...opts });
const capture = (w, text, extra = {}) =>
  captureAttempt({ state: w.state, agentId: "agent1", role: "auditor", dispatchKey: "db-1of2", attempt: 1, accepted: true, repo: w.repo, jsonl: text, ...extra });
const spanTotal = (a) => a.spans.reduce((n, s) => n + s.hi - s.lo + 1, 0);
const issue = (a, code) => a.issues.find((i) => i.code === code);

test("reads 1–100, 50–150, 1–100 make three events, 301 occurrences and the legacy union 1–150", (t) => {
  const w = world(t);
  const text = jsonl(
    read(w, "src/a.ts", { offset: 1, limit: 100 }), read(w, "src/a.ts", { offset: 50, limit: 101 }), read(w, "src/a.ts", { offset: 1, limit: 100 }),
  );
  const a = capture(w, text);
  assert.equal(a.events.length, 3);
  assert.deepEqual(a.events.map((e) => e.ordinal), [1, 2, 3]);
  assert.equal(new Set(a.events.map((e) => e.tool_id)).size, 3, "equal ranges keep distinct ids");
  assert.equal(spanTotal(a), 301);
  assert.deepEqual(a.spans.map((s) => [s.lo, s.hi]), [[1, 100], [50, 150], [1, 100]]);
  assert.ok(a.spans.every((s) => s.confidence === "observed" && s.file_id === 1));
  const legacy = readSpans(text, { repoRoot: w.repo, lineCount: () => 200 });
  assert.deepEqual(legacy.get("src/a.ts").spans, [[1, 150]]);
  assert.deepEqual(a.issues, []);
});

test("a tool id replayed after compaction adds no event, while a conflicting replay, a missing id and an id of another agent are told apart", (t) => {
  const w = world(t);
  const first = read(w, "src/a.ts", { limit: 10 }, { id: "toolu_replay" });
  const text = jsonl(first, bash("echo compacted"), first);
  const a = capture(w, text);
  assert.equal(a.events.filter((e) => e.tool_id === "toolu_replay").length, 1);
  assert.equal(a.events.length, 2);
  assert.equal(issue(a, "tool_id_conflict"), undefined);
  assert.equal(spanTotal(a), 10, "the replay adds no occurrences: one read of 10 lines, not two");
  assert.equal(spanTotal(capture(w, jsonl(first, bash("echo compacted"), read(w, "src/a.ts", { limit: 10 })))), 20, "a genuine repeat (new id) does");

  const conflict = jsonl(read(w, "src/a.ts", { limit: 10 }, { id: "toolu_c" }), read(w, "src/b.ts", { limit: 5 }, { id: "toolu_c" }));
  const c = capture(w, conflict);
  assert.equal(c.events.length, 1, "the first call keeps the id, the conflicting replay is a diagnostic");
  assert.equal(issue(c, "tool_id_conflict").count, 1);

  const missing = capture(w, jsonl(read(w, "src/a.ts", { limit: 10 }, { id: null, result: null }), read(w, "src/b.ts", { limit: 5 })));
  assert.equal(missing.events.length, 1);
  assert.equal(issue(missing, "tool_id_missing").count, 1);

  const x = capture(w, jsonl(read(w, "src/a.ts", { limit: 10 }, { id: "toolu_same" })), { agentId: "agentX" });
  const y = capture(w, jsonl(read(w, "src/a.ts", { limit: 10 }, { id: "toolu_same" })), { agentId: "agentY" });
  assert.equal(x.events[0].tool_id, y.events[0].tool_id);
  assert.notEqual(x.events[0].agent_id, y.events[0].agent_id);
  assert.deepEqual([...x.issues, ...y.issues], []);
  const keys = new Set([...x.events, ...y.events].map((e) => `${e.agent_id}/${e.tool_id}`));
  assert.equal(keys.size, 2, "(agent, tool id) is the key, so the shared id does not collide");
});

test("numbered lines 1,2,9 are two observed fragments for evidence while the ledger keeps one span", (t) => {
  const w = world(t);
  const text = jsonl(call("Read", { file_path: w.file("src/a.ts") }, { result: ["     1\ta", "     2\tb", "     9\tc"].join("\n") }));
  const a = capture(w, text);
  assert.deepEqual(a.spans.map((s) => [s.fragment, s.lo, s.hi]), [[1, 1, 2], [2, 9, 9]]);
  assert.deepEqual(readSpans(text, { repoRoot: w.repo, lineCount: () => 200 }).get("src/a.ts").spans, [[1, 9]]);
});

test("a failed, truncated, unpaired, malformed, unnumbered and empty-file call each says what it was", (t) => {
  const w = world(t);
  const text = jsonl(
    call("Read", { file_path: w.file("src/a.ts") }, { isError: true, result: "File does not exist" }),
    call("Read", { file_path: w.file("src/big.ts") }, { result: numbered(1, 1400) }),
    call("Read", { file_path: w.file("src/b.ts") }, { result: null }),
    call("Read", { file_path: w.file("src/empty.ts") }, { result: "" }),
    call("Read", { file_path: w.file("src/a.ts"), limit: 5 }, { result: "File too large to read" }),
  ) + "{not json\n";
  const a = capture(w, text);
  assert.deepEqual(a.events.map((e) => e.outcome), ["failed", "truncated", "unpaired", "empty", "unnumbered"]);
  assert.deepEqual(a.event_files.map((f) => [f.file_id, f.kind]), [[1, "read"], [3, "read"], [2, "read"], [4, "read"], [1, "read"]]);
  assert.deepEqual(a.spans.map((s) => [s.file_id, s.lo, s.hi]), [[3, 1, 1400]], "only the shown lines of the truncated read earn a span");
  assert.equal(issue(a, "tool_unpaired").count, 1);
  assert.equal(issue(a, "record_malformed").count, 1);
  assert.equal(issue(a, "read_unnumbered").count, 1);
});

test("an unpaired Bash or Grep call names the files it was aimed at and earns no span", (t) => {
  const w = world(t);
  const a = capture(w, jsonl(
    bash("cat src/a.ts src/b.ts", { result: null }),
    bash("cat src/a.ts | head -5", { result: null }),
    bash("grep -n x src/b.ts", { result: null }),
    call("Grep", { pattern: "x", path: w.file("src/a.ts") }, { result: null }),
  ));
  assert.deepEqual(a.events.map((e) => [e.tool_kind, e.outcome]), [["shell", "unpaired"], ["shell", "unpaired"], ["shell", "unpaired"], ["search", "unpaired"]]);
  const filesOf = (e) => a.event_files.filter((f) => f.tool_id === e.tool_id).map((f) => [f.file_id, f.kind]);
  assert.deepEqual(a.events.map(filesOf), [[[1, "read"], [2, "read"]], [[1, "filtered"]], [[2, "search"]], [[1, "search"]]]);
  assert.deepEqual(a.spans, []);
  assert.equal(issue(a, "tool_unpaired").count, 4);
});

test("a Read without a string file_path and a Bash call without a string command are unsupported, never ok, and each is an issue", (t) => {
  const w = world(t);
  const outcomes = (...calls) => {
    const a = capture(w, jsonl(...calls));
    assert.deepEqual([a.event_files, a.spans], [[], []]);
    return [a.events.map((e) => e.outcome), issue(a, "tool_input_unsupported")?.count];
  };
  assert.deepEqual(outcomes(call("Read", {}), call("Read", { file_path: 7 })), [["unsupported", "unsupported"], 2]);
  assert.deepEqual(outcomes(call("Bash", {}), call("Bash", { command: ["ls"] })), [["unsupported", "unsupported"], 2]);
});

test("grep and filtered output earn zero read coverage but stay attributable as search", (t) => {
  const w = world(t);
  const a = capture(w, jsonl(
    bash(`grep -n ${SECRET} src/a.ts`), call("Grep", { pattern: "x", path: w.file("src/b.ts") }), bash("cat src/a.ts | head -5"),
  ));
  assert.deepEqual(a.events.map((e) => [e.tool_kind, e.outcome]), [["shell", "ok"], ["search", "ok"], ["shell", "ok"]]);
  assert.deepEqual(a.event_files.map((f) => [f.file_id, f.kind]), [[1, "search"], [2, "search"], [1, "filtered"]]);
  assert.deepEqual(a.spans, []);
  // Only the first pipe stage names files: `head` and `-5` are never read as paths, so no phantom file lands outside the plan.
  assert.equal(issue(a, "file_not_in_plan"), undefined);
  const piped = capture(w, jsonl(bash("cat src/a.ts | grep foo src/b.ts"), bash("grep -n -C 2 foo src/a.ts | head -3")));
  assert.equal(issue(piped, "file_not_in_plan"), undefined);
  assert.deepEqual(piped.event_files.map((f) => [f.file_id, f.kind]), [[1, "filtered"], [1, "search"]]);
});

test("a shell loop is one event with a fragment per item, and one call can read several files", (t) => {
  const w = world(t);
  const a = capture(w, jsonl(bash("for f in src/a.ts src/b.ts src/a.ts; do cat $f; done"), bash("cat src/a.ts src/b.ts")));
  assert.equal(a.events.length, 2);
  const loop = a.spans.filter((s) => s.tool_id === a.events[0].tool_id);
  assert.deepEqual(loop.map((s) => [s.fragment, s.file_id, s.lo, s.hi, s.confidence]), [[1, 1, 1, 200, "inferred"], [2, 2, 1, 50, "inferred"], [3, 1, 1, 200, "inferred"]]);
  const several = a.spans.filter((s) => s.tool_id === a.events[1].tool_id);
  assert.deepEqual(several.map((s) => [s.file_id, s.lo, s.hi]), [[1, 1, 200], [2, 1, 50]]);
  assert.deepEqual(a.event_files.filter((f) => f.tool_id === a.events[1].tool_id).map((f) => f.file_id), [1, 2]);
});

test("a shell read whose output is too short earns no span and is an issue", (t) => {
  const w = world(t);
  const a = capture(w, jsonl(bash("cat src/a.ts", { result: printed(20) }), bash("cat src/b.ts", { result: printed(50) })));
  assert.deepEqual(a.events.map((e) => [e.tool_kind, e.outcome]), [["shell", "unsupported"], ["shell", "ok"]]);
  assert.deepEqual(a.event_files.map((f) => [f.file_id, f.kind]), [[1, "read"], [2, "read"]]);
  assert.deepEqual(a.spans.map((s) => [s.tool_id, s.file_id, s.lo, s.hi]), [[a.events[1].tool_id, 2, 1, 50]]);
  assert.equal(issue(a, "shell_output_short").count, 1);
});

test("a saved output is credited per retrieval, and the call that saved it earns nothing itself", (t) => {
  const w = world(t);
  const saved = "/tmp/claude/tool-results/out.txt";
  const persisted = `<persisted-output>\nOutput too large. Full output saved to: ${saved}\n\nPreview\n</persisted-output>`;
  const a = capture(w, jsonl(
    bash("cat src/big.ts", { result: persisted }),
    call("Read", { file_path: saved, offset: 1, limit: 100 }, { result: numbered(1, 100) }),
    call("Read", { file_path: saved, offset: 50, limit: 100 }, { result: numbered(50, 149) }),
  ));
  assert.deepEqual(a.events.map((e) => [e.tool_kind, e.outcome]), [["shell", "saved"], ["saved_read", "ok"], ["saved_read", "ok"]]);
  assert.deepEqual(a.event_files.map((f) => [f.file_id, f.kind]), [[3, "saved"], [3, "read"], [3, "read"]]);
  assert.deepEqual(a.spans.map((s) => [s.lo, s.hi, s.confidence]), [[1, 100, "inferred"], [50, 149, "inferred"]]);
});

test("a read of a file outside the plan is an issue, never an invented file id", (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.repo, "src/new.ts"), "x\n");
  const a = capture(w, jsonl(read(w, "src/new.ts", { limit: 1 })));
  assert.equal(a.events.length, 1);
  assert.deepEqual(a.event_files, []);
  assert.equal(issue(a, "file_not_in_plan").count, 1);
});

test("usage counts each message id once and the agent row carries the dispatch's dim and shard", (t) => {
  const w = world(t);
  const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 };
  const a = capture(w, jsonl(read(w, "src/a.ts", { limit: 3 }, { msg: "m1", usage }), read(w, "src/a.ts", { limit: 3 }, { msg: "m1", usage })));
  assert.deepEqual(
    [a.agent.input_tokens, a.agent.cache_read, a.agent.cache_creation, a.agent.output_tokens, a.agent.peak_context, a.agent.messages], [10, 100, 5, 7, 115, 1],
  );
  assert.deepEqual(
    { agent_id: a.agent.agent_id, role: a.agent.role, dim: a.agent.dim, k: a.agent.k, attempt: a.agent.attempt, accepted: a.agent.accepted, status: a.agent.status, session_id: a.agent.session_id },
    { agent_id: "agent1", role: "auditor", dim: "db", k: 1, attempt: 1, accepted: true, status: "captured", session_id: "sess-1" },
  );
});

test("a skeptic has no shard, a retry keeps its own attempt number and a manual reply has no events", (t) => {
  const w = world(t);
  const s = capture(w, jsonl(read(w, "src/a.ts", { limit: 3 })), { agentId: "skep1", role: "skeptic", dispatchKey: undefined, accepted: false });
  assert.deepEqual([s.agent.role, s.agent.dim, s.agent.k, s.agent.accepted], ["skeptic", null, null, false]);
  const retry = capture(w, jsonl(read(w, "src/a.ts", { limit: 3 })), { agentId: "agent2", attempt: 2 });
  assert.equal(retry.agent.attempt, 2);
  const manual = capture(w, null);
  assert.deepEqual([manual.agent.status, manual.events, manual.spans], ["unavailable", [], []]);
  assert.equal(issue(manual, "transcript_missing").count, 1);
  assert.equal(manual.agent.input_tokens, null);
});

test("timestamps keep only ISO instants", (t) => {
  const w = world(t);
  const a = capture(w, jsonl(read(w, "src/a.ts", { limit: 3 }, { time: "2026-12-01T10:00:00.250Z" }), read(w, "src/a.ts", { limit: 3 }, { time: "yesterday" })));
  assert.deepEqual(a.events.map((e) => e.timestamp), ["2026-12-01T10:00:00.250Z", null]);
});

test("nothing serialized holds a command, tool output, source line, absolute path or the sample secret, and the rows fit the batch schema", (t) => {
  const w = world(t);
  const a = capture(w, jsonl(
    bash(`grep ${SECRET} src/a.ts`), bash("cat src/a.ts src/b.ts", { result: printed(250, `secret ${SECRET}`) }), read(w, "src/big.ts", { limit: 10 }),
    call("Read", { file_path: "/etc/passwd" }, { result: numbered(1, 3) }),
  ));
  const text = JSON.stringify(a);
  for (const leak of [SECRET, "grep", "cat src", w.dir, "/etc/passwd", "line 1", "secret"]) assert.ok(!text.includes(leak), `leaked ${leak}`);
  const rows = { runs: [{ e: a.e, run_id: "r", scope: "." }], files: PATHS.map((p, i) => ({ file_id: i + 1, path: p })), agents: [a.agent], events: a.events,
    event_files: a.event_files, spans: a.spans, issues: a.issues.map((i, n) => ({ ordinal: n + 1, ...i })) };
  assert.doesNotThrow(() => validateBatch(rows));
});

test("persisting is atomic by agent id, replaces on resume and never counts a message twice", (t) => {
  const w = world(t);
  const usage = { input_tokens: 4, output_tokens: 2 };
  const text = jsonl(read(w, "src/a.ts", { limit: 3 }, { msg: "m1", usage }));
  const first = capture(w, text);
  persistAttempt(w.state, first);
  persistAttempt(w.state, capture(w, text));
  assert.deepEqual(fs.readdirSync(path.join(w.state, "attempts")), ["agent1.json"]);
  const [only] = loadAttempts(w.state);
  assert.deepEqual(only, JSON.parse(JSON.stringify(first)));
  assert.equal(loadAttempts(w.state).reduce((n, a) => n + a.agent.input_tokens, 0), 4);
  for (const bad of ["../x", "a/b", "", ".hidden", "x".repeat(65)]) {
    assert.throws(() => capture(w, text, { agentId: bad }), /agent id/, bad);
  }
  assert.throws(() => capture(w, text, { role: "reviewer" }), /role/);
  assert.throws(() => capture(w, text, { attempt: 0 }), /attempt/);
});

test("loadAttempts skips an attempt of another evidence id and one saved under another agent's name", (t) => {
  const w = world(t);
  const text = jsonl(read(w, "src/a.ts", { limit: 3 }));
  persistAttempt(w.state, capture(w, text, { agentId: "good" }));
  const dir = path.join(w.state, "attempts");
  const base = JSON.parse(fs.readFileSync(path.join(dir, "good.json"), "utf8"));
  fs.writeFileSync(path.join(dir, "foreign.json"), JSON.stringify({ ...base, e: "00000000-0000-4000-8000-000000000000", agent: { ...base.agent, agent_id: "foreign" } }));
  fs.writeFileSync(path.join(dir, "renamed.json"), JSON.stringify(base));
  assert.deepEqual(loadAttempts(w.state).map((a) => a.agent.agent_id), ["good"]);
});

test("missingEvidence names the dispatched shards no accepted attempt covers, and the ones whose transcript was unavailable", (t) => {
  const w = world(t);
  saveDispatch(w.state, { version: 1, dispatches: {
    "dispatch-db-1of3.md": { dim: "db", k: 1, m: 3, state: "created" }, "dispatch-db-2of3.md": { dim: "db", k: 2, m: 3, state: "created" },
    "dispatch-db-3of3.md": { dim: "db", k: 3, m: 3, state: "created" }, "dispatch-docs.md": { dim: "docs", k: 1, m: 1, state: "created" },
  }, missing: [], censusFiled: [], issues: [] });
  persistAttempt(w.state, capture(w, jsonl(read(w, "src/a.ts", { limit: 3 })), { agentId: "a1", dispatchKey: "db-1of3" }));
  persistAttempt(w.state, capture(w, null, { agentId: "a2", dispatchKey: "db-2of3" }));
  persistAttempt(w.state, capture(w, jsonl(read(w, "src/a.ts", { limit: 3 })), { agentId: "a3", dispatchKey: "db-3of3", accepted: false }));
  persistAttempt(w.state, capture(w, jsonl(read(w, "src/b.ts", { limit: 3 })), { agentId: "sk", role: "skeptic", dispatchKey: undefined, accepted: false }));
  // A skeptic that carries a shard key (the CLI accepts --dim for one) still fills nothing: only the role check excludes it.
  persistAttempt(w.state, capture(w, jsonl(read(w, "src/b.ts", { limit: 3 })), { agentId: "sk3", role: "skeptic", dispatchKey: "db-3of3" }));
  const gaps = missingEvidence(w.state).map((g) => [g.code, g.dim, g.k]);
  assert.deepEqual(gaps, [["evidence_unavailable", "db", 2], ["evidence_missing", "db", 3], ["evidence_missing", "docs", null]]);
  assert.deepEqual(missingEvidence(fs.mkdtempSync(path.join(w.dir, "empty-"))).map((g) => g.code), ["dispatch_facts_missing"]);
});

/** An attempt of one agent for two shards, saved in the world's state: `accepted` is [first key's flag, second key's flag]. */
function savePair(w, agentId, [first, second], [accepted, pairAccepted], attempt = 1) {
  const a = capture(w, jsonl(read(w, "src/a.ts", { limit: 3 })), { agentId, dispatchKey: first, accepted, pairKey: second, pairAccepted, attempt });
  persistAttempt(w.state, a);
  return a;
}
const pairRow = ({ agent }) => [agent.dim, agent.k, agent.accepted, agent.pair_dim, agent.pair_k, agent.pair_accepted];

test("a paired attempt names both shards on its one agent row, an accepted half first, and an unpaired one gains nothing", (t) => {
  const w = world(t);
  const both = savePair(w, "p1", ["architecture", "bugs-2of3"], [true, true]);
  assert.deepEqual(pairRow(both), ["architecture", null, true, "bugs", 2, true]);
  assert.deepEqual([both.dispatchKey, both.pairKey], ["architecture", "bugs-2of3"]);
  assert.deepEqual(attemptKeys(both), [{ key: "architecture", accepted: true }, { key: "bugs-2of3", accepted: true }]);
  assert.deepEqual(pairRow(savePair(w, "p2", ["architecture", "bugs-2of3"], [true, false])), ["architecture", null, true, "bugs", 2, false]);
  const second = savePair(w, "p3", ["architecture", "bugs-2of3"], [false, true]);
  assert.deepEqual(pairRow(second), ["bugs", 2, true, "architecture", null, false]);
  assert.deepEqual(attemptKeys(second), [{ key: "bugs-2of3", accepted: true }, { key: "architecture", accepted: false }]);
  assert.deepEqual(pairRow(savePair(w, "p4", ["architecture", "bugs-2of3"], [false, false])), ["architecture", null, false, "bugs", 2, false]);

  const plain = capture(w, jsonl(read(w, "src/a.ts", { limit: 3 })));
  assert.deepEqual([...Object.keys(plain), ...Object.keys(plain.agent)].filter((k) => k.startsWith("pair")), []);
  assert.deepEqual(attemptKeys(plain), [{ key: "db-1of2", accepted: true }]);
  assert.deepEqual(attemptKeys(capture(w, null, { role: "skeptic", dispatchKey: undefined, accepted: false })), []);
  assert.throws(() => capture(w, null, { role: "skeptic", dispatchKey: "architecture", pairKey: "bugs" }), /pair/);
  const rows = { runs: [{ e: both.e, run_id: "r", scope: "." }], files: PATHS.map((p, i) => ({ file_id: i + 1, path: p })), agents: [both.agent], events: both.events,
    event_files: both.event_files, spans: both.spans, issues: [] };
  assert.doesNotThrow(() => validateBatch(rows));
});

test("missingEvidence: a pair with both halves accepted fills both shards; with one accepted, the other shard is missing", (t) => {
  const w = world(t);
  saveDispatch(w.state, { version: 1, dispatches: {
    "dispatch-architecture.md": { dim: "architecture", k: 1, m: 1, state: "created" }, "dispatch-bugs-1of2.md": { dim: "bugs", k: 1, m: 2, state: "created" },
  }, missing: [], censusFiled: [], issues: [] });
  const gaps = () => missingEvidence(w.state).map((g) => [g.code, g.dim, g.k]);
  savePair(w, "p1", ["architecture", "bugs-1of2"], [true, true]);
  assert.deepEqual(gaps(), []);
  savePair(w, "p1", ["architecture", "bugs-1of2"], [false, true]);
  assert.deepEqual(gaps(), [["evidence_missing", "architecture", null]]);
  savePair(w, "p1", ["architecture", "bugs-1of2"], [false, false]);
  assert.deepEqual(gaps(), [["evidence_missing", "architecture", null], ["evidence_missing", "bugs", 1]]);
});

test("attemptNumber counts every attempt that covers a key, a pair's two halves included, and an agent already saved keeps its number", (t) => {
  const w = world(t);
  assert.equal(attemptNumber(w.state, "bugs-1of2", "a1"), 1);
  persistAttempt(w.state, capture(w, null, { agentId: "a1", dispatchKey: "bugs-1of2" }));
  persistAttempt(w.state, capture(w, null, { agentId: "sk", role: "skeptic", dispatchKey: "bugs-1of2" }));
  assert.equal(attemptNumber(w.state, "architecture+bugs-1of2", "p1"), 2, "the larger count of the two keys, plus one; a skeptic never counts");
  savePair(w, "p1", ["architecture", "bugs-1of2"], [true, true], 2);
  assert.equal(attemptNumber(w.state, "bugs-1of2", "a1"), 1);
  assert.equal(attemptNumber(w.state, "architecture+bugs-1of2", "p1"), 2);

  const w2 = world(t);
  savePair(w2, "p1", ["architecture", "bugs-1of2"], [true, false]);
  assert.equal(attemptNumber(w2.state, "bugs-1of2", "a2"), 2, "the half that failed");
  assert.equal(attemptNumber(w2.state, "architecture", "a2"), 2, "the half that was accepted");
  assert.equal(attemptNumber(w2.state, "bugs-2of2", "a2"), 1);
});

function runCli(w, args) {
  return spawnSync(process.execPath, [ATTEMPT_CLI, ...args], { encoding: "utf8", env: { ...process.env, HOME: w.dir, AM_HOME: path.join(w.dir, "am-home") } });
}
function plant(w, agentId, text) {
  const dir = path.join(w.dir, ".claude", "projects", "-repo", "session-1", "subagents");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), text);
}

test("CLI resolves the transcript itself, records a missing one as a gap and refuses a transcript path", (t) => {
  const w = world(t);
  plant(w, "abc123", jsonl(read(w, "src/a.ts", { limit: 3 })));
  const ok = runCli(w, ["--state", w.state, "--agent", "abc123", "--role", "auditor", "--attempt", "1", "--dim", "db-1of2", "--accepted", "--repo", w.repo]);
  assert.equal(ok.status, 0, ok.stderr);
  const [saved] = loadAttempts(w.state);
  assert.deepEqual([saved.agent.agent_id, saved.agent.accepted, saved.agent.status, saved.events.length], ["abc123", true, "captured", 1]);

  const gone = runCli(w, ["--state", w.state, "--agent", "ghost1", "--role", "skeptic", "--attempt", "1", "--repo", w.repo]);
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(loadAttempts(w.state).find((a) => a.agent.agent_id === "ghost1").agent.status, "unavailable");

  const path2 = runCli(w, ["--state", w.state, "--agent", "abc123", "--role", "auditor", "--attempt", "1", "--transcript", "/x.jsonl"]);
  assert.equal(path2.status, 2);
  assert.match(path2.stderr, /^usage: attempt\.mjs/);
  assert.equal(runCli(w, ["--state", w.state, "--agent", "../evil", "--role", "auditor", "--attempt", "1"]).status, 2);
  assert.equal(runCli(w, ["--state", w.state, "--agent", "abc123", "--role", "auditor", "--attempt", "0"]).status, 2);
  assert.equal(runCli(w, ["--state", w.state, "--agent", "abc123", "--role", "auditor", "--attempt", "1"]).status, 2, "--repo is required");
  assert.equal(runCli(w, []).status, 2);
});

test("CLI --dim with a pair key records both shards: neither accepted without --accepted, both with it; an unusable pair key is a usage error", (t) => {
  const w = world(t);
  plant(w, "pair1", jsonl(read(w, "src/a.ts", { limit: 3 })));
  const run = (dim, ...more) => runCli(w, ["--state", w.state, "--agent", "pair1", "--attempt", "1", "--dim", dim, "--repo", w.repo, ...more]);
  const row = () => pairRow(loadAttempts(w.state)[0]);
  assert.equal(run("architecture+bugs-1of2", "--role", "auditor").status, 0);
  assert.deepEqual(row(), ["architecture", null, false, "bugs", 1, false]);
  assert.equal(run("architecture+bugs-1of2", "--role", "auditor", "--accepted").status, 0);
  assert.deepEqual(row(), ["architecture", null, true, "bugs", 1, true]);
  for (const bad of ["architecture+", "bugs-1of2+bugs-2of2", "architecture+fe-be+bugs"]) {
    const r = run(bad, "--role", "auditor");
    assert.equal(r.status, 2, bad);
    assert.match(r.stderr, /^usage: attempt\.mjs/);
  }
  assert.equal(run("architecture+bugs-1of2", "--role", "skeptic").status, 2, "a skeptic has no shard, let alone two");
});

test("a state with no evidence id is refused, never given a new one", (t) => {
  const w = world(t);
  const bare = path.join(w.dir, "typo");
  fs.mkdirSync(bare);
  assert.throws(() => capture({ ...w, state: bare }, jsonl(read(w, "src/a.ts", { limit: 3 })), { state: bare }), /no evidence id/);
  assert.deepEqual(fs.readdirSync(bare), [], "nothing was created");
  assert.deepEqual(loadAttempts(bare), []);
});

test("a replayed saved-output call that cannot be resolved counts its issue once", (t) => {
  const w = world(t);
  const call1 = bash("cat src/big.ts", { id: "toolu_s", result: "<persisted-output>\nno path\n</persisted-output>" });
  assert.equal(issue(capture(w, jsonl(call1, call1)), "saved_output_unresolved").count, 1);
});
