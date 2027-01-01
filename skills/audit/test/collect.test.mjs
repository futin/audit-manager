// collect.mjs: one command that saves the replies of a wave of auditors or skeptics, over a made-up home with one transcript per agent.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB = "Important | db | a.ts:1 | c | e\nMinor | db | b.ts:1 | c | e";
const LIMIT = JSON.stringify({ type: "assistant", isApiErrorMessage: true,
  message: { role: "assistant", content: [{ type: "text", text: "You've hit your session limit · resets 5:30pm (Europe/Berlin)" }] } });
const FILES = ["a.ts", "b.ts", "c.ts"];
const PAIR = "architecture+fe-be";
const ARCH = "### architecture\nImportant | architecture | a.ts:1 | c | e";
const FEBE = "### fe-be\nNo findings.";

/**
 * A home, a repo and a state whose scope.json plans `db` whole, `bugs` in three shards, `architecture` and `fe-be` whole, and `docs` without planned shards.
 * `agent(id, prompt, reply)` writes a transcript that reads every repo file; a null reply ends on a usage-limit notice.
 */
function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "audit-collect-"));
  const agents = path.join(home, ".claude", "projects", "-repo", "session-1", "subagents");
  const repo = path.join(home, "repo");
  const state = path.join(home, "state");
  for (const dir of [agents, repo, state]) fs.mkdirSync(dir, { recursive: true });
  for (const rel of FILES) fs.writeFileSync(path.join(repo, rel), "x\n");
  fs.writeFileSync(path.join(state, "evidence-id.txt"), "6f1c2a40-8d3e-4b7a-9c55-0123456789ab\n");
  fs.writeFileSync(path.join(state, "scope.json"), JSON.stringify({ tier: "deep", dims: {
    db: { shards: [FILES] }, bugs: { shards: [["a.ts"], ["b.ts"], ["c.ts"]] },
    architecture: { shards: [["a.ts", "b.ts"]] }, "fe-be": { shards: [["a.ts", "c.ts"]] },
    docs: { shards: null },
  } }));
  fs.writeFileSync(path.join(state, "priors-routed.json"), JSON.stringify([{ id: "F-2026-12-01-3", route: "recheck", dim: "db" }]));
  const env = { ...process.env, HOME: home, AM_HOME: path.join(home, "am") };
  const file = (rel) => path.join(state, rel);
  const text = (rel) => (fs.existsSync(file(rel)) ? fs.readFileSync(file(rel), "utf8") : null);
  const json = (rel) => JSON.parse(text(rel));
  const spawn = (script, args) => spawnSync(process.execPath, [path.join(SKILL, script), ...args], { encoding: "utf8", env });
  return {
    home, repo, state, file, text, json, spawn,
    agent(id, prompt, reply) {
      const read = (rel, i) => ({ type: "tool_use", id: `t${i}`, name: "Read", input: { file_path: path.join(repo, rel) } });
      const reads = FILES.flatMap((rel, i) => [
        { type: "assistant", message: { id: `m${i}`, role: "assistant", content: [read(rel, i)] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "     1\tx" }] } },
      ]);
      const end = reply === null ? LIMIT
        : JSON.stringify({ type: "assistant", message: { role: "assistant",
          content: [{ type: "tool_use", name: "SubagentHandback", input: { message: reply } }] } });
      const records = [{ type: "user", message: { role: "user", content: prompt } }, ...reads].map((r) => JSON.stringify(r));
      fs.writeFileSync(path.join(agents, `agent-${id}.jsonl`), `${[...records, end].join("\n")}\n`);
    },
    auditor(id, key, reply) {
      this.agent(id, `Read ${file(`${key.includes("+") ? "pair" : "dispatch"}-${key}.md`)} in full and follow it exactly.`, reply);
    },
    skeptic(id, reply) {
      this.agent(id, "Re-read the code around `a.ts:10`.", reply);
    },
    run: (...args) => spawn("collect.mjs", ["--state", state, "--repo", repo, ...args]),
    names: (dir) => (fs.existsSync(file(dir)) ? fs.readdirSync(file(dir)).sort() : []),
    /** Every file of the state with its text, so two moments can be compared. */
    snapshot: () => Object.fromEntries(
      fs.readdirSync(state, { recursive: true }).filter((rel) => fs.statSync(file(rel)).isFile()).sort().map((rel) => [rel, text(rel)]),
    ),
  };
}

const out = (r) => r.stdout.trimEnd().split("\n");

test("a wave of two auditors: both blocks, spans files, accepted attempts and ids, exit 0", () => {
  const w = world();
  w.auditor("a1", "db", `${DB}\n`);
  w.auditor("a2", "bugs-2of3", "No findings.");
  const r = w.run("auditor", "a1", "a2");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["a1 db saved 2 finding lines", "a2 bugs-2of3 saved 0 finding lines"]);
  assert.equal(w.text("findings-raw.md"), `### db\n${DB}\n### bugs · shard 2/3\nNo findings.\n`);
  assert.deepEqual(w.names("spans"), ["a1.json", "a2.json"]);
  assert.equal(w.json("spans/a2.json").dim, "bugs-2of3");
  assert.deepEqual(["a1", "a2"].map((id) => w.json(`attempts/${id}.json`).agent).map((a) => [a.role, a.dim, a.k, a.attempt, a.accepted]),
    [["auditor", "db", null, 1, true], ["auditor", "bugs", 2, 1, true]]);
  assert.deepEqual(w.json("agents.json"), { auditors: ["a1", "a2"], skeptics: [] });
});

test("the block, the spans and the attempt are byte-equal to what checkpoint.mjs writes for the same transcript, a pair included", () => {
  for (const [key, reply, header] of [["bugs-2of3", `${DB}\n\n`, "bugs · shard 2/3"], [PAIR, `${ARCH}\n\n${FEBE}\n`, null]]) {
    const w = world();
    w.auditor("a1", key, reply);
    const flags = ["--spans", w.file("spans"), "--dim", key, "--repo", w.repo, "--state", w.state];
    const args = ["a1", w.file("findings-raw.md"), ...(header ? ["--header", header] : []), ...flags];
    assert.equal(w.spawn("checkpoint.mjs", args).status, 0);
    const expected = w.snapshot();
    for (const rel of ["findings-raw.md", "spans", "attempts"]) fs.rmSync(w.file(rel), { recursive: true });
    assert.equal(w.run("auditor", "a1").status, 0);
    const { "agents.json": ids, ...rest } = w.snapshot();
    assert.deepEqual(rest, expected);
    assert.deepEqual(JSON.parse(ids).auditors, ["a1"]);
  }
});

test("the key comes from the prompt; =<key> fills in for a prompt that names no dispatch file or several, and never overrides one", () => {
  const w = world();
  w.agent("a1", "Audit the database code.", DB);
  w.auditor("a2", "bugs-1of3", "No findings.");
  const before = w.snapshot();
  const none = w.run("auditor", "a1");
  assert.equal(none.status, 1);
  assert.deepEqual(out(none), ["a1 - wrong key"]);
  const other = w.run("auditor", "a2=bugs-2of3");
  assert.equal(other.status, 1);
  assert.deepEqual(out(other), ["a2 bugs-2of3 wrong key"]);
  const unplanned = w.run("auditor", "a1=bugs-1of4", "a2=security");
  assert.equal(unplanned.status, 1);
  assert.deepEqual(w.snapshot(), before, "nothing is written for a wrong key");

  assert.equal(w.run("auditor", "a1=db").status, 0);
  assert.equal(w.text("findings-raw.md"), `### db\n${DB}\n`);
  w.agent("a3", [{ type: "text", text: "Not dispatch-bugs-1of3.md but dispatch-bugs-3of3.md." }], "No findings.");
  assert.deepEqual(out(w.run("auditor", "a3")), ["a3 - wrong key"]);
  assert.deepEqual(out(w.run("auditor", "a3=bugs-2of3")), ["a3 bugs-2of3 wrong key"], "a key the prompt does not name among its several");
  assert.equal(w.run("auditor", "a3=bugs-3of3").status, 0);
});

test("a dimension without planned shards takes its plain key, or a numbered one that brings its own count", () => {
  const w = world();
  w.auditor("a1", "docs-2of2", "No findings.");
  w.auditor("a2", "docs", "No findings.");
  w.auditor("a3", "docs-3of2", "No findings.");
  const r = w.run("auditor", "a1", "a2", "a3");
  assert.deepEqual(out(r), ["a1 docs-2of2 saved 0 finding lines", "a2 docs saved 0 finding lines", "a3 docs-3of2 wrong key"]);
  assert.equal(w.text("findings-raw.md"), "### docs · shard 2/2\nNo findings.\n### docs\nNo findings.\n");
});

test("one failure never stops the others: an agent without a transcript, on a usage limit or with an empty reply leaves nothing behind", () => {
  for (const [status, reply] of [["no transcript"], ["no reply", null], ["no reply", " \n"]]) {
    const w = world();
    w.auditor("a1", "db", DB);
    if (reply !== undefined) w.auditor("a2", "bugs-1of3", reply);
    w.auditor("a3", "bugs-3of3", "No findings.");
    const r = w.run("auditor", "a1", "a2", "a3");
    assert.equal(r.status, 1);
    const key = reply === undefined ? "-" : "bugs-1of3";
    assert.deepEqual(out(r).map((l) => l.replace(/ \d+ finding lines$/, "")), ["a1 db saved", `a2 ${key} ${status}`, "a3 bugs-3of3 saved"]);
    assert.equal(w.text("findings-raw.md"), `### db\n${DB}\n### bugs · shard 3/3\nNo findings.\n`);
    assert.deepEqual([w.names("spans"), w.names("attempts")], [["a1.json", "a3.json"], ["a1.json", "a3.json"]]);
    assert.deepEqual(w.json("agents.json").auditors, ["a1", "a3"]);
  }
});

test("an agent whose files cannot be written is `failed`, and the next one is still saved", () => {
  const w = world();
  w.auditor("a1", "db", DB);
  w.auditor("a2", "bugs-1of3", "No findings.");
  fs.mkdirSync(w.file("spans/a1.json"), { recursive: true });
  fs.writeFileSync(w.file("spans/a1.json/x"), "");
  const r = w.run("auditor", "a1", "a2");
  assert.equal(r.status, 1);
  assert.deepEqual(out(r), ["a1 - failed", "a2 bugs-1of3 saved 0 finding lines"]);
  assert.match(r.stderr, /collect\.mjs: a1: /);
});

test("a second run of the same wave prints kept for each and changes nothing", () => {
  const w = world();
  w.auditor("a1", "db", DB);
  w.auditor("a2", PAIR, `${ARCH}\n${FEBE}`);
  assert.equal(w.run("auditor", "a1", "a2").status, 0);
  const before = w.snapshot();
  const r = w.run("auditor", "a1", "a2");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["a1 db kept", `a2 ${PAIR} kept`]);
  assert.deepEqual(w.snapshot(), before);
});

test("a second run after a crash between two writes: the block stands, the missing spans, attempt and id are written", () => {
  const w = world();
  w.auditor("a1", "db", DB);
  w.auditor("a2", PAIR, `${ARCH}\n${FEBE}`);
  assert.equal(w.run("auditor", "a1", "a2").status, 0);
  const full = w.snapshot();
  for (const rel of ["spans", "attempts", "agents.json"]) fs.rmSync(w.file(rel), { recursive: true });
  const r = w.run("auditor", "a1", "a2");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["a1 db kept", `a2 ${PAIR} kept`]);
  assert.deepEqual(w.snapshot(), full);
  // An attempt saved without --accepted (a usage limit, then the agent went on) does not count as saved.
  const attempt = w.json("attempts/a1.json");
  fs.writeFileSync(w.file("attempts/a1.json"), JSON.stringify({ ...attempt, agent: { ...attempt.agent, accepted: false } }));
  w.run("auditor", "a1");
  assert.equal(w.json("attempts/a1.json").agent.accepted, true);
});

test("a block another agent has an accepted attempt for: only the id is added", () => {
  const w = world();
  w.auditor("a1", "db", DB);
  w.auditor("a2", "db", "No findings.");
  assert.equal(w.run("auditor", "a1").status, 0);
  const { "agents.json": _, ...before } = w.snapshot();
  const r = w.run("auditor", "a2");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["a2 db kept"]);
  const { "agents.json": ids, ...after } = w.snapshot();
  assert.deepEqual(after, before);
  assert.deepEqual(JSON.parse(ids).auditors, ["a1", "a2"]);
});

test("a pair with one half unusable: the good half is saved, the other is named to send alone, exit 3, and a second run changes nothing", () => {
  const w = world();
  w.auditor("a1", PAIR, `${FEBE}\n### Architecture\nlost`);
  const r = w.run("auditor", "a1");
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(out(r), [`a1 ${PAIR} saved 0 finding lines`, "send alone: architecture"]);
  assert.match(r.stderr, /lost/);
  assert.equal(w.text("findings-raw.md"), `${FEBE}\n`);
  assert.deepEqual(w.names("spans"), ["a1.fe-be.json"]);
  const before = w.snapshot();
  const again = w.run("auditor", "a1");
  assert.equal(again.status, 3);
  assert.deepEqual(out(again), [`a1 ${PAIR} kept`, "send alone: architecture"]);
  assert.deepEqual(w.snapshot(), before);

  // The lone auditor files the missing half; the pair then has nothing left to send.
  w.auditor("a2", "architecture", "No findings.");
  assert.equal(w.run("auditor", "a2").status, 0);
  const done = w.snapshot();
  const last = w.run("auditor", "a1");
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(out(last), [`a1 ${PAIR} kept`]);
  assert.deepEqual(w.snapshot(), done);
});

test("a pair with no usable half is a bad reply with both keys to send alone, exit 3 as checkpoint.mjs", () => {
  const w = world();
  w.auditor("a1", PAIR, "Important | architecture | a.ts:1 | c | e");
  const r = w.run("auditor", "a1");
  assert.equal(r.status, 3);
  assert.deepEqual(out(r), [`a1 ${PAIR} bad reply`, "send alone: architecture", "send alone: fe-be"]);
  assert.equal(w.text("findings-raw.md"), null);
  assert.equal(w.json("attempts/a1.json").agent.accepted, false);
  assert.deepEqual(w.json("agents.json").auditors, ["a1"], "it cost tokens");
});

test("a half that another agent already reported is not credited to the pair, whose other half is saved", () => {
  const w = world();
  w.auditor("a1", "architecture", "No findings.");
  w.auditor("a2", PAIR, `${ARCH}\n${FEBE}`);
  const r = w.run("auditor", "a1", "a2");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.text("findings-raw.md"), `### architecture\nNo findings.\n${FEBE}\n`);
  assert.deepEqual(w.names("spans"), ["a1.json", "a2.fe-be.json"]);
  const { agent } = w.json("attempts/a2.json");
  assert.deepEqual([agent.dim, agent.accepted, agent.pair_dim, agent.pair_accepted], ["fe-be", true, "architecture", false]);
});

test("a pair beside an agent without a transcript: exit 1, and the send alone line is still printed", () => {
  const w = world();
  w.auditor("a1", PAIR, FEBE);
  const r = w.run("auditor", "a1", "gone");
  assert.equal(r.status, 1);
  assert.deepEqual(out(r), [`a1 ${PAIR} saved 0 finding lines`, "send alone: architecture", "gone - no transcript"]);
});

test("a wave of skeptics: the verdict lines of merge.md, a reason with a pipe kept whole, accepted attempts and both ids", () => {
  const w = world();
  w.skeptic("s1", "UPHELD | `a | b` is null | see line 9\n");
  w.skeptic("s2", "Checked the callers.\nREFUTED | fixed");
  const r = w.run("skeptic", "s1=a.ts:10", "s2=F-2026-12-01-3");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["s1 a.ts:10 saved", "s2 F-2026-12-01-3 saved"]);
  assert.equal(w.text("findings-verified.md"), "a.ts:10 | UPHELD | `a | b` is null | see line 9\nrecheck | F-2026-12-01-3 | REFUTED | fixed\n");
  assert.deepEqual(["s1", "s2"].map((id) => w.json(`attempts/${id}.json`).agent).map((a) => [a.role, a.dim, a.attempt, a.accepted]),
    [["skeptic", null, 1, true], ["skeptic", null, 1, true]]);
  assert.deepEqual(w.json("agents.json"), { auditors: [], skeptics: ["s1", "s2"] });

  const before = w.snapshot();
  const again = w.run("skeptic", "s1=a.ts:10", "s2=F-2026-12-01-3");
  assert.equal(again.status, 0);
  assert.deepEqual(out(again), ["s1 a.ts:10 kept", "s2 F-2026-12-01-3 kept"]);
  assert.deepEqual(w.snapshot(), before);
  for (const rel of ["attempts", "agents.json"]) fs.rmSync(w.file(rel), { recursive: true });
  w.run("skeptic", "s1=a.ts:10", "s2=F-2026-12-01-3");
  assert.deepEqual(w.snapshot(), before, "a crash after the verdict line is repaired");
});

test("a second skeptic that contradicts the filed verdict is kept with an attempt that is not accepted, and the verdict stands", () => {
  const w = world();
  w.skeptic("s1", "UPHELD | r");
  w.skeptic("s2", "REFUTED | r");
  const r = w.run("skeptic", "s1=a.ts:10", "s2=a.ts:10");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["s1 a.ts:10 saved", "s2 a.ts:10 kept"]);
  assert.equal(w.text("findings-verified.md"), "a.ts:10 | UPHELD | r\n");
  assert.deepEqual(["s1", "s2"].map((id) => w.json(`attempts/${id}.json`).agent.accepted), [true, false]);
  assert.deepEqual(w.json("agents.json").skeptics, ["s1", "s2"], "it cost tokens");
});

test("a skeptic whose attempt cannot be saved: a warning only, the verdict and the id are still saved", () => {
  const w = world();
  fs.writeFileSync(w.file("attempts"), ""); // a file where the folder goes, so no attempt can be written
  w.skeptic("s1", "UPHELD | r");
  const r = w.run("skeptic", "s1=a.ts:10");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["s1 a.ts:10 saved"]);
  assert.match(r.stderr, /^attempt evidence not saved for s1: /);
  assert.equal(w.text("findings-verified.md"), "a.ts:10 | UPHELD | r\n");
  assert.deepEqual(w.json("agents.json").skeptics, ["s1"]);
});

test("a verdict on a.ts:1 does not stand for a.ts:10, and a hand-written last line without its newline is not run into", () => {
  const w = world();
  fs.writeFileSync(w.file("findings-verified.md"), "a.ts:10 | UPHELD | r");
  w.skeptic("s1", "REFUTED | r");
  assert.deepEqual(out(w.run("skeptic", "s1=a.ts:1")), ["s1 a.ts:1 saved"]);
  assert.equal(w.text("findings-verified.md"), "a.ts:10 | UPHELD | r\na.ts:1 | REFUTED | r\n");
});

test("a bad skeptic reply, with no verdict line or with two: no line, exit 1, but an attempt that is not accepted and the id", () => {
  for (const reply of ["I think it is fine.", "UPHELD | a\nREFUTED | b", "Verdict: UPHELD | a"]) {
    const w = world();
    w.skeptic("s1", reply);
    w.skeptic("s2", "UPHELD | r");
    const r = w.run("skeptic", "s1=a.ts:10", "s2=b.ts:3");
    assert.equal(r.status, 1);
    assert.deepEqual(out(r), ["s1 a.ts:10 bad reply", "s2 b.ts:3 saved"]);
    assert.equal(w.text("findings-verified.md"), "b.ts:3 | UPHELD | r\n");
    assert.equal(w.json("attempts/s1.json").agent.accepted, false);
    assert.deepEqual(w.json("agents.json").skeptics, ["s1", "s2"]);
  }
});

test("a skeptic without a transcript or stopped by a usage limit leaves nothing behind", () => {
  const w = world();
  w.skeptic("s1", null);
  const before = w.snapshot();
  const r = w.run("skeptic", "s1=a.ts:10", "s2=b.ts:3");
  assert.equal(r.status, 1);
  assert.deepEqual(out(r), ["s1 a.ts:10 no reply", "s2 b.ts:3 no transcript"]);
  assert.deepEqual(w.snapshot(), before);
});

test("a skeptic's target splits at its first =; one that is no file:line and no prior id, or an auditor's agent, is a wrong key", () => {
  const w = world();
  w.skeptic("s1", "UPHELD | r");
  assert.deepEqual(out(w.run("skeptic", "s1=src/a=b.ts:3")), ["s1 src/a=b.ts:3 saved"]);
  assert.equal(w.text("findings-verified.md"), "src/a=b.ts:3 | UPHELD | r\n");
  w.auditor("a1", "db", DB);
  w.run("auditor", "a1");
  const before = w.snapshot();
  const r = w.run("skeptic", "s1=F-2026-12-01-9", "a1=a.ts:1");
  assert.equal(r.status, 1);
  assert.deepEqual(out(r), ["s1 F-2026-12-01-9 wrong key", "a1 a.ts:1 wrong key"]);
  assert.deepEqual(w.snapshot(), before, "the auditor's attempt is not replaced");
});

test("a skeptic whose prompt only quotes a dispatch file's name, or a file named like one, is saved", () => {
  const w = world();
  const prompt = (at, evidence) => `Re-read the code around \`${at}\` in \`${w.repo}\`. A prior auditor claims: "c". Its stated evidence: "${evidence}".`;
  w.agent("s1", prompt("a.ts:46", 'a transcript whose prompt is `[{type:"text",text:"…dispatch-bugs-1of2.md"}]` is skipped'), "UPHELD | r");
  w.agent("s2", prompt("docs/pair-programming.md:10", `see ${w.repo}/docs/pair-programming.md`), "REFUTED | x");
  const r = w.run("skeptic", "s1=F-2026-12-01-3", "s2=docs/pair-programming.md:10");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(out(r), ["s1 F-2026-12-01-3 saved", "s2 docs/pair-programming.md:10 saved"]);
  assert.equal(w.text("findings-verified.md"), "recheck | F-2026-12-01-3 | UPHELD | r\ndocs/pair-programming.md:10 | REFUTED | x\n");
  assert.deepEqual(w.names("attempts"), ["s1.json", "s2.json"]);
  assert.deepEqual(w.json("agents.json"), { auditors: [], skeptics: ["s1", "s2"] });
});

test("an auditor given as a skeptic is a wrong key: by its prompt before it is saved, by its attempt or its id in agents.json after", () => {
  const w = world();
  w.auditor("a1", "db", "UPHELD | r");
  w.auditor("a2", PAIR, "UPHELD | r");
  w.agent("a3", "Audit the database code.", "UPHELD | r");
  const refused = (...ids) => {
    const before = w.snapshot();
    const r = w.run("skeptic", ...ids.map((id) => `${id}=a.ts:1`));
    assert.equal(r.status, 1);
    assert.deepEqual(out(r), ids.map((id) => `${id} a.ts:1 wrong key`));
    assert.deepEqual(w.snapshot(), before);
  };
  refused("a1", "a2");
  assert.equal(w.run("auditor", "a3=db").status, 0);
  const ids = w.text("agents.json");
  fs.rmSync(w.file("agents.json"));
  refused("a3");
  fs.writeFileSync(w.file("agents.json"), ids);
  fs.rmSync(w.file("attempts"), { recursive: true });
  refused("a3");
});

test("a usage error is exit 2 with the usage line, nothing written", () => {
  const w = world();
  w.auditor("a1", "db", DB);
  w.skeptic("s1", "UPHELD | r");
  const before = w.snapshot();
  const at = ["--state", w.state, "--repo", w.repo];
  const cases = [
    ["auditor", "a1"], ["--repo", w.repo, "auditor", "a1"], ["--state", w.state, "auditor", "a1"], [...at, "reviewer", "a1"],
    [...at, "--bogus", "auditor", "a1"], at, [...at, "auditor"], [...at, "skeptic", "s1"], [...at, "skeptic", "s1="], [...at, "auditor", "a1="], [...at, "auditor", "../a1"],
    [...at, "auditor", "a1", "a1"],
    ["--state", w.file("missing"), "--repo", w.repo, "auditor", "a1"], ["--state", w.state, "--repo", w.file("missing"), "auditor", "a1"],
  ];
  for (const args of cases) {
    const r = w.spawn("collect.mjs", args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /^usage: collect\.mjs /m);
  }
  assert.deepEqual(w.snapshot(), before);
  fs.rmSync(w.file("scope.json"));
  assert.equal(w.run("auditor", "a1").status, 2, "no scope.json: no key can be checked");
  assert.equal(w.text("findings-raw.md"), null);
});

test("--trace beats the launch once at the end; an unknown id only warns, an empty one is no trace", () => {
  const w = world();
  w.auditor("a1", "db", DB);
  const file = path.join(w.home, "am", "launches", "l1.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const started = w.spawn("trace.mjs", ["start", "--repo", w.repo, "--depth", "deep"]).stdout.trim();
  assert.ok(started);
  const launch = path.join(path.dirname(file), `${started}.json`);
  const old = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(launch, JSON.stringify({ ...JSON.parse(fs.readFileSync(launch, "utf8")), beat: old }));
  assert.equal(w.run("--trace", started, "auditor", "a1").status, 0);
  assert.notEqual(JSON.parse(fs.readFileSync(launch, "utf8")).beat, old);
  const unknown = w.run("--trace", "nope", "auditor", "a1");
  assert.equal(unknown.status, 0);
  assert.match(unknown.stderr, /^trace\.mjs: /);
  const empty = w.run("--trace", "", "auditor", "a1");
  assert.deepEqual([empty.status, empty.stderr], [0, ""]);
});
